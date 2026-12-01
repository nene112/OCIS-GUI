/**
 * 左上角常驻：当前有效节点、边数量。
 * 右侧「约束核对」：实测大于 maxFlow 的对象。可框选后按实测改 maxFlow，或按 maxFlow 改实测。确认后才写入。
 */
(function ocisNetworkStatus() {
	'use strict';

	var pending = Object.create(null);

	function caseName() {
		try {
			return String(new URLSearchParams(window.location.search).get('data') || '').trim();
		} catch (e) {
			return '';
		}
	}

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

	function countHost() {
		return document.querySelector('.canvas-container') ||
			(document.getElementById('graph-canvas') && document.getElementById('graph-canvas').parentElement) ||
			document.body;
	}

	function hudTop() {
		var flags = window.__ocisSpatial && typeof window.__ocisSpatial.flags === 'function'
			? window.__ocisSpatial.flags()
			: { shp: true, attract: true };
		var shp = !!(flags && flags.shp);
		var attract = !!(flags && flags.attract);
		if (attract) return (shp ? 40 : 8) + 32;
		if (shp) return 40;
		return 8;
	}

	function ensureCount() {
		var host = countHost();
		var box = document.getElementById('ocisNetCount');
		if (!box) {
			box = document.createElement('div');
			box.id = 'ocisNetCount';
			box.className = 'ocis-net-count';
			box.innerHTML = '<span class="ocis-net-count-mode">全图</span>' +
				'<span>有效节点 <b>—</b></span>' +
				'<span>有效边 <b>—</b></span>';
		}
		if (box.parentElement !== host) host.appendChild(box);
		if (host === document.body) box.style.position = 'fixed';
		else box.style.position = '';
		box.style.top = hudTop() + 'px';
	}

	function paintCount() {
		ensureCount();
		var box = document.getElementById('ocisNetCount');
		var api = window.OcisMinSupply;
		var census = api && typeof api.census === 'function' ? api.census() : null;
		var mode = box.querySelector('.ocis-net-count-mode');
		var nums = box.querySelectorAll('b');
		if (!census) {
			mode.textContent = '全图';
			nums[0].textContent = '—';
			nums[1].textContent = '—';
			return;
		}
		mode.textContent = census.supply ? '最小供水网络' : '全图';
		nums[0].textContent = String(census.nodes);
		nums[1].textContent = census.edges == null ? '—' : String(census.edges);
	}

	function keyOf(item) {
		return item.name + '\n' + item.timeLabel;
	}

	function ensureButton() {
		if (document.getElementById('ocisConstraintBtn')) return;
		var btn = document.createElement('button');
		btn.type = 'button';
		btn.id = 'ocisConstraintBtn';
		btn.className = 'ocis-min-supply-chip ocis-layer-btn';
		btn.textContent = '约束核对';
		btn.title = '列出实测大于 maxFlow 的对象';
		sideHost().appendChild(btn);
		btn.addEventListener('click', function () {
			ensureDlg();
			if (window.OcisSidePop) {
				window.OcisSidePop.toggle('#ocisConstraintDlg', 'ocisConstraintBtn', openDlg);
				return;
			}
			openDlg();
		});
	}

	function ensureDlg() {
		if (document.getElementById('ocisConstraintDlg')) return;
		var dlg = document.createElement('div');
		dlg.id = 'ocisConstraintDlg';
		dlg.className = 'ocis-constraint-dlg';
		dlg.innerHTML = '' +
			'<div class="ocis-constraint-head">' +
			'<span id="ocisConstraintStatus"></span>' +
			'</div>' +
			'<div class="ocis-constraint-scroll"><table class="ocis-constraint-table">' +
			'<thead><tr><th>对象</th><th>时刻</th><th>实测</th><th>maxFlow</th><th>测站</th></tr></thead>' +
			'<tbody id="ocisConstraintBody"></tbody></table></div>' +
			'<div class="ocis-constraint-foot">' +
			'<span>在表上拖框选择。批量只改选中行，点确认才写入。</span>' +
			'<button type="button" id="ocisConstraintUseObs" disabled>以实测为准改 maxFlow</button>' +
			'<button type="button" id="ocisConstraintUseFlow" disabled>以 maxFlow 为准改实测</button>' +
			'<button type="button" id="ocisConstraintOk" disabled>确认</button>' +
			'</div>';
		document.body.appendChild(dlg);
		dlg.querySelector('#ocisConstraintOk').addEventListener('click', confirmEdits);
		dlg.querySelector('#ocisConstraintUseObs').addEventListener('click', function () { applyBatch('maxFlow'); });
		dlg.querySelector('#ocisConstraintUseFlow').addEventListener('click', function () { applyBatch('observed'); });
		bindBoxSelect();
		if (typeof jQuery === 'undefined') return;
		jQuery(dlg).dialog({
			title: '约束核对',
			width: Math.min(680, Math.max(360, window.innerWidth - 40)),
			modal: false,
			autoOpen: false,
			position: { my: 'right top', at: 'right-16 top+64', of: window, collision: 'fit' },
			close: function () {
				pending = Object.create(null);
				clearSelection();
				syncBatch();
			},
			buttons: {
				'关闭': function () { jQuery(this).dialog('close'); }
			}
		});
	}

	function bindBoxSelect() {
		var scroll = document.querySelector('#ocisConstraintDlg .ocis-constraint-scroll');
		if (!scroll || scroll.getAttribute('data-box') === '1') return;
		scroll.setAttribute('data-box', '1');
		var band = document.createElement('div');
		band.className = 'ocis-constraint-band';
		band.hidden = true;
		document.body.appendChild(band);
		var drag = null;
		function onMove(ev) {
			if (!drag) return;
			var w = Math.abs(ev.clientX - drag.x0);
			var h = Math.abs(ev.clientY - drag.y0);
			if (w > 4 || h > 4) drag.moved = true;
			band.hidden = !drag.moved;
			band.style.left = Math.min(drag.x0, ev.clientX) + 'px';
			band.style.top = Math.min(drag.y0, ev.clientY) + 'px';
			band.style.width = w + 'px';
			band.style.height = h + 'px';
		}
		function onUp(ev) {
			window.removeEventListener('mousemove', onMove);
			window.removeEventListener('mouseup', onUp);
			band.hidden = true;
			if (!drag) return;
			if (!drag.moved) {
				var tr = ev.target.closest && ev.target.closest('#ocisConstraintBody tr');
				if (tr) tr.classList.toggle('is-selected');
				else clearSelection();
			} else {
				selectByRect(drag.x0, drag.y0, ev.clientX, ev.clientY);
			}
			drag = null;
			syncBatch();
		}
		scroll.addEventListener('mousedown', function (ev) {
			if (ev.button !== 0) return;
			if (ev.target.closest && ev.target.closest('input,button,a')) return;
			ev.preventDefault();
			drag = { x0: ev.clientX, y0: ev.clientY, moved: false };
			window.addEventListener('mousemove', onMove);
			window.addEventListener('mouseup', onUp);
		});
	}

	function clearSelection() {
		document.querySelectorAll('#ocisConstraintBody tr.is-selected').forEach(function (tr) {
			tr.classList.remove('is-selected');
		});
	}

	function selectByRect(x0, y0, x1, y1) {
		var minX = Math.min(x0, x1);
		var maxX = Math.max(x0, x1);
		var minY = Math.min(y0, y1);
		var maxY = Math.max(y0, y1);
		clearSelection();
		document.querySelectorAll('#ocisConstraintBody tr').forEach(function (tr) {
			var r = tr.getBoundingClientRect();
			var hit = r.height > 0 && r.bottom >= minY && r.top <= maxY && r.right >= minX && r.left <= maxX;
			if (hit) tr.classList.add('is-selected');
		});
	}

	function syncBatch() {
		var n = document.querySelectorAll('#ocisConstraintBody tr.is-selected').length;
		['ocisConstraintUseObs', 'ocisConstraintUseFlow'].forEach(function (id) {
			var btn = document.getElementById(id);
			if (btn) btn.disabled = n === 0;
		});
	}

	function selectedRows() {
		return Array.prototype.slice.call(document.querySelectorAll('#ocisConstraintBody tr.is-selected'));
	}

	function applyBatch(mode) {
		var rows = selectedRows();
		if (!rows.length) return;
		if (mode === 'maxFlow') {
			var cap = Object.create(null);
			rows.forEach(function (tr) {
				var name = tr.getAttribute('data-name') || '';
				var obs = Number(tr.querySelector('[data-field="observed"]').value);
				if (!name || !isFinite(obs)) return;
				if (cap[name] == null || obs > cap[name]) cap[name] = obs;
			});
			rows.forEach(function (tr) {
				var name = tr.getAttribute('data-name') || '';
				var flow = tr.querySelector('[data-field="maxFlow"]');
				if (!flow || cap[name] == null) return;
				flow.value = String(Math.round(cap[name] * 1e6) / 1e6);
				flow.dispatchEvent(new Event('input'));
			});
			return;
		}
		rows.forEach(function (tr) {
			var flow = Number(tr.querySelector('[data-field="maxFlow"]').value);
			var obs = tr.querySelector('[data-field="observed"]');
			if (!obs || !isFinite(flow)) return;
			obs.value = String(Math.round(flow * 1e6) / 1e6);
			obs.dispatchEvent(new Event('input'));
		});
	}

	function setStatus(text, bad) {
		var el = document.getElementById('ocisConstraintStatus');
		if (!el) return;
		el.textContent = text || '';
		el.classList.toggle('is-bad', !!bad);
	}

	function syncOk() {
		var btn = document.getElementById('ocisConstraintOk');
		if (!btn) return;
		btn.disabled = !Object.keys(pending).length || btn.getAttribute('data-busy') === '1';
	}

	function openDlg() {
		ensureDlg();
		if (typeof jQuery === 'undefined') return;
		jQuery('#ocisConstraintDlg').dialog('open');
		pending = Object.create(null);
		syncOk();
		loadGaps();
	}

	function loadGaps() {
		var name = caseName();
		setStatus(name ? '读取中…' : '请先打开工程', !name);
		var body = document.getElementById('ocisConstraintBody');
		if (!name) {
			if (body) body.innerHTML = '';
			return;
		}
		return fetch('/api/opt-milp/constraint-check?case=' + encodeURIComponent(name))
			.then(function (res) { return res.json().then(function (data) { return { res: res, data: data }; }); })
			.then(function (pack) {
				if (!pack.res.ok || pack.data.ok === false) {
					throw new Error(pack.data.error || ('HTTP ' + pack.res.status));
				}
				renderRows(pack.data);
				return pack.data;
			})
			.catch(function (err) {
				if (body) body.innerHTML = '';
				setStatus(err && err.message ? err.message : '读取失败', true);
				throw err;
			});
	}

	function renderRows(data) {
		var body = document.getElementById('ocisConstraintBody');
		var items = (data && data.items) || [];
		setStatus(items.length ? (items.length + ' 处超过 maxFlow') : '没有实测超过 maxFlow 的对象', false);
		if (!body) return;
		body.innerHTML = '';
		items.forEach(function (item) {
			var tr = document.createElement('tr');
			tr.setAttribute('data-name', item.name);
			tr.innerHTML = '<td></td><td></td><td><input type="number" step="any" data-field="observed"></td>' +
				'<td><input type="number" step="any" data-field="maxFlow"></td><td></td>';
			tr.children[0].textContent = item.name;
			tr.children[1].textContent = item.ts || item.timeLabel;
			tr.children[4].textContent = item.stationName || '未对应';
			var obs = tr.querySelector('[data-field="observed"]');
			var flow = tr.querySelector('[data-field="maxFlow"]');
			obs.value = String(item.observed);
			flow.value = String(item.maxFlow);
			function stage(field, input, origin) {
				input.addEventListener('input', function () {
					var key = keyOf(item);
					var rec = pending[key] || {
						name: item.name,
						timeLabel: item.timeLabel,
						ts: item.ts,
						span: item.span,
						stationId: item.stationId
					};
					var next = Number(input.value);
					if (input.value === '' || !isFinite(next) || Math.abs(next - origin) < 1e-8) {
						delete rec[field];
					} else {
						rec[field] = next;
					}
					if (rec.observed == null && rec.maxFlow == null) delete pending[key];
					else pending[key] = rec;
					input.classList.toggle('is-dirty', rec[field] != null);
					syncOk();
				});
			}
			stage('observed', obs, Number(item.observed));
			stage('maxFlow', flow, Number(item.maxFlow));
			body.appendChild(tr);
		});
		clearSelection();
		syncBatch();
		syncOk();
	}

	function confirmEdits() {
		var edits = Object.keys(pending).map(function (k) { return pending[k]; });
		if (!edits.length) return;
		var cap = Object.create(null);
		edits.forEach(function (rec) {
			if (rec.maxFlow == null || !isFinite(rec.maxFlow)) return;
			if (cap[rec.name] == null || rec.maxFlow > cap[rec.name]) cap[rec.name] = rec.maxFlow;
		});
		edits.forEach(function (rec) {
			if (cap[rec.name] != null && rec.maxFlow != null) rec.maxFlow = cap[rec.name];
		});
		var btn = document.getElementById('ocisConstraintOk');
		if (btn) {
			btn.disabled = true;
			btn.setAttribute('data-busy', '1');
		}
		setStatus('写入中…', false);
		fetch('/api/opt-milp/constraint-check', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ case: caseName(), edits: edits })
		}).then(function (res) {
			return res.json().then(function (data) { return { res: res, data: data }; });
		}).then(function (pack) {
			if (!pack.res.ok || pack.data.ok === false) {
				throw new Error(pack.data.error || ('HTTP ' + pack.res.status));
			}
			var obsFail = [];
			(pack.data.results || []).forEach(function (row) {
				if (row.obsError) obsFail.push(row.name + '：' + row.obsError);
				else if (row.obsRows === 0) obsFail.push(row.name + '：观测库没有可改的格子');
			});
			pending = Object.create(null);
			return loadGaps().then(function () {
				if (obsFail.length) setStatus('文件已写入。' + obsFail.slice(0, 3).join('；'), true);
				else setStatus('已确认并写入', false);
			});
		}).catch(function (err) {
			setStatus(err && err.message ? err.message : '写入失败', true);
		}).then(function () {
			if (btn) btn.removeAttribute('data-busy');
			syncOk();
		});
	}

	function boot() {
		ensureCount();
		ensureButton();
		paintCount();
		setInterval(paintCount, 400);
		window.addEventListener('ocis-node-visibility', paintCount);
	}

	if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
	else boot();
})();
