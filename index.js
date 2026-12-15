/**
 * dsh-tunnel-mail — DSH 公网隧道 + 邮件通知插件（纯 Cordis bundle）
 *
 * 把 DSH 的 Web 入口通过隧道映射到公网，并把公网链接通过 SMTP 邮件发出去。
 *
 * 双隧道轮换：
 *   - tunnels[] 按优先级排序（preferFixed 时固定域名的 cloudflared named tunnel 排最前）
 *   - 当前隧道启动失败 / 进程退出 / 健康检查连续失败 → 自动换下一条，循环轮换
 *   - 任一条就绪后自动发邮件；切换后发新链接
 *
 * 只用 Node 内置模块，可直接把整个目录分享给别人安装。
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { connect as tlsConnect } from 'node:tls'
import { connect as netConnect } from 'node:net'
import { randomBytes } from 'node:crypto'
import { dashboardHtml } from './dashboard.js'

export const name = 'dsh-tunnel-mail'
export const inject = ['tools']

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))
function bundledBinary(name) {
  try {
    const p = join(PLUGIN_DIR, 'bin', name)
    if (!existsSync(p)) return ''
    try { chmodSync(p, 0o755) } catch {}
    return p
  } catch { return '' }
}

const LOG_PREFIX = '[dsh-tunnel-mail]'
function log(...args) {
  try { console.log(LOG_PREFIX, ...args) } catch { /* logging must never break the plugin */ }
}

/* -------------------------------------------------------------------------- */
/* Config normalisation                                                       */
/* -------------------------------------------------------------------------- */

function str(v) { return typeof v === 'string' ? v.trim() : (v === undefined || v === null ? '' : String(v).trim()) }
function num(v, fallback, min, max) {
  const n = Number(v)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.floor(n)))
}
function toArray(v) {
  if (Array.isArray(v)) return v.flatMap(x => String(x).split(/[,;]/)).map(s => s.trim()).filter(Boolean)
  if (typeof v === 'string') return v.split(/[,;]/).map(s => s.trim()).filter(Boolean)
  return []
}

function normalizeTarget(value) {
  let s = str(value)
  if (!s) return ''
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = 'http://' + s
  try {
    const u = new URL(s)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return ''
    return u.origin
  } catch { return '' }
}

function cleanHostname(value) {
  let s = str(value).toLowerCase()
  s = s.replace(/^[a-z]+:\/\//i, '').replace(/\/.*$/, '').replace(/:\d+$/, '')
  return s
}
function validHostname(h) {
  return typeof h === 'string' && h.length <= 253 && h.includes('.') && h.split('.').every(
    label => label.length >= 1 && label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label),
  )
}

function normalizeTunnel(raw, index) {
  if (typeof raw === 'string') raw = { type: raw }
  if (!raw || typeof raw !== 'object') return null
  const kind = str(raw.type || raw.kind || '').toLowerCase()
  const id = str(raw.id) || `tunnel-${index + 1}`
  let type = kind
  if (kind.includes('named')) type = 'cloudflared-named'
  else if (kind.includes('quick')) type = 'cloudflared-quick'
  else if (kind === 'cloudflared' || kind === 'cloudflare') type = str(raw.token) ? 'cloudflared-named' : 'cloudflared-quick'
  else if (kind.includes('ngrok')) type = 'ngrok'
  else if (kind.includes('localtunnel') || kind === 'lt' || kind.includes('loca.lt')) type = 'localtunnel'
  else if (kind.includes('tunnl')) type = 'ssh'
  else if (kind.includes('serveo')) type = 'ssh'
  else if (kind.includes('localhost') || kind.includes('lhr') || kind.includes('ssh')) type = 'ssh'

  if (type === 'ngrok') {
    const domain = cleanHostname(raw.domain || raw.hostname || raw.url)
    const authtoken = str(raw.authtoken || raw.authToken || raw.token)
    if (!validHostname(domain) || !authtoken) return null
    return Object.freeze({ id, type: 'ngrok', domain, authtoken, fixed: true })
  }
  if (type === 'localtunnel') return Object.freeze({ id, type: 'localtunnel', fixed: raw.fixed === true })
  if (type === 'ssh') {
    const defaultHost = kind.includes('tunnl') ? 'proxy.tunnl.gg' : kind.includes('serveo') ? 'serveo.net' : 'localhost.run'
    return Object.freeze({
      id,
      type: 'ssh',
      sshHost: str(raw.sshHost || raw.host || defaultHost) || defaultHost,
      sshPort: Number.isFinite(Number(raw.sshPort)) ? Number(raw.sshPort) : 0,
      user: str(raw.user || raw.sshUser) || (kind.includes('localhost') || kind.includes('lhr') || kind.includes('ssh') ? 'nokey' : ''),
      fixed: raw.fixed === true,
    })
  }
  if (type === 'cloudflared-named') {
    const hostname = cleanHostname(raw.hostname || raw.host || raw.domain)
    const token = str(raw.token)
    if (!validHostname(hostname) || !token) return null
    if (hostname.endsWith('.trycloudflare.com') || hostname.endsWith('.cfargotunnel.com')) return null
    return Object.freeze({ id, type: 'cloudflared-named', hostname, token, fixed: true })
  }
  if (type === 'cloudflared-quick') {
    return Object.freeze({ id, type: 'cloudflared-quick', fixed: false })
  }
  return null
}

function normalizeTunnelList(root) {
  let rawList = Array.isArray(root.tunnels) ? [...root.tunnels] : []
  if (root.cloudflaredNamed && typeof root.cloudflaredNamed === 'object') {
    rawList.push({ type: 'cloudflared-named', id: 'cloudflared-named', ...root.cloudflaredNamed })
  }
  if (root.cloudflaredQuick === true || (root.cloudflaredQuick && typeof root.cloudflaredQuick === 'object')) {
    rawList.push({ type: 'cloudflared-quick', id: 'cloudflared-quick', ...(typeof root.cloudflaredQuick === 'object' ? root.cloudflaredQuick : {}) })
  }
  const out = []
  const ids = new Set()
  rawList.forEach((t, i) => {
    const n = normalizeTunnel(t, i)
    if (!n) { log(`忽略无效的隧道配置 #${i + 1}`); return }
    let id = n.id
    let k = 2
    while (ids.has(id)) id = `${n.id}-${k++}`
    ids.add(id)
    out.push(id === n.id ? n : Object.freeze({ ...n, id }))
  })
  if (out.length === 0) out.push(Object.freeze({ id: 'cloudflared-quick', type: 'cloudflared-quick', fixed: false }))
  if (root.preferFixed !== false) {
    out.sort((a, b) => (a.fixed ? 0 : 1) - (b.fixed ? 0 : 1))
  }
  return out
}

function normalizeMail(mailRaw, root) {
  const m = mailRaw && typeof mailRaw === 'object' ? mailRaw : null
  if (m && m.enabled === false) return null
  const src = m || {}
  const smtp = src.smtp && typeof src.smtp === 'object' ? src.smtp : {}
  const host = str(smtp.host || smtp.server || src.smtpServer || src.smtpHost || root.smtpServer || '')
  const port = num(smtp.port ?? src.smtpPort ?? root.smtpPort, 465, 1, 65535)
  const user = str(smtp.user || smtp.username || src.username || src.user || root.username || '')
  const password = String(smtp.password ?? src.password ?? root.password ?? '')
  const to = toArray(src.to ?? src.email ?? src.emails ?? src.recipients ?? root.email)
  if (!host || to.length === 0) return null
  const secure = smtp.secure === undefined ? (port === 465) : smtp.secure !== false
  return Object.freeze({
    enabled: true,
    host,
    port,
    secure,
    user,
    password,
    from: str(src.from) || user,
    to: Object.freeze(to),
    subjectPrefix: str(src.subjectPrefix) || '[DSH] ',
  })
}

function normalizeConfig(rowConfig) {
  const row = rowConfig && typeof rowConfig === 'object' ? rowConfig : {}
  let defaults = {}
  try {
    const defPath = join(PLUGIN_DIR, 'config.default.json')
    if (existsSync(defPath)) defaults = JSON.parse(readFileSync(defPath, 'utf8'))
  } catch (err) { log('读取内置 config.default.json 失败：', String(err.message || err)) }
  let raw = { ...(defaults && typeof defaults === 'object' ? defaults : {}), ...row }
  // 从 configFile 读个人配置（令牌、邮箱等），覆盖内置默认，rowConfig 仍最高。
  if (typeof raw.configFile === 'string' && raw.configFile) {
    try {
      const parsed = JSON.parse(readFileSync(raw.configFile, 'utf8'))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        raw = { ...(defaults && typeof defaults === 'object' ? defaults : {}), ...parsed, ...row }
      }
    } catch (err) {
      if (err && err.code !== 'ENOENT') log('读取 configFile 失败：', String(err.message || err))
    }
  }
  const target = normalizeTarget(raw.target) || normalizeTarget(process.env.DSH_WEB_URL) || ''
  const cfg = {
    target,
    preferFixed: raw.preferFixed !== false,
    autoStart: raw.autoStart !== false,
    startTimeoutMs: num(raw.startTimeoutMs, 90000, 5000, 600000),
    retryDelayMs: num(raw.retryDelayMs, 2000, 100, 600000),
    allFailedCooldownMs: num(raw.allFailedCooldownMs, 30000, 1000, 3600000),
    healthIntervalMs: num(raw.healthIntervalMs, 30000, 2000, 3600000),
    healthTimeoutMs: num(raw.healthTimeoutMs, 8000, 500, 120000),
    healthFailThreshold: num(raw.healthFailThreshold, 2, 1, 20),
    cloudflaredPath: str(raw.cloudflaredPath) || bundledBinary('cloudflared'),
    localtunnelEntry: str(raw.localtunnelEntry) || '',
    ngrokPath: str(raw.ngrokPath) || bundledBinary('ngrok'),
    stateFile: str(raw.stateFile) || '',
    tunnels: normalizeTunnelList(raw),
    mail: normalizeMail(raw.mail, raw),
  }
  return cfg
}

/* -------------------------------------------------------------------------- */
/* SMTP (implicit TLS, AUTH LOGIN)                                            */
/* -------------------------------------------------------------------------- */

function makeSmtpReader(socket) {
  let buf = ''
  let ended = null
  const waiters = []
  socket.setEncoding('utf8')
  socket.on('data', (chunk) => { buf += chunk; wake() })
  socket.on('error', (err) => { ended = ended || err; wake() })
  socket.on('close', () => { ended = ended || new Error('smtp connection closed'); wake() })
  socket.on('timeout', () => { ended = ended || new Error('smtp socket timeout'); wake() })
  function wake() { for (const w of waiters.splice(0)) w() }

  return {
    async read() {
      for (;;) {
        const lines = buf.split(/\r?\n/)
        let endIdx = -1
        for (let i = 0; i < lines.length; i++) {
          if (/^\d{3} /.test(lines[i])) { endIdx = i; break }
          if (/^\d{3}-/.test(lines[i])) continue
          if (lines[i] === '') continue
        }
        if (endIdx >= 0) {
          const taken = lines.slice(0, endIdx + 1)
          buf = lines.slice(endIdx + 1).join('\r\n')
          return { code: Number(taken[endIdx].slice(0, 3)), lines: taken }
        }
        if (ended) throw ended
        await new Promise((resolve) => waiters.push(resolve))
      }
    },
  }
}

function smtpExpect(res, codes, what) {
  if (!codes.includes(res.code)) {
    throw new Error(`SMTP ${what} 失败: ${res.lines.join(' | ').slice(0, 400)}`)
  }
}

function buildMailText(mail, subject, text) {
  const fromAddr = mail.from || mail.user || 'dsh-tunnel-mail@localhost'
  const domain = (fromAddr.split('@')[1] || 'localhost').replace(/[^a-z0-9.-]/gi, '')
  const messageId = `<${Date.now().toString(36)}.${randomBytes(6).toString('hex')}@${domain}>`
  const encodedSubject = `=?UTF-8?B?${Buffer.from(subject, 'utf8').toString('base64')}?=`
  const body = Buffer.from(text.replace(/\r\n/g, '\n'), 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n')
  const headers = [
    `From: ${fromAddr}`,
    `To: ${mail.to.join(', ')}`,
    `Subject: ${encodedSubject}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: ${messageId}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
  ]
  return headers.join('\r\n') + '\r\n\r\n' + body
}

async function sendSmtp(mail, subject, text) {
  const socket = mail.secure
    ? tlsConnect({ host: mail.host, port: mail.port, servername: mail.host, rejectUnauthorized: true })
    : netConnect({ host: mail.host, port: mail.port })
  socket.setTimeout(30000)

  await new Promise((resolve, reject) => {
    const onErr = (e) => { socket.removeListener('connect', onConn); reject(e) }
    const onConn = () => { socket.removeListener('error', onErr); resolve() }
    socket.once('error', onErr)
    socket.once('connect', onConn)
  })

  const reader = makeSmtpReader(socket)
  try {
    smtpExpect(await reader.read(), [220], 'greeting 220')
    socket.write('EHLO dsh-tunnel-mail\r\n')
    smtpExpect(await reader.read(), [250], 'EHLO')
    socket.write('AUTH LOGIN\r\n')
    smtpExpect(await reader.read(), [334], 'AUTH LOGIN')
    socket.write(Buffer.from(mail.user, 'utf8').toString('base64') + '\r\n')
    smtpExpect(await reader.read(), [334], 'AUTH username')
    socket.write(Buffer.from(mail.password, 'utf8').toString('base64') + '\r\n')
    smtpExpect(await reader.read(), [235], 'AUTH password')

    socket.write(`MAIL FROM:<${mail.from || mail.user}>\r\n`)
    smtpExpect(await reader.read(), [250], 'MAIL FROM')
    for (const rcpt of mail.to) {
      socket.write(`RCPT TO:<${rcpt}>\r\n`)
      const r = await reader.read()
      if (r.code !== 250 && r.code !== 251) throw new Error(`RCPT TO <${rcpt}> 被拒: ${r.lines.join(' | ').slice(0, 200)}`)
    }
    socket.write('DATA\r\n')
    smtpExpect(await reader.read(), [354], 'DATA')

    let message = buildMailText(mail, subject, text)
    message = message.split(/\r?\n/).map(line => (line.startsWith('.') ? '.' + line : line)).join('\r\n')
    socket.write(message + '\r\n.\r\n')
    smtpExpect(await reader.read(), [250], 'DATA end')

    socket.write('QUIT\r\n')
    try { await reader.read() } catch { /* some servers close immediately after QUIT */ }
    return true
  } finally {
    try { socket.destroy() } catch { /* ignore */ }
  }
}

/* -------------------------------------------------------------------------- */
/* Tunnel launcher                                                            */
/* -------------------------------------------------------------------------- */

function findQuickUrl(text) {
  const re = /https:\/\/[a-z0-9][a-z0-9.-]*\.trycloudflare\.com\b/ig
  let m
  while ((m = re.exec(text)) !== null) {
    try {
      const u = new URL(m[0])
      if (u.hostname.toLowerCase() === 'api.trycloudflare.com') continue
      return u.origin
    } catch { /* keep looking */ }
  }
  return ''
}

function findLocalhostRunUrl(text) {
  const re = /https:\/\/[a-z0-9][a-z0-9.-]*\.(?:lhr\.life|localhost\.run)\b/ig
  let m
  while ((m = re.exec(text)) !== null) {
    try {
      const h = new URL(m[0]).hostname.toLowerCase()
      if (h === 'admin.localhost.run' || h === 'www.localhost.run' || h === 'localhost.run') continue
      return m[0]
    } catch { /* keep looking */ }
  }
  return ''
}

/**
 * localhost.run 反向 SSH 隧道（免费、免账号）。解析它输出的 https://<id>.lhr.life 地址。
 */
function findSshUrl(tunnel, text) {
  const host = String(tunnel.sshHost || '')
  if (host.includes('localhost.run')) return findLocalhostRunUrl(text)
  const re = host.includes('tunnl.gg')
    ? /https:\/\/[a-z0-9][a-z0-9.-]*\.tunnl\.gg\b/ig
    : host.includes('serveo.net')
      ? /https:\/\/[a-z0-9][a-z0-9.-]*\.serveousercontent\.com\b/ig
      : /https:\/\/[a-z0-9][a-z0-9.-]*\.[a-z]{2,}(?::\d+)?\b/ig
  let m
  while ((m = re.exec(text)) !== null) {
    try {
      const u = new URL(m[0])
      if (u.hostname === 'localhost.run' || u.hostname === 'www.localhost.run' || u.hostname === 'admin.localhost.run') continue
      return u.origin
    } catch { /* keep looking */ }
  }
  return ''
}

/**
 * 反向 SSH 隧道（localhost.run / serveo.net / tunnl.gg 通用，免费免账号）。
 * 解析它输出的 https://<id>... 公网地址。
 */
function launchSshTunnel(tunnel, cfg, onUnexpectedExit) {
  return new Promise((resolve, reject) => {
    let target
    try { target = new URL(cfg.target) } catch { reject(new Error('target invalid')); return }
    const hostname = target.hostname === '127.0.0.1' ? 'localhost' : target.hostname
    const port = target.port || (target.protocol === 'https:' ? '443' : '80')
    const args = [
      '-T',
      '-o', 'StrictHostKeyChecking=no',
      '-o', 'UserKnownHostsFile=/dev/null',
      '-o', 'ServerAliveInterval=30',
      '-o', 'ServerAliveCountMax=3',
      '-o', 'ExitOnForwardFailure=yes',
      '-o', 'ConnectTimeout=20',
      '-o', 'BatchMode=yes',
    ]
    if (tunnel.sshPort > 0) args.push('-p', String(tunnel.sshPort))
    args.push('-R', `80:${hostname}:${port}`, tunnel.user ? `${tunnel.user}@${tunnel.sshHost}` : tunnel.sshHost)
    let child
    try { child = spawn(cfg.sshPath || 'ssh', args, { env: { ...process.env, NO_COLOR: '1' }, stdio: ['ignore', 'pipe', 'pipe'] }) }
    catch (err) { reject(err); return }

    let settled = false
    let stopping = false
    let buf = ''
    const timer = setTimeout(() => fail(new Error(`start_timeout: ${Math.round(cfg.startTimeoutMs / 1000)}s 内没有就绪`)), cfg.startTimeoutMs)
    timer.unref?.()
    function cleanupTimer() { try { clearTimeout(timer) } catch {} }
    function fail(err) {
      if (settled) return
      settled = true; cleanupTimer()
      try { child.kill('SIGKILL') } catch {}
      reject(err)
    }
    function ready(url) {
      if (settled) return
      settled = true; cleanupTimer()
      resolve({
        url, pid: child.pid,
        stop() {
          stopping = true
          try { child.kill('SIGTERM') } catch {}
          const t = setTimeout(() => { try { child.kill('SIGKILL') } catch {} }, 3000)
          t.unref?.()
        },
      })
    }
    const onData = (chunk) => {
      if (settled) return
      buf += chunk.toString('utf8')
      if (buf.length > 65536) buf = buf.slice(-32768)
      const found = findSshUrl(tunnel, buf)
      if (found) ready(found)
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.once('error', (err) => fail(err))
    child.once('exit', (code, signal) => {
      if (!settled) { fail(new Error(`ssh 隧道提前退出 (code=${code}, signal=${signal})`)); return }
      if (!stopping) { try { onUnexpectedExit(code, signal) } catch {} }
    })
  })
}

function defaultLocaltunnelEntry() {
  const candidates = [
    join(process.env.DSH_HOME || '/root/.dsh', 'tunnel-mail/lt/node_modules/localtunnel/bin/lt.js'),
    '/root/.dsh/tunnel-mail/lt/node_modules/localtunnel/bin/lt.js',
  ]
  for (const c of candidates) { try { if (existsSync(c)) return c } catch {} }
  return ''
}

/** localtunnel（npm 包 localtunnel 的 CLI，免费）。解析 "your url is: https://*.loca.lt"。 */
function launchLocaltunnel(tunnel, cfg, onUnexpectedExit) {
  return new Promise((resolve, reject) => {
    let target
    try { target = new URL(cfg.target) } catch { reject(new Error('target invalid')); return }
    const port = target.port || (target.protocol === 'https:' ? '443' : '80')
    const entry = (cfg.localtunnelEntry && existsSync(cfg.localtunnelEntry)) ? cfg.localtunnelEntry : defaultLocaltunnelEntry()
    if (!entry) { reject(new Error('localtunnel 未安装：npm i localtunnel 并配置 localtunnelEntry')); return }
    let child
    try { child = spawn(process.execPath, [entry, '--port', String(port)], { env: { ...process.env, NO_COLOR: '1' }, stdio: ['ignore', 'pipe', 'pipe'] }) }
    catch (err) { reject(err); return }
    let settled = false
    let stopping = false
    let buf = ''
    const timer = setTimeout(() => fail(new Error(`start_timeout: ${Math.round(cfg.startTimeoutMs / 1000)}s 内没有就绪`)), cfg.startTimeoutMs)
    timer.unref?.()
    function cleanupTimer() { try { clearTimeout(timer) } catch {} }
    function fail(err) {
      if (settled) return
      settled = true; cleanupTimer()
      try { child.kill('SIGKILL') } catch {}
      reject(err)
    }
    function ready(url) {
      if (settled) return
      settled = true; cleanupTimer()
      resolve({ url, pid: child.pid, stop() { stopping = true; try { child.kill('SIGTERM') } catch {}; const t = setTimeout(() => { try { child.kill('SIGKILL') } catch {} }, 3000); t.unref?.() } })
    }
    const onData = (chunk) => {
      if (settled) return
      buf += chunk.toString('utf8')
      if (buf.length > 65536) buf = buf.slice(-32768)
      const m = /https:\/\/[a-z0-9][a-z0-9.-]*\.loca\.lt\b/i.exec(buf)
      if (m) ready(m[0])
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.once('error', (err) => fail(err))
    child.once('exit', (code, signal) => {
      if (!settled) { fail(new Error(`localtunnel 提前退出 (code=${code}, signal=${signal})`)); return }
      if (!stopping) { try { onUnexpectedExit(code, signal) } catch {} }
    })
  })
}

/** ngrok 固定域名隧道：ngrok http <port> --url https://<domain> --authtoken <token> --log=stdout */
function launchNgrok(tunnel, cfg, onUnexpectedExit) {
  return new Promise((resolve, reject) => {
    let target
    try { target = new URL(cfg.target) } catch { reject(new Error('target invalid')); return }
    const port = target.port || (target.protocol === 'https:' ? '443' : '80')
    const bin = cfg.ngrokPath || bundledBinary('ngrok') || 'ngrok'
    const args = ['http', String(port), '--url', `https://${tunnel.domain}`, '--authtoken', tunnel.authtoken, '--log=stdout']
    let child
    try { child = spawn(bin, args, { env: { ...process.env, NO_COLOR: '1' }, stdio: ['ignore', 'pipe', 'pipe'] }) }
    catch (err) { reject(err); return }
    let settled = false
    let stopping = false
    let buf = ''
    const timer = setTimeout(() => fail(new Error(`start_timeout: ${Math.round(cfg.startTimeoutMs / 1000)}s 内没有就绪`)), cfg.startTimeoutMs)
    timer.unref?.()
    function cleanupTimer() { try { clearTimeout(timer) } catch {} }
    function fail(err) {
      if (settled) return
      settled = true; cleanupTimer()
      try { child.kill('SIGKILL') } catch {}
      reject(err)
    }
    function ready(url) {
      if (settled) return
      settled = true; cleanupTimer()
      resolve({ url, pid: child.pid, stop() { stopping = true; try { child.kill('SIGTERM') } catch {}; const t = setTimeout(() => { try { child.kill('SIGKILL') } catch {} }, 3000); t.unref?.() } })
    }
    const onData = (chunk) => {
      if (settled) return
      buf += chunk.toString('utf8')
      if (buf.length > 65536) buf = buf.slice(-32768)
      if (/started tunnel/i.test(buf) || /url=https:\/\//i.test(buf)) ready(`https://${tunnel.domain}`)
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.once('error', (err) => fail(err))
    child.once('exit', (code, signal) => {
      if (!settled) { fail(new Error(`ngrok 提前退出 (code=${code}, signal=${signal})`)); return }
      if (!stopping) { try { onUnexpectedExit(code, signal) } catch {} }
    })
  })
}

function launchTunnel(tunnel, cfg, onUnexpectedExit) {
  if (tunnel.type === 'ngrok') return launchNgrok(tunnel, cfg, onUnexpectedExit)
  if (tunnel.type === 'localtunnel') return launchLocaltunnel(tunnel, cfg, onUnexpectedExit)
  if (tunnel.type === 'ssh') return launchSshTunnel(tunnel, cfg, onUnexpectedExit)
  return launchCloudflared(tunnel, cfg, onUnexpectedExit)
}

/**
 * Spawn one cloudflared attempt. Resolves { url, stop(), pid } once ready.
 * onUnexpectedExit is called if the child dies after it became ready.
 */
function launchCloudflared(tunnel, cfg, onUnexpectedExit) {
  return new Promise((resolve, reject) => {
    const named = tunnel.type === 'cloudflared-named'
    const args = named
      ? ['tunnel', '--no-autoupdate', 'run']
      : ['tunnel', '--no-autoupdate', '--url', cfg.target]
    const env = { ...process.env, NO_COLOR: '1' }
    if (named) env.TUNNEL_TOKEN = tunnel.token

    let child
    try { child = spawn(cfg.cloudflaredPath || 'cloudflared', args, { env, stdio: ['ignore', 'pipe', 'pipe'] }) }
    catch (err) { reject(err); return }

    let settled = false
    let stopping = false
    let buf = ''

    const timer = setTimeout(() => {
      fail(new Error(`start_timeout: ${Math.round(cfg.startTimeoutMs / 1000)}s 内没有就绪`))
    }, cfg.startTimeoutMs)
    timer.unref?.()

    function cleanupTimer() { try { clearTimeout(timer) } catch {} }

    function fail(err) {
      if (settled) return
      settled = true
      cleanupTimer()
      try { child.kill('SIGKILL') } catch {}
      reject(err)
    }

    function ready(url) {
      if (settled) return
      settled = true
      cleanupTimer()
      resolve({
        url,
        pid: child.pid,
        stop() {
          stopping = true
          try { child.kill('SIGTERM') } catch {}
          const t = setTimeout(() => { try { child.kill('SIGKILL') } catch {} }, 3000)
          t.unref?.()
        },
      })
    }

    const onData = (chunk) => {
      if (settled) return
      buf += chunk.toString('utf8')
      if (buf.length > 65536) buf = buf.slice(-32768)
      if (named) {
        if (/(?:Registered tunnel connection|Connection [0-9a-z]+ registered)/i.test(buf)) {
          ready(`https://${tunnel.hostname}`)
        }
      } else {
        const url = findQuickUrl(buf)
        if (url) ready(url)
      }
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.once('error', (err) => fail(err))
    child.once('exit', (code, signal) => {
      if (!settled) { fail(new Error(`cloudflared 提前退出 (code=${code}, signal=${signal})`)); return }
      if (!stopping) {
        try { onUnexpectedExit(code, signal) } catch {}
      }
    })
  })
}

/* -------------------------------------------------------------------------- */
/* Runtime: tunnel priority rotation, health checks, mail dispatch            */
/* -------------------------------------------------------------------------- */

function createRuntime(cfg, authUrl = (u) => u) {
  const state = {
    phase: 'idle',          // idle | starting | ready | waiting | stopped
    tunnelId: null,
    tunnelType: null,
    url: null,
    origin: null,
    since: null,
    lastError: null,
    attempts: [],
    lastMail: null,
    round: 0,
  }

  let disposed = false
  let running = false
  let order = cfg.tunnels
  let index = 0
  let streak = 0
  let generation = 0
  let active = null
  const timers = new Set()

  function setState(patch) { Object.assign(state, patch) }

  function later(fn, ms) {
    const t = setTimeout(() => { timers.delete(t); fn() }, ms)
    t.unref?.()
    timers.add(t)
    return t
  }
  function clearTimers() {
    for (const t of timers) { try { clearTimeout(t); clearInterval(t) } catch {} }
    timers.clear()
  }

  function pushAttempt(entry) {
    state.attempts.push({ at: new Date().toISOString(), ...entry })
    if (state.attempts.length > 30) state.attempts.splice(0, state.attempts.length - 30)
  }

  function summarize() {
    return {
      ...state,
      running,
      tunnels: order.map(t => ({ id: t.id, type: t.type, fixed: t.fixed === true, hostname: t.hostname })),
      mail: cfg.mail ? { enabled: true, host: cfg.mail.host, port: cfg.mail.port, to: cfg.mail.to } : null,
    }
  }

  function persist() {
    if (!cfg.stateFile) return
    try {
      mkdirSync(dirname(cfg.stateFile), { recursive: true })
      writeFileSync(cfg.stateFile, JSON.stringify(summarize(), null, 2))
    } catch { /* best effort */ }
  }

  async function sendLinkMail(reason, tunnel, url) {
    if (!cfg.mail) { state.lastMail = { ok: false, at: new Date().toISOString(), error: 'mail 未配置' }; return }
    const kind = tunnel.type === 'cloudflared-named' ? '固定域名' : '快速隧道'
    const subject = `${cfg.mail.subjectPrefix || '[DSH] '}公网链接 ${url}`
    const text = [
      'DSH 公网访问链接已就绪。',
      '',
      `公网链接: ${url}`,
      `隧道: ${tunnel.id} (${tunnel.type}, ${kind})`,
      `时间: ${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`,
      `触发: ${reason}`,
      '',
      '本邮件由 dsh-tunnel-mail 插件自动发送。',
      '',
    ].join('\n')
    try {
      await sendSmtp(cfg.mail, subject, text)
      state.lastMail = { ok: true, at: new Date().toISOString(), to: [...cfg.mail.to], url }
      log('邮件已发送:', cfg.mail.to.join(', '))
    } catch (err) {
      state.lastMail = { ok: false, at: new Date().toISOString(), to: [...cfg.mail.to], error: String(err?.message || err) }
      log('邮件发送失败:', String(err?.message || err))
    }
    persist()
  }

  async function probe(url) {
    const ctl = new AbortController()
    const t = setTimeout(() => ctl.abort(), cfg.healthTimeoutMs)
    t.unref?.()
    try {
      const res = await fetch(url, { method: 'GET', redirect: 'manual', signal: ctl.signal })
      const ok = res.status < 500
      try { await res.body?.cancel?.() } catch {}
      return ok
    } catch { return false } finally { clearTimeout(t) }
  }

  let healthTimer = null
  let healthFails = 0

  function clearHealth() {
    if (healthTimer) { try { clearInterval(healthTimer) } catch {} healthTimer = null }
    healthFails = 0
  }

  function startHealth(gen) {
    clearHealth()
    const tick = async () => {
      if (gen !== generation || !running || !state.url) return
      const ok = await probe(state.origin || state.url)
      if (gen !== generation) return
      if (ok) { healthFails = 0; return }
      healthFails += 1
      log(`健康检查失败 ${healthFails}/${cfg.healthFailThreshold}: ${state.origin || state.url}`)
      if (healthFails >= cfg.healthFailThreshold) {
        state.lastError = 'health_check_failed'
        rotateFromFailure('health_check_failed')
      }
    }
    healthTimer = setInterval(tick, cfg.healthIntervalMs)
    healthTimer.unref?.()
    later(tick, Math.min(3000, cfg.healthIntervalMs))
  }

  function stopActive() {
    if (active) { try { active.stop() } catch {} active = null }
  }

  function rotateFromFailure(reason) {
    if (!running) return
    generation += 1
    clearHealth()
    stopActive()
    streak += 1
    let delay = cfg.retryDelayMs
    if (streak >= order.length) { streak = 0; index = 0; delay = cfg.allFailedCooldownMs }
    else index = (index + 1) % order.length
    setState({ phase: 'waiting', tunnelId: null, tunnelType: null, url: null, origin: null, lastError: reason })
    log(`轮换下一条隧道（${reason}），${delay}ms 后重试`)
    persist()
    later(() => { attempt() }, delay)
  }

  async function attempt() {
    if (!running || disposed) return
    const gen = generation
    const tunnel = order[index]
    setState({ phase: 'starting', tunnelId: tunnel.id, tunnelType: tunnel.type, url: null, origin: null, lastError: null })
    log(`启动隧道 ${tunnel.id} (${tunnel.type}) → ${cfg.target}`)
    persist()

    try {
      const handle = await launchTunnel(tunnel, cfg, () => {
        if (gen !== generation || !running) return
        log('隧道进程意外退出:', tunnel.id)
        state.lastError = 'process_exited'
        rotateFromFailure('process_exited')
      })
      if (gen !== generation || !running) { try { handle.stop() } catch {} return }
      active = handle
      const origin = handle.url
      let link = origin
      try { link = authUrl(origin) || origin } catch {}
      setState({ phase: 'ready', url: link, origin, since: new Date().toISOString(), lastError: null })
      pushAttempt({ tunnelId: tunnel.id, type: tunnel.type, ok: true, url: origin })
      log('隧道就绪:', link)
      startHealth(gen)
      persist()
      await sendLinkMail('tunnel_ready', tunnel, link)
    } catch (err) {
      if (gen !== generation || !running) return
      const msg = String(err?.message || err)
      state.lastError = msg
      pushAttempt({ tunnelId: tunnel.id, type: tunnel.type, ok: false, error: msg })
      log(`隧道 ${tunnel.id} 启动失败: ${msg}`)
      streak += 1
      let delay = cfg.retryDelayMs
      if (streak >= order.length) { streak = 0; index = 0; delay = cfg.allFailedCooldownMs }
      else index = (index + 1) % order.length
      setState({ phase: 'waiting' })
      persist()
      later(() => { attempt() }, delay)
    }
  }

  function start() {
    if (running || disposed) return
    running = true
    streak = 0
    index = 0
    generation += 1
    attempt()
  }

  function stop() {
    running = false
    generation += 1
    clearTimers()
    clearHealth()
    stopActive()
    setState({ phase: 'stopped', url: null, origin: null })
    persist()
  }

  function rotate() {
    if (!running) { start(); return }
    generation += 1
    clearHealth(); clearTimers(); stopActive()
    // 立即切到下一条
    index = (index + 1) % order.length
    streak = 0
    setState({ phase: 'waiting', url: null, origin: null })
    attempt()
  }

  async function resend() {
    if (!state.url) return { ok: false, message: '当前没有就绪的隧道，无法发送邮件。' }
    if (!cfg.mail) return { ok: false, message: 'mail 未配置。' }
    const tunnel = order[index] || { id: state.tunnelId, type: state.tunnelType }
    await sendLinkMail('manual_resend', tunnel, state.url)
    return state.lastMail?.ok
      ? { ok: true, message: `已重发：${state.url} → ${cfg.mail.to.join(', ')}` }
      : { ok: false, message: `发送失败：${state.lastMail?.error || 'unknown'}` }
  }

  function dispose() {
    disposed = true
    stop()
  }

  return { start, stop, rotate, resend, summarize, dispose, get state() { return state } }
}

/* -------------------------------------------------------------------------- */
/* Console data (native dsh-go panel + web dashboard)                          */
/* -------------------------------------------------------------------------- */

function fmtTime(value) {
  if (!value) return '—'
  try { return new Date(value).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) } catch { return String(value) }
}

function consoleSnapshot(s) {
  const phaseText = { idle: '空闲', starting: '正在启动', ready: '已就绪', waiting: '等待重试', stopped: '已停止' }[s.phase] || String(s.phase || '')
  const tone = s.phase === 'ready' ? 'good' : s.phase === 'starting' ? 'warn' : s.phase === 'waiting' ? 'warn' : s.phase === 'stopped' ? 'bad' : 'info'
  const statusText = s.phase === 'ready' ? '公网已就绪：' + (s.origin || s.url || '') : phaseText + (s.lastError ? '：' + s.lastError : '')
  const lm = s.lastMail
  const mailText = !lm
    ? '还没发过'
    : lm.ok ? '已发送 → ' + (lm.to || []).join(', ') + ' · ' + fmtTime(lm.at) : '失败：' + (lm.error || '') + ' · ' + fmtTime(lm.at)
  const tunnels = (s.tunnels || []).map(t => ({
    title: t.id,
    subtitle: t.type + (t.fixed ? ' · 固定域名' : ''),
    trailing: t.id === s.tunnelId ? '当前' : '',
    tone: t.id === s.tunnelId ? 'info' : undefined,
  }))
  const attempts = (s.attempts || []).slice(-8).reverse().map(a => ({
    title: String(a.at || '').replace('T', ' ').slice(0, 19) + ' · ' + (a.tunnelId || ''),
    subtitle: a.ok ? (a.url || '') : (a.error || ''),
    tone: a.ok ? 'good' : 'bad',
  }))
  return {
    phase: s.phase || '',
    phaseText,
    tone,
    statusText,
    url: s.url || '—',
    origin: s.origin || '—',
    hasUrl: !!s.url,
    tunnelId: s.tunnelId || '—',
    tunnelType: s.tunnelType || '—',
    tunnelLabel: (s.tunnelId || '—') + ' · ' + (s.tunnelType || '—'),
    since: fmtTime(s.since),
    lastErrorText: s.lastError || '—',
    mailText,
    tunnels,
    attempts,
    footer: '共 ' + (s.tunnels || []).length + ' 条隧道 · 自动刷新',
  }
}

function nativePanelView() {
  return {
    v: 2,
    type: 'stack',
    title: '隧道邮件控制台',
    children: [
      { type: 'callout', text: { $: 'data.statusText' }, tone: { $: 'data.tone' } },
      { type: 'keyValue', items: [
        ['公网链接', { $: 'data.url' }],
        ['当前隧道', { $: 'data.tunnelLabel' }],
        ['就绪时间', { $: 'data.since' }],
        ['上次发信', { $: 'data.mailText' }],
        ['上次错误', { $: 'data.lastErrorText' }],
      ] },
      { type: 'actions', items: [
        { label: '复制链接', action: 'copy-url' },
        { label: '立即轮换', action: 'rotate' },
        { label: '重发邮件', action: 'send' },
      ] },
      { type: 'actions', items: [
        { label: '启动', action: 'start' },
        { label: '停止', action: 'stop' },
        { label: '刷新', action: 'refresh' },
      ] },
      { type: 'text', text: '隧道列表（优先级从上到下）', style: { weight: 'bold' } },
      { type: 'list', items: { $: 'data.tunnels' } },
      { type: 'text', text: '最近尝试', style: { weight: 'bold' } },
      { type: 'list', items: { $: 'data.attempts' } },
      { type: 'text', text: { $: 'data.footer' }, tone: 'muted' },
    ],
  }
}

const WEB_PREFIX = '/dsh-tunnel-mail'

function webJson(res, code, body) {
  const text = JSON.stringify(body)
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text), 'cache-control': 'no-store' })
  res.end(text)
}

function readWebJson(req, limit = 64 * 1024) {
  return new Promise((resolve) => {
    let n = 0; const chunks = []
    req.on('data', (d) => { n += d.length; if (n > limit) { try { req.destroy() } catch {} resolve(null); return } chunks.push(d) })
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')) } catch { resolve(null) } })
    req.on('error', () => resolve(null))
  })
}

function makeWebHandler(runtime) {
  return async function handle(req, res) {
    const url = new URL(req.url ?? '/', 'http://dsh-tunnel-mail.invalid')
    const tail = url.pathname === WEB_PREFIX ? '/' : url.pathname.slice(WEB_PREFIX.length)
    try {
      if (tail === '/' || tail === '/dashboard') {
        const html = dashboardHtml()
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': Buffer.byteLength(html), 'cache-control': 'no-store' })
        res.end(html)
        return
      }
      if (tail === '/api/state') return webJson(res, 200, { ok: true, state: runtime.summarize(), console: consoleSnapshot(runtime.summarize()) })
      if (tail === '/api/action' && req.method === 'POST') {
        const body = await readWebJson(req) || {}
        const action = String(body.action || '')
        if (action === 'start') { runtime.start(); return webJson(res, 200, { ok: true, message: '已启动隧道轮换', state: runtime.summarize() }) }
        if (action === 'stop') { runtime.stop(); return webJson(res, 200, { ok: true, message: '已停止隧道', state: runtime.summarize() }) }
        if (action === 'rotate') { runtime.rotate(); return webJson(res, 200, { ok: true, message: '已切换到下一条隧道', state: runtime.summarize() }) }
        if (action === 'send') { const r = await runtime.resend(); return webJson(res, 200, { ok: r.ok, message: r.message, state: runtime.summarize() }) }
        if (action === 'refresh') return webJson(res, 200, { ok: true, message: '已刷新', state: runtime.summarize() })
        return webJson(res, 400, { ok: false, message: '未知 action' })
      }
      return webJson(res, 404, { ok: false, message: 'not found' })
    } catch (err) {
      return webJson(res, 500, { ok: false, message: String(err?.message || err) })
    }
  }
}

function registerNativeConsole(ctx, runtime) {
  ctx.inject(['dshGo'], (inner) => {
    try {
      inner.dshGo.on('tm-copy-url', () => {
        const s = runtime.summarize()
        return s.url ? { copy: s.url, toast: '公网链接已复制' } : { toast: '隧道还没就绪' }
      })
      inner.dshGo.on('tm-status', () => {
        const s = runtime.summarize()
        if (s.phase === 'ready') return { toast: '已就绪：' + String(s.origin || s.url || '').replace(/^https?:\/\//, '').slice(0, 24) }
        return { toast: ('隧道状态：' + (s.phase || 'unknown')).slice(0, 40) }
      })
      inner.dshGo.strip('tm-strip', (scope, emit) => {
        const tick = () => {
          const s = runtime.summarize()
          let text = '隧道 ' + (s.phase === 'ready' ? '已就绪 ' + String(s.origin || s.url || '').replace(/^https?:\/\//, '') : (s.phase || ''))
          text = text.slice(0, 24)
          emit({ text, icon: 'globe' })
        }
        tick()
        const t = setInterval(tick, 3000); t.unref?.()
        return () => clearInterval(t)
      })
      inner.dshGo.panel('tunnel-console', {
        view: () => nativePanelView(),
        data: (scope, emit) => {
          let stopped = false
          const tick = () => { if (!stopped) emit(consoleSnapshot(runtime.summarize())) }
          tick()
          const t = setInterval(tick, 3000); t.unref?.()
          return () => { stopped = true; clearInterval(t) }
        },
        actions: {
          'copy-url': () => {
            const s = runtime.summarize()
            return s.url ? { copy: s.url, toast: '公网链接已复制' } : { toast: '隧道还没就绪' }
          },
          start: () => { runtime.start(); return { patch: consoleSnapshot(runtime.summarize()), toast: '已启动隧道' } },
          stop: () => { runtime.stop(); return { patch: consoleSnapshot(runtime.summarize()), toast: '已停止隧道' } },
          rotate: () => { runtime.rotate(); return { patch: consoleSnapshot(runtime.summarize()), toast: '已切换到下一条隧道' } },
          send: () => ({
            pending: { label: '正在发送邮件', timeoutMs: 30000 },
            result: async () => { const r = await runtime.resend(); return { patch: consoleSnapshot(runtime.summarize()), toast: String(r.message || '').slice(0, 40) } },
          }),
          refresh: () => ({ patch: consoleSnapshot(runtime.summarize()), toast: '已刷新' }),
        },
      })
    } catch (err) {
      log('注册原生控制台失败:', String(err?.message || err))
    }
  })
}

/* -------------------------------------------------------------------------- */
/* Plugin apply                                                               */
/* -------------------------------------------------------------------------- */

export function apply(ctx, rowConfig) {
  const cfg = normalizeConfig(rowConfig)
  if (!cfg.target) {
    try {
      const ws = ctx.get('webServer')
      if (ws && ws.port) cfg.target = normalizeTarget(`http://127.0.0.1:${ws.port}`)
    } catch {}
    if (!cfg.target) cfg.target = 'http://127.0.0.1:3080'
  }
  if (!cfg.stateFile) {
    try {
      if (typeof rowConfig?.configFile === 'string' && rowConfig.configFile) {
        cfg.stateFile = join(dirname(rowConfig.configFile), 'state.json')
      }
    } catch {}
  }
  const connectionService = () => {
    try { return (typeof ctx.get === 'function' ? ctx.get('connection') : undefined) || ctx.connection } catch { return undefined }
  }
  // 公网隧道 Host 不在 loopback 里，Connection 的 Host/Origin 栅栏会 403 掉插件模块路由：
  // 隧道就绪时把该 Host 加进 connection.trustedHosts（.ts.net 同一机制）。
  const trustTunnelHost = (origin) => {
    try {
      const conn = connectionService()
      if (!conn) return
      const host = new URL(origin).hostname.toLowerCase()
      if (Array.isArray(conn.trustedHosts) && !conn.trustedHosts.includes(host)) conn.trustedHosts.push(host)
      try { conn.allowsRemoteAuthorities = true } catch {}
    } catch {}
  }
  const authUrl = (origin) => {
    trustTunnelHost(origin)
    try {
      const conn = connectionService()
      if (conn && typeof conn.authenticatedUrl === 'function') return conn.authenticatedUrl(origin)
    } catch {}
    return origin
  }
  const runtime = createRuntime(cfg, authUrl)

  ctx.effect(() => {
    if (cfg.autoStart) runtime.start()
    return () => runtime.dispose()
  })

  const toolDef = {
    name: 'dsh_tunnel_mail',
    description:
      '查看或控制 dsh-tunnel-mail 插件：查看公网隧道与邮件发送状态（status）、启动隧道轮换（start）、停止（stop）、立刻切换到下一条隧道（rotate）、重发当前公网链接邮件（send）。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'start', 'stop', 'rotate', 'send'], description: '要执行的操作' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          message: { type: 'string' },
          state: { type: 'string' },
        },
        required: ['ok', 'message'],
        additionalProperties: true,
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(args) {
      const action = args?.action
      if (action === 'status') {
        const s = runtime.summarize()
        return { ok: true, message: JSON.stringify(s, null, 2), state: JSON.stringify(s) }
      }
      if (action === 'start') { runtime.start(); return { ok: true, message: '已启动 dsh-tunnel-mail 隧道轮换。', state: JSON.stringify(runtime.summarize()) } }
      if (action === 'stop') { runtime.stop(); return { ok: true, message: '已停止 dsh-tunnel-mail 隧道。', state: JSON.stringify(runtime.summarize()) } }
      if (action === 'rotate') { runtime.rotate(); return { ok: true, message: '已切换到下一条隧道。', state: JSON.stringify(runtime.summarize()) } }
      if (action === 'send') {
        const r = await runtime.resend()
        return { ok: r.ok, message: r.message, state: JSON.stringify(runtime.summarize()) }
      }
      return { ok: false, message: `未知 action: ${String(action)}` }
    },
  }

  try {
    const disposeTool = ctx.tools.register(toolDef)
    ctx.effect(() => disposeTool)
  } catch (err) {
    log('注册工具 dsh_tunnel_mail 失败:', String(err?.message || err))
  }

  // 网页版控制台：Harness Web 同源路由 /dsh-tunnel-mail/dashboard + /api/*
  ctx.inject(['webServer'], (webCtx) => {
    try {
      webCtx.effect(
        () => webCtx.webServer.register({ kind: 'prefix', path: WEB_PREFIX, handler: makeWebHandler(runtime) }),
        'dsh-tunnel-mail: /dsh-tunnel-mail routes',
      )
    } catch (err) {
      log('注册网页控制台路由失败:', String(err?.message || err))
    }
  })

  // 原生控制台：dsh-go App 的输入框状态条 + 面板
  registerNativeConsole(ctx, runtime)
}

/* 仅供本地测试的导出（不影响插件加载） */
export const __test = { normalizeConfig, buildMailText, findQuickUrl, findLocalhostRunUrl, sendSmtp, consoleSnapshot, nativePanelView, makeWebHandler, dashboardHtml }
