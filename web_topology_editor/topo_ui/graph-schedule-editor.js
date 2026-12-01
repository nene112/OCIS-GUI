/**
 * 调度日志：与图层按钮同级。展开后是工作台，点击闸门节点加一行。
 * 第一列是闸门名称，后面的列名和单元格保存在 schedule_editor 数据库。
 */
(function ocisScheduleEditor() {
	'use strict';

	var state = {
		open: false,
		sheet: null,
		caseName: '',
		down: null,
		saving: Object.create(null)
	};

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

	function api(path, options) {
		var name = state.caseName || caseName();
		var sep = path.indexOf('?') >= 0 ? '&' : '?';
		return fetch(path + sep + 'case=' + encodeURIComponent(name), options || {}).then(function (res) {
			return res.json().then(function (body) {
				if (!res.ok || body.ok === false) throw new Error(body.error || ('HTTP ' + res.status));
				return body;
			});
		});
	}

	function setHint(text) {
		var el = document.getElementById('ocisSchedHint');
		if (el) el.textContent = text || '';
	}

	function render() {
		var wrap = document.getElementById('ocisSchedTable');
		if (!wrap) return;
		var sheet = state.sheet || { columns: [], modules: [] };
		var cols = sheet.columns || [];
		var rows = sheet.modules || [];
		var head = '<th>闸门</th>' + cols.map(function (col) {
			return '<th data-id="' + col.id + '">' + grip('col', col.id) +
				'<input class="ocis-sched-col" data-col="' + col.id + '" value="' + esc(col.name) + '" aria-label="列名">' +
				'<button type="button" class="ocis-sched-x" data-del-col="' + col.id + '" title="删除列">×</button></th>';
		}).join('') + '<th class="ocis-sched-end"></th>';
		var body = rows.map(function (row) {
			var cells = cols.map(function (col) {
				var val = row.cells && row.cells[col.id] != null ? row.cells[col.id] : '';
				return '<td><input class="ocis-sched-cell" data-row="' + row.id + '" data-col="' + col.id + '" value="' + esc(val) + '"></td>';
			}).join('');
			return '<tr data-id="' + row.id + '" data-gate="' + esc(row.gateName) + '"><th>' +
				grip('row', row.id) + '<span>' + esc(row.gateName) + '</span></th>' + cells +
				'<td><button type="button" class="ocis-sched-x" data-del-row="' + row.id + '" title="移出">×</button></td></tr>';
		}).join('');
		wrap.innerHTML = '<table class="ocis-sched-table"><thead><tr>' + head + '</tr></thead><tbody>' +
			(body || '<tr><td class="ocis-sched-empty" colspan="' + (cols.length + 2) + '">还没有闸门。打开后点击图上的闸门。</td></tr>') +
			'</tbody></table>';
	}

	function grip(kind, id) {
		return '<button type="button" class="ocis-sched-grip" data-drag="' + kind + '" data-id="' + id + '" title="拖动调整顺序" aria-label="拖动调整顺序">⠿</button>';
	}

	function esc(s) {
		return String(s == null ? '' : s)
			.replace(/&/g, '&amp;')
			.replace(/</g, '&lt;')
			.replace(/"/g, '&quot;');
	}

	function applySheet(body, flashName) {
		state.sheet = body;
		render();
		if (!flashName) return;
		var rows = document.querySelectorAll('#ocisSchedTable tr[data-gate]');
		var row = null;
		for (var i = 0; i < rows.length; i++) {
			if (rows[i].getAttribute('data-gate') === flashName) {
				row = rows[i];
				break;
			}
		}
		if (!row) return;
		row.classList.add('is-flash');
		row.scrollIntoView({ block: 'nearest' });
	}

	function load() {
		state.caseName = caseName();
		if (!state.caseName) return Promise.resolve();
		return api('/api/schedule-editor').then(function (body) {
			applySheet(body);
		}).catch(function (err) {
			setHint(err && err.message ? err.message : '调度日志读取失败');
		});
	}

	function ensureButton() {
		var btn = document.getElementById('ocisSchedLog');
		if (btn && btn.tagName !== 'BUTTON') {
			btn.parentNode.removeChild(btn);
			btn = null;
		}
		if (!btn) {
			btn = document.createElement('button');
			btn.type = 'button';
			btn.id = 'ocisSchedLog';
			btn.className = 'ocis-min-supply-chip ocis-layer-btn';
			btn.textContent = '调度日志';
			btn.title = '打开调度日志';
			sideHost().appendChild(btn);
		}
		if (btn.__ocisToggle) return;
		btn.__ocisToggle = true;
		btn.addEventListener('click', function () {
			ensureDlg();
			if (window.OcisSidePop) {
				window.OcisSidePop.toggle('#ocisSchedDlg', 'ocisSchedLog', function () {
					jQuery('#ocisSchedDlg').dialog('open');
				});
				return;
			}
			jQuery('#ocisSchedDlg').dialog('open');
		});
	}

	function ensureDlg() {
		if (document.getElementById('ocisSchedDlg')) return;
		var dlg = document.createElement('div');
		dlg.id = 'ocisSchedDlg';
		dlg.className = 'ocis-sched-dlg';
		dlg.innerHTML = '' +
			'<p class="ocis-sched-hint" id="ocisSchedHint">点击闸门节点，添加一行</p>' +
			'<div class="ocis-sched-scroll" id="ocisSchedTable"></div>' +
			'<button type="button" class="ocis-sched-add" id="ocisSchedAddCol">加一列</button>';
		document.body.appendChild(dlg);
		dlg.querySelector('#ocisSchedAddCol').addEventListener('click', function () {
			api('/api/schedule-editor/columns', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ case: state.caseName })
			}).then(applySheet).catch(function (err) {
				setHint(err && err.message ? err.message : '加列失败');
			});
		});
		dlg.addEventListener('change', onEdit);
		dlg.addEventListener('click', onDockClick);
		dlg.addEventListener('pointerdown', onGripDown);
		if (typeof jQuery === 'undefined') return;
		jQuery(dlg).dialog({
			title: '调度日志',
			width: Math.min(720, Math.max(360, window.innerWidth - 40)),
			modal: false,
			autoOpen: false,
			position: { my: 'left top', at: 'left+16 top+64', of: window, collision: 'fit' },
			open: function () {
				state.open = true;
				setHint('点击闸门节点，添加一行');
				load();
			},
			close: function () { state.open = false; },
			buttons: {
				'关闭': function () { jQuery(this).dialog('close'); }
			}
		});
	}

	function onGripDown(ev) {
		var gripEl = ev.target && ev.target.closest && ev.target.closest('.ocis-sched-grip');
		if (!gripEl || ev.button !== 0 || state.drag) return;
		var kind = gripEl.getAttribute('data-drag');
		var source = gripEl.closest(kind === 'row' ? 'tr[data-id]' : 'th[data-id]');
		if (!source) return;
		ev.preventDefault();
		state.drag = {
			kind: kind,
			id: Number(gripEl.getAttribute('data-id')),
			source: source,
			pointerId: ev.pointerId
		};
		source.classList.add('is-dragging');
		document.body.classList.add('ocis-sched-dragging');
		document.addEventListener('pointermove', onGripMove);
		document.addEventListener('pointerup', onGripUp);
		document.addEventListener('pointercancel', onGripUp);
	}

	function onGripMove(ev) {
		var drag = state.drag;
		if (!drag || ev.pointerId !== drag.pointerId) return;
		var hit = document.elementFromPoint(ev.clientX, ev.clientY);
		var target = hit && hit.closest && hit.closest(drag.kind === 'row' ? 'tbody tr[data-id]' : 'thead th[data-id]');
		if (!target || target === drag.source) return;
		var box = target.getBoundingClientRect();
		var before = drag.kind === 'row'
			? ev.clientY < box.top + box.height / 2
			: ev.clientX < box.left + box.width / 2;
		if (drag.kind === 'row') placeRow(drag.source, target, before);
		else placeColumn(drag.source, target, before);
	}

	function placeRow(source, target, before) {
		if (before) {
			if (source.nextElementSibling === target) return;
			target.parentNode.insertBefore(source, target);
		} else if (target.nextElementSibling !== source) {
			target.parentNode.insertBefore(source, target.nextElementSibling);
		}
	}

	function columnIndex(cell) {
		return Array.prototype.indexOf.call(cell.parentNode.children, cell);
	}

	function placeColumn(source, target, before) {
		var from = columnIndex(source);
		var to = columnIndex(target);
		var dest = before ? (from < to ? to - 1 : to) : (from < to ? to : to + 1);
		if (dest === from) return;
		document.querySelectorAll('#ocisSchedTable tr').forEach(function (tr) {
			var cell = tr.children[from];
			if (!cell) return;
			if (from < dest) tr.insertBefore(cell, tr.children[dest] ? tr.children[dest].nextElementSibling : null);
			else tr.insertBefore(cell, tr.children[dest]);
		});
	}

	function onGripUp(ev) {
		var drag = state.drag;
		if (!drag || (ev && ev.pointerId != null && ev.pointerId !== drag.pointerId)) return;
		document.removeEventListener('pointermove', onGripMove);
		document.removeEventListener('pointerup', onGripUp);
		document.removeEventListener('pointercancel', onGripUp);
		document.body.classList.remove('ocis-sched-dragging');
		if (drag.source) drag.source.classList.remove('is-dragging');
		state.drag = null;
		var selector = drag.kind === 'row' ? 'tbody tr[data-id]' : 'thead th[data-id]';
		var ids = [];
		document.querySelectorAll('#ocisSchedTable ' + selector).forEach(function (el) {
			ids.push(Number(el.getAttribute('data-id')));
		});
		var current = (drag.kind === 'row' ? (state.sheet && state.sheet.modules) : (state.sheet && state.sheet.columns)) || [];
		var same = current.length === ids.length && current.every(function (item, i) { return item.id === ids[i]; });
		if (same) return;
		api('/api/schedule-editor/order', {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ case: state.caseName, kind: drag.kind === 'row' ? 'modules' : 'columns', ids: ids })
		}).then(function (body) {
			state.sheet = body;
			setHint(drag.kind === 'row' ? '行顺序已保存' : '列顺序已保存');
		}).catch(function (err) {
			setHint(err && err.message ? err.message : '顺序保存失败');
			load();
		});
	}

	function onDockClick(ev) {
		var delRow = ev.target && ev.target.closest && ev.target.closest('[data-del-row]');
		var delCol = ev.target && ev.target.closest && ev.target.closest('[data-del-col]');
		if (!delRow && !delCol) return;
		ev.preventDefault();
		var path = delRow
			? '/api/schedule-editor/modules/' + delRow.getAttribute('data-del-row')
			: '/api/schedule-editor/columns/' + delCol.getAttribute('data-del-col');
		api(path, { method: 'DELETE' }).then(applySheet).catch(function (err) {
			setHint(err && err.message ? err.message : '删除失败');
		});
	}

	function onEdit(ev) {
		var input = ev.target;
		if (!input || !input.getAttribute) return;
		if (input.classList.contains('ocis-sched-col')) {
			api('/api/schedule-editor/columns/' + input.getAttribute('data-col'), {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ case: state.caseName, name: input.value })
			}).then(applySheet).catch(function (err) {
				setHint(err && err.message ? err.message : '列名保存失败');
			});
			return;
		}
		if (!input.classList.contains('ocis-sched-cell')) return;
		var key = input.getAttribute('data-row') + ':' + input.getAttribute('data-col');
		state.saving[key] = input.value;
		api('/api/schedule-editor/cells', {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				case: state.caseName,
				moduleId: Number(input.getAttribute('data-row')),
				columnId: Number(input.getAttribute('data-col')),
				value: input.value
			})
		}).then(function (body) {
			if (state.saving[key] !== input.value) return;
			delete state.saving[key];
			state.sheet = body;
		}).catch(function (err) {
			setHint(err && err.message ? err.message : '单元格保存失败');
		});
	}

	function pickGate(ev) {
		var g = window.g;
		var graph = g && typeof g.getGraph === 'function' ? g.getGraph() : null;
		if (!g || !graph || !g.controls || typeof g.controls.hitTest !== 'function') return null;
		var canvas = document.getElementById('graph-canvas');
		if (!canvas) return null;
		var rect = canvas.getBoundingClientRect();
		var d = window.devicePixelRatio || 1;
		var id = g.controls.hitTest((ev.clientX - rect.left) * d, (ev.clientY - rect.top) * d);
		if (id == null) return null;
		if (window.OcisMinSupply && typeof window.OcisMinSupply.nodeVisible === 'function' &&
			!window.OcisMinSupply.nodeVisible(id)) return null;
		var node = graph.getNode(id);
		if (!node) return null;
		var props = node.properties || {};
		var name = String(props.name || props.__ocisSupplyName || props.title || '').replace(/\u200b/g, '').trim();
		if (!name) return null;
		var kind = String(props.kind || '').trim();
		if (kind === '渠段' || /^渠段/.test(name)) return null;
		return name;
	}

	function addGate(name) {
		var exists = (state.sheet && state.sheet.modules || []).some(function (row) {
			return row.gateName === name;
		});
		api('/api/schedule-editor/modules', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ case: state.caseName, gateName: name })
		}).then(function (body) {
			applySheet(body, name);
			setHint(exists || body.created === false ? (name + ' 已在工作台') : ('已添加 ' + name));
		}).catch(function (err) {
			setHint(err && err.message ? err.message : '添加失败');
		});
	}

	function bindCanvas() {
		var canvas = document.getElementById('graph-canvas');
		if (!canvas || canvas.__ocisSchedLog) return false;
		canvas.__ocisSchedLog = true;
		canvas.addEventListener('pointerdown', function (ev) {
			if (!state.open || ev.button !== 0) return;
			state.down = { x: ev.clientX, y: ev.clientY };
		});
		canvas.addEventListener('pointerup', function (ev) {
			if (!state.open || !state.down || ev.button !== 0) return;
			var dx = ev.clientX - state.down.x;
			var dy = ev.clientY - state.down.y;
			state.down = null;
			if (dx * dx + dy * dy > 36) return;
			var name = pickGate(ev);
			if (!name) return;
			addGate(name);
		});
		return true;
	}

	function boot() {
		ensureButton();
		state.caseName = caseName();
		if (!bindCanvas()) {
			var tries = 0;
			var timer = setInterval(function () {
				if (bindCanvas() || ++tries > 80) clearInterval(timer);
			}, 250);
		}
	}

	if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
	else boot();
})();
