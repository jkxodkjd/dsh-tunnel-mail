/**
 * dsh-tunnel-mail — Harness Web 客户端插件（网页版控制台入口）。
 * package.json 的 dsh.client={platform:"web"} + exports["./client"] 指向本文件。
 * 在左侧栏加一行「隧道邮件」，主区 iframe 指向宿主同源控制台 /dsh-tunnel-mail/dashboard。
 */
window.__ModuleLoader__.load({
	id: "dsh-tunnel-mail",
	factory: (require) => {
		var module = { exports: {} };
		const React = require("react");
		const h = React.createElement;
		const PANEL_ID = "dsh-tunnel-mail";
		const DASH_PATH = "/dsh-tunnel-mail/dashboard";
		const TIP = "DSH 公网隧道 · 双隧道轮换 · 邮件通知";

		function dashUrl() {
			try {
				return new URL(DASH_PATH, location.origin).href;
			} catch {
				return DASH_PATH;
			}
		}
		function PanelIcon() {
			return h("span", { "aria-hidden": "true", style: { fontSize: "15px", lineHeight: "1" } }, "🌐");
		}
		function Page() {
			return h(
				"div",
				{ style: { display: "flex", flexDirection: "column", height: "100%", minHeight: "420px", minWidth: 0, boxSizing: "border-box", overflow: "hidden", background: "var(--dsw-alias-bg-layer-1, transparent)" } },
				[
					h("div", { key: "tip", title: TIP, style: { flex: "none", padding: "3px 10px", fontSize: "11.5px", lineHeight: "18px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", color: "var(--dsw-alias-label-tertiary, #888)", borderBottom: "0.5px solid var(--dsw-alias-border-l2, #e5e5e5)", userSelect: "none", cursor: "default" } }, TIP),
					h("div", { key: "frame", style: { flex: "1 1 auto", minHeight: 0, position: "relative", overflow: "hidden", overscrollBehavior: "contain" } },
						h("iframe", { key: "dash", src: dashUrl(), title: "DSH 隧道邮件控制台", style: { position: "absolute", inset: 0, width: "100%", height: "100%", minHeight: "420px", display: "block", border: 0, background: "#0b1220" } })),
				],
			);
		}
		function apply(ctx) {
			ctx.slots.inject("sidebar.panellist", () => ctx.slots.register({ name: "sidebar.panellist", id: PANEL_ID, order: 9, label: "隧道邮件" }, PanelIcon));
			ctx.slots.inject("main", () => ctx.slots.register({ name: "main", key: PANEL_ID }, Page));
		}
		module.exports.name = "dsh-tunnel-mail";
		module.exports.apply = apply;
		module.exports.inject = ["slots"];
		return module.exports;
	},
});
