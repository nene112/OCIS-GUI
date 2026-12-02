/**
 * 拓扑页「AI 试验台」：内嵌本项目专用的独立 DSH 实例（默认 :3090）。
 *
 * - 地址来自 GET /api/ocis-dsh（服务端读 .dsh-ocis/url.txt，带 token）
 * - 实例没起时给出启动命令，而不是白屏
 * - 用 iframe 打开；DSH Web 不发送 X-Frame-Options，可被嵌
 */
(function ocisAiLab() {
	'use strict';

	var DIALOG_ID = 'ocisAiLabDlg';
	var FRAME_ID = 'ocisAiLabFrame';

	function sideHost() {
		var host = document.getElementById('ocisTopoSide');
		if (!host) {
			host = document.createElement('div');
			host.id = 'ocisTopoSide';
			host.className = 'ocis-topo-side';
			document.body.appendChild(host);
		}
		return host;
	}

	function ensureButton() {
		var btn = document.getElementById('ocisAiLabBtn');
		if (!btn) {
			btn = document.createElement('button');
			btn.type = 'button';
			btn.id = 'ocisAiLabBtn';
			btn.title = '打开本项目专用的 DSH 实例（调模型接口 / 取数 / 编排试验）';
			btn.textContent = 'AI 试验台';
		}
		btn.className = 'ocis-min-supply-chip ocis-layer-btn';
		var host = sideHost();
		if (btn.parentElement !== host) host.appendChild(btn);
	}

	function ensureDlg() {
		if (document.getElementById(DIALOG_ID)) return;
		var dlg = document.createElement('div');
		dlg.id = DIALOG_ID;
		dlg.style.cssText = 'display:flex;flex-direction:column;gap:8px;height:100%;';
		dlg.innerHTML = '' +
			'<div style="display:flex;align-items:center;gap:8px;padding:4px 8px;font:12px/1.6 ' +
			'"Source Sans 3","Microsoft YaHei",sans-serif">' +
			'<span id="ocisAiLabState" style="flex:1;color:#8b8b98"></span>' +
			'<label style="display:flex;align-items:center;gap:6px">' +
			'<input type="checkbox" id="ocisAiLabAuto"> 打开时自动拉起</label>' +
			'<button type="button" id="ocisAiLabReload" class="ocis-min-supply-chip">刷新</button>' +
			'</div>' +
			'<div id="ocisAiLabBody" style="flex:1;min-height:0;display:flex">' +
			'<iframe id="' + FRAME_ID + '" style="flex:1;border:0;border-radius:8px;background:#0f172a"></iframe>' +
			'</div>';
		document.body.appendChild(dlg);

		dlg.querySelector('#ocisAiLabReload').addEventListener('click', function () { load(true); });

		if (typeof jQuery === 'undefined') return;
		jQuery(dlg).dialog({
			title: 'AI 试验台（独立 DSH）',
			width: Math.min(1280, window.innerWidth - 60),
			height: Math.min(860, window.innerHeight - 80),
			modal: false,
			autoOpen: false,
			position: { my: 'center center', at: 'center center', of: window, collision: 'fit' },
			buttons: { '关闭': function () { jQuery(this).dialog('close'); } }
		});
	}

	function setState(text, bad) {
		var el = document.getElementById('ocisAiLabState');
		if (!el) return;
		el.textContent = text || '';
		el.style.color = bad ? '#e06c75' : '#8b8b98';
	}

	function showHint(html) {
		var body = document.getElementById('ocisAiLabBody');
		if (!body) return;
		body.innerHTML = '<div style="flex:1;display:flex;align-items:center;justify-content:center;' +
			'padding:24px;color:#cbd5e1;font:13px/1.8 "Source Sans 3","Microsoft YaHei",sans-serif;' +
			'background:#0f172a;border-radius:8px;white-space:pre-wrap">' + html + '</div>';
	}

	function load(force) {
		setState('检查 DSH 实例…', false);
		return fetch('/api/ocis-dsh?_=' + Date.now())
			.then(function (r) { return r.json(); })
			.then(function (info) {
				if (!info || !info.ok) throw new Error('接口失败');
				if (!info.up) {
					setState('实例未启动（端口 ' + info.port + '）', true);
					showHint('独立的 DSH 实例还没跑。\n\n在本机执行：\n  ' + info.start +
						'\n\n启动后点右上角「刷新」。');
					return info;
				}
				setState('已连接 ' + info.url.replace(/\?token=.*/, '') + ' · 端口 ' + info.port, false);
				if (force || !document.getElementById(FRAME_ID)) ensureDlg();
				var body = document.getElementById('ocisAiLabBody');
				if (body && !document.getElementById(FRAME_ID)) {
					body.innerHTML = '<iframe id="' + FRAME_ID + '" style="flex:1;border:0;border-radius:8px;background:#0f172a"></iframe>';
				}
				var frame = document.getElementById(FRAME_ID);
				if (frame && frame.src !== info.url) frame.src = info.url;
				return info;
			})
			.catch(function (err) {
				setState((err && err.message) || '读取失败', true);
				showHint('读取 /api/ocis-dsh 失败：' + ((err && err.message) || ''));
			});
	}

	function open() {
		ensureDlg();
		if (typeof jQuery === 'undefined') return;
		jQuery('#' + DIALOG_ID).dialog('open');
		load(true);
	}

	function boot() {
		ensureButton();
		document.addEventListener('click', function (ev) {
			var t = ev.target;
			if (!t || !t.closest || !t.closest('#ocisAiLabBtn')) return;
			ev.preventDefault();
			if (window.OcisSidePop) {
				window.OcisSidePop.toggle('#' + DIALOG_ID, 'ocisAiLabBtn', open);
				return;
			}
			open();
		});
	}

	window.OcisAiLab = { open: open, reload: function () { return load(true); } };

	if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
	else boot();
})();
