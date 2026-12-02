/**
 * 最小供水网络管理：列出当前案例算过的网络，选中一个作为「当前网络」。
 *
 * 当前网络是全局口径：实测质量检查的图层、优化调度的 SLP 目标、边界重建与结果预览
 * 都读同一份（服务端 <caseDir>/min_supply_networks.json 的 activeId）。
 *
 * API：
 *   GET    /api/opt-milp/min-supply/networks?case=
 *   GET    /api/opt-milp/min-supply/network?case=&id=      (id 省略 → 当前网络详情)
 *   POST   /api/opt-milp/min-supply/active {case, id}
 *   DELETE /api/opt-milp/min-supply/networks?case=&id=
 */
(function ocisMinSupplyManager() {
	'use strict';

	var DIALOG_ID = 'ocisMinSupplyManagerDlg';

	function caseName() {
		try {
			var p = new URLSearchParams(window.location.search);
			return String(p.get('data') || window.__ocisCurrentCaseName || '').trim();
		} catch (e) {
			return String(window.__ocisCurrentCaseName || '').trim();
		}
	}

	function applyToLayer(net) {
		if (!net || !net.nodes || !net.nodes.length) return false;
		if (!window.OcisMinSupply || typeof window.OcisMinSupply.applyNetwork !== 'function') return false;
		var set = Object.create(null);
		net.nodes.forEach(function (n) { set[n] = true; });
		window.OcisMinSupply.applyNetwork(
			{ caseName: net.caseName || caseName(), poolSources: net.poolSources || [], nodes: net.nodes },
			{ summary: '当前网络：' + (net.poolSources || []).length + ' 渠段 / ' + net.nodes.length + ' 节点' }
		);
		return true;
	}

	function syncSession(caseN, net) {
		try {
			sessionStorage.setItem('ocisMinSupplySelection', JSON.stringify({
				caseName: caseN,
				poolSources: net.poolSources || [],
				nodes: net.nodes || []
			}));
		} catch (e) { /* ignore */ }
	}

	function fmtTime(iso) {
		if (!iso) return '';
		var d = new Date(iso);
		if (!isFinite(d.getTime())) return String(iso);
		function p2(v) { return (v < 10 ? '0' : '') + v; }
		return (d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes());
	}

	function render(dlg, data) {
		var body = dlg.querySelector('#ocisMinSupList');
		if (!body) return;
		if (!data || !data.ok) {
			body.innerHTML = '<div style="padding:8px;color:#e06c75">读取失败：' + ((data && data.error) || '') + '</div>';
			return;
		}
		var items = data.items || [];
		if (!items.length) {
			body.innerHTML = '<div style="padding:8px;opacity:.7">还没有保存过网络。先在「实测质量检查」里点一次「最小供水网络」。</div>';
			return;
		}
		var html = '';
		items.forEach(function (it) {
			var active = it.id === data.activeId;
			html += '<div class="ocis-msm-row" data-id="' + it.id + '"' +
				' style="display:flex;align-items:center;gap:8px;padding:5px 8px;border-radius:8px;' +
				(active ? 'background:rgba(6,182,212,.14);' : '') + '">' +
				'<b style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' +
				(active ? '● ' : '') + (it.name || it.id) + '</b>' +
				'<span style="opacity:.7;font-size:11px">' + (it.source || '') + ' · ' +
				it.pools + ' 渠段 / ' + it.nodes + ' 节点 · ' + fmtTime(it.createdAt) + '</span>' +
				'<button type="button" data-act="active" ' + (active ? 'disabled' : '') +
				' style="padding:1px 8px;border-radius:999px;border:1px solid rgba(91,77,184,.5);background:transparent;cursor:pointer">' +
				(active ? '当前' : '设为此网络') + '</button>' +
				'<button type="button" data-act="delete" title="删除" ' +
				'style="padding:1px 8px;border-radius:999px;border:1px solid rgba(220,38,38,.4);background:transparent;cursor:pointer">删</button>' +
				'</div>';
		});
		body.innerHTML = html;
	}

	function load(dlg) {
		var caseN = caseName();
		if (!caseN) return;
		fetch('/api/opt-milp/min-supply/networks?case=' + encodeURIComponent(caseN) + '&_=' + Date.now())
			.then(function (r) { return r.json(); })
			.then(function (data) { render(dlg, data); })
			.catch(function (err) {
				render(dlg, { ok: false, error: String(err && err.message || err) });
			});
	}

	function activate(dlg, id) {
		var caseN = caseName();
		return fetch('/api/opt-milp/min-supply/network?case=' + encodeURIComponent(caseN) +
			'&id=' + encodeURIComponent(id))
			.then(function (r) { return r.json(); })
			.then(function (net) {
				if (!net || net.ok === false) throw new Error((net && net.error) || '读取网络失败');
				return fetch('/api/opt-milp/min-supply/active', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ case: caseN, id: id })
				}).then(function () { return net; });
			})
			.then(function (net) {
				applyToLayer(net);
				syncSession(caseN, net);
				load(dlg);
			})
			.catch(function (err) {
				window.alert('切换网络失败：' + (err && err.message ? err.message : err));
			});
	}

	function open() {
		var caseN = caseName();
		if (!caseN) { window.alert('请先打开工程'); return; }
		if (document.getElementById(DIALOG_ID)) {
			if (typeof jQuery !== 'undefined' && jQuery('#' + DIALOG_ID).data('ui-dialog')) {
				jQuery('#' + DIALOG_ID).dialog('open');
				load(document.getElementById(DIALOG_ID));
			}
			return;
		}
		var dlg = document.createElement('div');
		dlg.id = DIALOG_ID;
		dlg.innerHTML = '' +
			'<div style="display:flex;gap:8px;align-items:center;padding:0 4px 6px;font:12px/1.6 ' +
			'"Source Sans 3","Microsoft YaHei",sans-serif">' +
			'<span style="flex:1;opacity:.75">当前案例：<b>' + caseN + '</b> · 选中的网络会同步给图层、优化调度和边界重建</span>' +
			'<button type="button" id="ocisMinSupRefresh" style="padding:2px 10px;border-radius:999px;' +
			'border:1px solid rgba(91,77,184,.5);background:transparent;cursor:pointer">刷新</button>' +
			'</div>' +
			'<div id="ocisMinSupList" style="max-height:340px;overflow:auto;font:12px/1.7 ' +
			'"Source Sans 3","Microsoft YaHei",sans-serif"></div>';
		document.body.appendChild(dlg);

		dlg.querySelector('#ocisMinSupRefresh').addEventListener('click', function () { load(dlg); });
		dlg.addEventListener('click', function (ev) {
			var btn = ev.target && ev.target.closest ? ev.target.closest('button[data-act]') : null;
			if (!btn) return;
			var row = btn.closest('.ocis-msm-row');
			var id = row && row.getAttribute('data-id');
			if (!id) return;
			if (btn.getAttribute('data-act') === 'active') activate(dlg, id);
			else if (btn.getAttribute('data-act') === 'delete') {
				if (!window.confirm('删除这个网络？（不影响已算出的方案文件）')) return;
				fetch('/api/opt-milp/min-supply/networks?case=' + encodeURIComponent(caseName()) +
					'&id=' + encodeURIComponent(id), { method: 'DELETE' })
					.then(function () { load(dlg); });
			}
		});

		if (typeof jQuery === 'undefined') return;
		jQuery(dlg).dialog({
			title: '最小供水网络管理',
			width: Math.min(760, window.innerWidth - 60),
			height: 420,
			modal: false,
			position: { my: 'center center', at: 'center center', of: window, collision: 'fit' },
			buttons: { '关闭': function () { jQuery(this).dialog('close'); } }
		});
		load(dlg);
	}

	/** 右侧工具栏按钮（与「图层」同级）：打开网络管理。 */
	function ensureButton() {
		var host = document.getElementById('ocisTopoSide');
		if (!host) {
			host = document.createElement('div');
			host.id = 'ocisTopoSide';
			host.className = 'ocis-topo-side';
			document.body.appendChild(host);
		}
		var btn = document.getElementById('ocisMinSupplyManagerBtn');
		if (!btn) {
			btn = document.createElement('button');
			btn.type = 'button';
			btn.id = 'ocisMinSupplyManagerBtn';
			btn.title = '最小供水网络管理：选择当前网络（图层 / 优化调度 / 边界重建共用）';
			btn.textContent = '网络管理';
			btn.className = 'ocis-min-supply-chip ocis-layer-btn';
			btn.addEventListener('click', function () { open(); });
		}
		if (btn.parentElement !== host) host.appendChild(btn);
	}

	function boot() { ensureButton(); }

	if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
	else boot();

	window.OcisMinSupplyManager = { open: open };
})();
