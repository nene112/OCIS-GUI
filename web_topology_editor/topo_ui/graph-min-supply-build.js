/**
 * 最小网络构建窗口（按渠道选择）：
 *  - 渠道列表来自 /api/opt-milp/min-supply/canals（包含没有实测数据的渠道）；
 *  - 构建时只取所选渠道的节制闸(type=4)作为边界/控制节点，补齐祖先渠段到水源；
 *  - 「松弛变量」权重随网络保存，边界重建默认沿用；
 *  - POST /api/opt-milp/min-supply/build 构建并登记为当前网络，随后套用到拓扑图图层。
 */
(function ocisMinSupplyBuild() {
	'use strict';

	var state = { dlg: null, canals: null, loading: false, busy: false, built: null, base: null, baseLoading: false };

	function caseName() {
		try {
			return String(new URLSearchParams(location.search).get('data') || window.__ocisCurrentCaseName || '').trim();
		} catch (e) { return String(window.__ocisCurrentCaseName || '').trim(); }
	}
	function $(sel) { return window.jQuery ? window.jQuery(sel) : null; }
	function el(tag, cls, text) {
		var d = document.createElement(tag);
		if (cls) d.className = cls;
		if (text != null) d.textContent = text;
		return d;
	}
	function toast(msg, bad) {
		var host = document.getElementById('ocisMinSupBuildMsg');
		if (host) {
			host.textContent = msg;
			host.className = 'omsb-msg' + (bad ? ' is-bad' : '');
		}
	}
	function injectStyle() {
		if (document.getElementById('ocisMinSupBuildStyle')) return;
		var st = document.createElement('style');
		st.id = 'ocisMinSupBuildStyle';
		st.textContent = [
			'#ocisMinSupBuildDlg{font:12px/1.45 "Source Sans 3","Microsoft YaHei",sans-serif}',
			'#ocisMinSupBuildDlg .omsb-note{color:#8b8b98;font-size:11.5px;line-height:1.5;margin:0 0 8px}',
			'#ocisMinSupBuildDlg .omsb-base{padding:4px 8px;margin:0 0 8px;border-radius:7px;background:rgba(34,197,94,.1);color:#3f6212;font-size:11.5px}',
			'body.dark #ocisMinSupBuildDlg .omsb-base{background:rgba(34,197,94,.16);color:#bbf7d0}',
			'#ocisMinSupBuildDlg .omsb-base.is-bad{background:rgba(239,68,68,.12);color:#b42318}',
			'body.dark #ocisMinSupBuildDlg .omsb-base.is-bad{color:#fca5a5}',
			'#ocisMinSupBuildDlg .omsb-bar{display:flex;gap:6px;align-items:center;margin-bottom:7px}',
			'#ocisMinSupBuildDlg .omsb-bar input{flex:1;height:26px;padding:0 8px;border-radius:7px;border:1px solid rgba(120,120,140,.4);background:transparent;color:inherit;font:12px "Source Sans 3","Microsoft YaHei",sans-serif}',
			'#ocisMinSupBuildDlg .omsb-mini{padding:2px 9px;border-radius:999px;border:1px solid rgba(91,77,184,.5);background:transparent;color:inherit;cursor:pointer;font-size:11px}',
			'#ocisMinSupBuildDlg .omsb-mini:hover{background:rgba(91,77,184,.14)}',
			'#ocisMinSupBuildDlg .omsb-list{max-height:300px;overflow:auto;border:1px solid rgba(120,120,140,.28);border-radius:9px;padding:4px}',
			'#ocisMinSupBuildDlg .omsb-row{display:flex;align-items:center;gap:8px;padding:3px 6px;border-radius:6px;cursor:pointer}',
			'#ocisMinSupBuildDlg .omsb-row:hover{background:rgba(91,77,184,.08)}',
			'#ocisMinSupBuildDlg .omsb-row input{flex:0 0 auto}',
			'#ocisMinSupBuildDlg .omsb-row b{font-weight:600}',
			'#ocisMinSupBuildDlg .omsb-row em{font-style:normal;color:#8b8b98;margin-left:auto;font-size:11px;white-space:nowrap}',
			'#ocisMinSupBuildDlg .omsb-row.is-no-gate{opacity:.5}',
			'#ocisMinSupBuildDlg .omsb-foot{display:flex;align-items:center;gap:10px;margin-top:9px;flex-wrap:wrap}',
			'#ocisMinSupBuildDlg .omsb-foot label{display:flex;align-items:center;gap:5px;font-size:11.5px;color:#8b8b98}',
			'#ocisMinSupBuildDlg .omsb-foot input[type=number]{width:78px;height:24px;padding:0 6px;border-radius:6px;border:1px solid rgba(120,120,140,.4);background:transparent;color:inherit}',
			'#ocisMinSupBuildDlg .omsb-btn{margin-left:auto;padding:4px 14px;border-radius:999px;border:1px solid rgba(129,140,248,.6);background:rgba(91,77,184,.2);color:inherit;cursor:pointer;font-weight:600}',
			'#ocisMinSupBuildDlg .omsb-btn:disabled{opacity:.5;cursor:wait}',
			'#ocisMinSupBuildDlg .omsb-msg{margin-top:6px;font-size:11.5px;color:#22c55e;min-height:16px}',
			'#ocisMinSupBuildDlg .omsb-msg.is-bad{color:#f87171}',
			'body.dark #ocisMinSupBuildDlg .omsb-list{border-color:rgba(255,255,255,.14)}'
		].join('\n');
		document.head.appendChild(st);
	}

	function ensureDlg() {
		if (state.dlg && document.body.contains(state.dlg)) return state.dlg;
		injectStyle();
		var d = document.createElement('div');
		d.id = 'ocisMinSupBuildDlg';
		d.innerHTML = '' +
			'<p class="omsb-note">先加载<b>实测最小网络</b>作为基础，再勾选要<b>额外增加</b>的渠道：这些渠道只取 <b>节制闸(type=4)</b> ' +
			'作为控制/边界节点，渠段按祖先闭包补齐到水源（额外节点只含节制闸 + 水源，松弛变量按权重写入网络）。' +
			'可以选择<b>没有实测数据</b>的渠道。</p>' +
			'<div class="omsb-base" id="omsbBase">实测基础网络：读取中…</div>' +
			'<div class="omsb-bar"><input type="search" id="omsbFilter" placeholder="筛选渠道…" autocomplete="off">' +
			'<button type="button" class="omsb-mini" id="omsbAll">全选</button>' +
			'<button type="button" class="omsb-mini" id="omsbGateOnly">仅选有节制闸</button>' +
			'<button type="button" class="omsb-mini" id="omsbNone">清空</button></div>' +
			'<div class="omsb-list" id="omsbList"><div style="padding:10px;opacity:.7">正在读取渠道…</div></div>' +
			'<div class="omsb-foot"><label>网络名 <input type="text" id="omsbName" placeholder="可选" style="width:150px;height:24px;padding:0 6px;border-radius:6px;border:1px solid rgba(120,120,140,.4);background:transparent;color:inherit"></label>' +
			'<label>松弛变量权重 <input type="number" id="omsbSlack" min="0" step="100" value="5000" title="0 = 关闭松弛变量"></label>' +
			'<button type="button" class="omsb-btn" id="omsbBuild">构建并应用</button></div>' +
			'<div class="omsb-msg" id="ocisMinSupBuildMsg"></div>';
		document.body.appendChild(d);
		state.dlg = d;
		d.querySelector('#omsbFilter').addEventListener('input', renderList);
		d.querySelector('#omsbAll').addEventListener('click', function () { setAll(true); });
		d.querySelector('#omsbNone').addEventListener('click', function () { setAll(false); });
		d.querySelector('#omsbGateOnly').addEventListener('click', function () { setAll(true, true); });
		d.querySelector('#omsbBuild').addEventListener('click', build);
		return d;
	}

	function selectedCanals() {
		var list = state.dlg ? Array.prototype.slice.call(state.dlg.querySelectorAll('#omsbList input[type=checkbox]')) : [];
		return list.filter(function (c) { return c.checked; }).map(function (c) { return c.getAttribute('data-canal'); });
	}

	function renderList() {
		var box = state.dlg && state.dlg.querySelector('#omsbList');
		if (!box) return;
		var kw = String((state.dlg.querySelector('#omsbFilter').value || '')).trim().toLowerCase();
		var canals = (state.canals || []).filter(function (c) { return !kw || c.name.toLowerCase().indexOf(kw) >= 0; });
		box.innerHTML = '';
		if (!canals.length) {
			box.appendChild(el('div', '', '没有匹配的渠道'));
			return;
		}
		canals.forEach(function (c) {
			var row = el('label', 'omsb-row' + (c.controlGates ? '' : ' is-no-gate'));
			var cb = el('input');
			cb.type = 'checkbox';
			cb.setAttribute('data-canal', c.name);
			cb.setAttribute('data-gate', c.controlGates ? '1' : '0');
			row.appendChild(cb);
			row.appendChild(el('b', '', c.name));
			row.appendChild(el('em', '', c.pools + ' 渠段 · ' + c.controlGates + ' 节制闸'));
			box.appendChild(row);
		});
	}

	function setAll(on, gateOnly) {
		if (!state.dlg) return;
		Array.prototype.slice.call(state.dlg.querySelectorAll('#omsbList input[type=checkbox]')).forEach(function (cb) {
			if (gateOnly && cb.getAttribute('data-gate') !== '1') { cb.checked = false; return; }
			if (state.dlg.querySelector('#omsbFilter').value && cb.parentElement && cb.parentElement.style.display === 'none') return;
			cb.checked = !!on;
		});
	}

	/** 实测基础网络：prebuild dryRun（saveNetwork=false，不单独登记），拿 minSupply。 */
	function loadBase() {
		var c = caseName();
		var host = document.getElementById('omsbBase');
		if (!c) { if (host) host.textContent = '实测基础网络：请先打开工程'; return; }
		if (state.baseLoading) return;
		var start = '', end = '';
		var sEl = document.getElementById('ocisObsqStart');
		var eEl = document.getElementById('ocisObsqEnd');
		if (sEl && sEl.value) start = sEl.value + ' 00:00:00';
		if (eEl && eEl.value) end = eEl.value + ' 23:59:59';
		// 同一案例 + 同一时间窗的直接复用（5 分钟）；避免每次打开窗口都重新拉观测库
		var baseKey = c + '|' + start + '|' + end;
		if (state.base && state.baseKey === baseKey && state.baseAt && (Date.now() - state.baseAt < 5 * 60 * 1000)) {
			if (host) {
				host.className = 'omsb-base';
				host.textContent = '实测基础网络：' + state.base.pools.length + ' 渠段 / ' + state.base.nodes.length + ' 节点（缓存，构建时会在其基础上增加所选渠道）';
			}
			return;
		}
		state.baseLoading = true;
		var t0 = Date.now();
		if (host) { host.className = 'omsb-base'; host.textContent = '实测基础网络：计算中… 0s'; }
		var timer = setInterval(function () {
			if (!host) return;
			host.textContent = '实测基础网络：计算中… ' + Math.round((Date.now() - t0) / 1000) + 's';
		}, 500);
		fetch('/api/opt-milp/prebuild-boundary', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ case: c, start: start, end: end, stepSec: 3600, dryRun: true, saveNetwork: false })
		})
			.then(function (r) { return r.json(); })
			.then(function (res) {
				if (!res || res.ok === false) throw new Error((res && res.error) || '计算失败');
				var nodes = (res.minSupply && res.minSupply.nodes) || [];
				var pools = (res.minSupply && res.minSupply.poolSources) || [];
				state.base = { nodes: nodes, pools: pools };
				state.baseKey = baseKey;
				state.baseAt = Date.now();
				var ms = res.timing && res.timing.totalMs != null ? res.timing.totalMs : (Date.now() - t0);
				if (host) {
					host.className = 'omsb-base';
					host.textContent = '实测基础网络：' + pools.length + ' 渠段 / ' + nodes.length + ' 节点（' +
						(res.obs && res.obs.matched != null ? res.obs.matched : '?') + ' 站 · ' + (ms / 1000).toFixed(1) + 's，构建时会在其基础上增加所选渠道）';
				}
			})
			.catch(function (err) {
				state.base = { nodes: [], pools: [] };
				if (host) {
					host.className = 'omsb-base is-bad';
					var secs = Math.round((Date.now() - t0) / 1000);
					host.textContent = '实测基础网络计算失败（' + secs + 's）：' + (err && err.message ? err.message : err) + '（仍可只构建额外渠道）';
				}
			})
			.then(function () {
				state.baseLoading = false;
				if (timer) clearInterval(timer);
			});
	}

	function loadCanals() {
		var c = caseName();
		if (!c) { toast('请先打开工程（URL 缺少 data=）', true); return; }
		if (state.loading) return;
		state.loading = true;
		fetch('/api/opt-milp/min-supply/canals?case=' + encodeURIComponent(c))
			.then(function (r) { return r.json(); })
			.then(function (data) {
				if (!data || data.ok === false) throw new Error((data && data.error) || '读取渠道失败');
				state.canals = data.canals || [];
				renderList();
				toast('共 ' + state.canals.length + ' 个渠道（' + state.canals.filter(function (x) { return x.controlGates > 0; }).length + ' 个含节制闸）');
			})
			.catch(function (err) { toast('读取渠道失败：' + (err && err.message ? err.message : err), true); })
			.then(function () { state.loading = false; });
	}

	function build() {
		if (state.busy) return;
		if (state.baseLoading) { toast('实测基础网络还在计算，请稍候…', true); return; }
		var c = caseName();
		if (!c) { toast('请先打开工程', true); return; }
		var canals = selectedCanals();
		if (!canals.length) { toast('请先勾选至少一个渠道', true); return; }
		var slackInput = state.dlg.querySelector('#omsbSlack');
		var slack = Number(slackInput && slackInput.value);
		if (!isFinite(slack) || slack < 0) slack = 5000;
		var name = String((state.dlg.querySelector('#omsbName').value || '')).trim();
		var btn = state.dlg.querySelector('#omsbBuild');
		state.busy = true;
		if (btn) { btn.disabled = true; btn.textContent = '构建中…'; }
		toast('正在按渠道构建最小网络…');
		var body = { case: c, canals: canals, slackWeight: slack, activate: true };
		if (name) body.name = name;
		if (state.base) {
			body.baseNodes = state.base.nodes || [];
			body.basePoolSources = state.base.pools || [];
		}
		fetch('/api/opt-milp/min-supply/build', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body)
		})
			.then(function (r) { return r.json().then(function (d) { if (!r.ok || !d || d.ok === false) throw new Error((d && d.error) || ('HTTP ' + r.status)); return d; }); })
			.then(function (data) {
				state.built = data;
				var net = data.network || {};
				try {
					if (window.OcisMinSupply && typeof window.OcisMinSupply.applyNetwork === 'function') {
						window.OcisMinSupply.applyNetwork(
							{ caseName: c, poolSources: net.poolSources || [], nodes: net.nodes || [] },
							{ summary: net.summary || data.summary, source: 'manual' }
						);
					}
				} catch (eApply) { /* 图层失败不影响已保存的网络 */ }
				toast('已构建并设为当前网络：' + (net.summary || data.summary));
				if (data.baseNodes != null) {
					toast('实测基础 ' + data.basePools + ' 渠段/' + data.baseNodes + ' 节点 + 额外 ' +
						data.extraPools + ' 渠段/' + data.extraNodes + ' 节点 → ' + (net.summary || data.summary));
				}
				try { window.dispatchEvent(new CustomEvent('ocis-node-visibility')); } catch (eEv) { /* ignore */ }
				if (window.OcisMinSupplyManager && state.dlg) { /* 管理窗口下次打开自动刷新 */ }
			})
			.catch(function (err) { toast('构建失败：' + (err && err.message ? err.message : err), true); })
			.then(function () {
				state.busy = false;
				if (btn) { btn.disabled = false; btn.textContent = '构建并应用'; }
			});
	}

	function open() {
		var d = ensureDlg();
		if (window.jQuery && window.jQuery(d).dialog) {
			if (!window.jQuery(d).dialog('instance')) {
				window.jQuery(d).dialog({
					title: '构建最小网络（按渠道 · 仅节制闸 + 松弛变量）',
					width: Math.min(760, window.innerWidth - 60),
					height: 'auto',
					maxHeight: Math.max(320, window.innerHeight - 120),
					modal: false,
					resizable: true,
					closeText: '关闭',
					classes: { 'ui-dialog': 'ocis-min-sup-build-dialog' }
				});
			}
			window.jQuery(d).dialog('open');
		} else {
			d.style.cssText = 'position:fixed;left:50%;top:80px;transform:translateX(-50%);z-index:13100;background:#1c1d26;color:#e8e8ef;border:1px solid rgba(255,255,255,.16);border-radius:12px;padding:12px;width:min(740px,92vw);max-height:82vh;overflow:auto';
		}
		loadCanals();
		loadBase();
	}

	document.addEventListener('click', function (ev) {
		var t = ev.target;
		if (!t || !t.closest) return;
		if (t.closest('#ocisObsqBuildNetBtn')) {
			ev.preventDefault();
			open();
		}
	});

	window.OcisMinSupplyBuild = { open: open, reload: loadCanals };
})();
