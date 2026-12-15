/**
 * dsh-tunnel-mail 的网页版控制台（Harness Web 同源路由 `/dsh-tunnel-mail/dashboard`）。
 * 独立 HTML + 原生 fetch，无外部资源。被 Web 客户端插件的 iframe 页面加载。
 */
export function dashboardHtml() {
  const css = `
  :root { color-scheme: dark; --bg:#0b1220; --card:#121b2e; --line:#24324d; --fg:#e6edf7; --muted:#8ea3bf; --acc:#38bdf8; --ok:#22c55e; --warn:#f59e0b; --bad:#ef4444; }
  @media (prefers-color-scheme: light) { :root { color-scheme: light; --bg:#f3f6fb; --card:#ffffff; --line:#d7e0ee; --fg:#152033; --muted:#5b6b84; --acc:#0ea5e9; --ok:#16a34a; --warn:#d97706; --bad:#dc2626; } }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--fg); font:14px/1.5 -apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif; }
  main { max-width: 860px; margin: 0 auto; padding: 18px 16px 40px; }
  header { display:flex; align-items:center; gap:10px; flex-wrap:wrap; margin-bottom:12px; }
  h1 { font-size:18px; margin:0; }
  .badge { display:inline-block; padding:2px 10px; border-radius:999px; font-size:12px; font-weight:600; border:1px solid var(--line); }
  .badge.ok { color:var(--ok); border-color:var(--ok); } .badge.warn { color:var(--warn); border-color:var(--warn); } .badge.bad { color:var(--bad); border-color:var(--bad); }
  .card { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:12px 14px; margin:10px 0; }
  .label { font-size:12px; color:var(--muted); margin-bottom:4px; }
  .urlrow { display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
  code.url { flex:1 1 260px; font-size:15px; word-break:break-all; background:rgba(127,127,127,.12); padding:6px 9px; border-radius:8px; }
  button { border:1px solid var(--line); background:var(--card); color:var(--fg); border-radius:8px; padding:6px 12px; font-size:13px; cursor:pointer; }
  button:hover { border-color:var(--acc); } button:disabled { opacity:.5; cursor:default; }
  button.primary { border-color:var(--acc); color:var(--acc); }
  .row { display:flex; gap:8px; flex-wrap:wrap; margin-top:8px; }
  .kv { display:grid; grid-template-columns:100px 1fr; gap:3px 10px; font-size:13px; }
  .kv div:nth-child(odd) { color:var(--muted); }
  table { width:100%; border-collapse:collapse; font-size:12.5px; } th,td { text-align:left; padding:4px 6px; border-bottom:1px solid var(--line); vertical-align:top; word-break:break-all; }
  th { color:var(--muted); font-weight:500; }
  .muted { color:var(--muted); }
  #toast { position:fixed; left:50%; bottom:18px; transform:translateX(-50%); background:var(--fg); color:var(--bg); padding:6px 14px; border-radius:999px; font-size:13px; opacity:0; transition:opacity .2s; pointer-events:none; }
  #toast.show { opacity:1; }
  @media (max-width:520px) { .kv { grid-template-columns:84px 1fr; } main { padding:12px 10px 30px; } }
  `
  const js = `
  const $ = (id) => document.getElementById(id);
  let lastState = null;
  function esc(v) { return String(v === undefined || v === null ? '' : v); }
  function showToast(t) { const el = $('toast'); el.textContent = t; el.classList.add('show'); setTimeout(() => el.classList.remove('show'), 1800); }
  function badgeClass(phase) { return phase === 'ready' ? 'ok' : phase === 'starting' ? 'warn' : (phase === 'waiting' || phase === 'stopped' ? 'warn' : 'bad'); }
  function render(s) {
    lastState = s;
    const b = $('phase'); b.textContent = s.phase || 'unknown'; b.className = 'badge ' + badgeClass(s.phase);
    $('url').textContent = s.url || '（还没有公网链接）';
    $('tunnel').textContent = (s.tunnelId || '—') + ' · ' + (s.tunnelType || '—');
    $('since').textContent = s.since || '—';
    $('lastError').textContent = s.lastError || '—';
    const lm = s.lastMail;
    $('mail').textContent = lm ? (lm.ok ? ('已发送 → ' + (lm.to || []).join(', ') + ' @ ' + (lm.at || '')) : ('失败：' + (lm.error || '') + ' @ ' + (lm.at || ''))) : '还没发过';
    const tl = $('tunnels'); tl.innerHTML = '';
    (s.tunnels || []).forEach((t) => {
      const tr = document.createElement('tr');
      tr.innerHTML = '<td>' + esc(t.id) + '</td><td>' + esc(t.type) + '</td><td>' + (t.fixed ? '是' : '否') + '</td><td>' + (t.id === s.tunnelId ? '← 当前' : '') + '</td>';
      tl.appendChild(tr);
    });
    const al = $('attempts'); al.innerHTML = '';
    (s.attempts || []).slice(-8).reverse().forEach((a) => {
      const tr = document.createElement('tr');
      tr.innerHTML = '<td>' + esc(a.at) + '</td><td>' + esc(a.tunnelId) + '</td><td>' + (a.ok ? '✓' : '✗') + '</td><td>' + esc(a.ok ? a.url : a.error) + '</td>';
      al.appendChild(tr);
    });
  }
  async function load() {
    try { const r = await fetch('/dsh-tunnel-mail/api/state', { cache: 'no-store' }); const j = await r.json(); if (j && j.state) render(j.state); }
    catch (e) { $('phase').textContent = '连接失败'; }
  }
  async function act(a) {
    try {
      const r = await fetch('/dsh-tunnel-mail/api/action', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: a }) });
      const j = await r.json();
      if (j && j.state) render(j.state);
      showToast(j && j.message ? j.message : (j && j.ok ? '完成' : '失败'));
    } catch (e) { showToast('请求失败：' + e.message); }
  }
  async function copyUrl() {
    const u = (lastState && lastState.url) || '';
    if (!u) { showToast('还没有公网链接'); return; }
    try { await navigator.clipboard.writeText(u); showToast('公网链接已复制'); }
    catch (e) {
      const ta = document.createElement('textarea'); ta.value = u; document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); showToast('公网链接已复制'); } catch (e2) { showToast('复制失败，请手动选择'); }
      ta.remove();
    }
  }
  window.addEventListener('load', () => {
    load(); setInterval(load, 2000);
    $('copy').onclick = copyUrl;
    $('b-start').onclick = () => act('start');
    $('b-stop').onclick = () => act('stop');
    $('b-rotate').onclick = () => act('rotate');
    $('b-send').onclick = () => act('send');
    $('b-refresh').onclick = load;
  });
  `
  return '<!doctype html>\n<html lang="zh-CN">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>DSH 隧道邮件控制台</title>\n<style>' + css + '</style>\n</head>\n<body>\n<main>\n' +
    '<header><h1>DSH 隧道邮件控制台</h1><span id="phase" class="badge">…</span><span class="muted">dsh-tunnel-mail</span></header>\n' +
    '<section class="card"><div class="label">公网链接（含登录令牌，点右侧按钮复制）</div><div class="urlrow"><code id="url" class="url">—</code><button id="copy" class="primary">复制链接</button></div>\n' +
    '<div class="row"><button id="b-start">启动隧道</button><button id="b-stop">停止</button><button id="b-rotate">立即轮换</button><button id="b-send">重发邮件</button><button id="b-refresh">刷新</button></div></section>\n' +
    '<section class="card"><div class="kv"><div>当前隧道</div><div id="tunnel">—</div><div>就绪时间</div><div id="since">—</div><div>上次错误</div><div id="lastError">—</div><div>上次发信</div><div id="mail">—</div></div></section>\n' +
    '<section class="card"><div class="label">隧道列表（优先级从上到下，固定域名优先）</div><table><thead><tr><th>id</th><th>类型</th><th>固定域名</th><th>当前</th></tr></thead><tbody id="tunnels"></tbody></table></section>\n' +
    '<section class="card"><div class="label">最近尝试</div><table><thead><tr><th>时间</th><th>隧道</th><th>结果</th><th>详情</th></tr></thead><tbody id="attempts"></tbody></table></section>\n' +
    '</main>\n<div id="toast"></div>\n<script>' + js + '</script>\n</body>\n</html>'
}
