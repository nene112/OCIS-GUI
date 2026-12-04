/**
 * 拓扑图编辑：右键节点/边 → 修改类型、删除节点、删除边。
 * 修改会写回当前案例 edges.csv（服务端 /api/graph-edit，自动备份），并立即更新画面。
 */
(function () {
	'use strict';

	var TYPE_LABELS = { 0: '水源', 1: '入流', 2: '出流', 3: '泄水', 4: '节制', 5: '地表径流', 6: '损失', 7: '生活用水' };
	var state = { menu: null, node: null, edge: null, edgeId: null, ready: false };

	function caseName() {
		try { return new URLSearchParams(location.search).get('data') || ''; } catch (e) { return ''; }
	}
	function gObj() { return window.g || null; }
	function graphOf(g) { return g && typeof g.getGraph === 'function' ? g.getGraph() : null; }
	function dpr(g) {
		if (g && g.renderer && g.renderer.pixelRatio > 0) return Number(g.renderer.pixelRatio);
		return window.devicePixelRatio || 1;
	}
	function toast(text, bad) {
		var el = document.getElementById('ocisTopoEditToast');
		if (!el) {
			el = document.createElement('div');
			el.id = 'ocisTopoEditToast';
			document.body.appendChild(el);
		}
		el.textContent = text;
		el.classList.toggle('is-bad', !!bad);
		el.classList.add('is-on');
		clearTimeout(el.__timer);
		el.__timer = setTimeout(function () { el.classList.remove('is-on'); }, bad ? 6000 : 3200);
	}
	function postEdit(payload) {
		var body = Object.assign({ case: caseName() }, payload);
		return fetch('/api/graph-edit', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body)
		}).then(function (res) {
			return res.json().then(function (data) {
				if (!res.ok || !data || data.ok === false) {
					throw new Error((data && (data.error || data.detail)) || ('保存失败 HTTP ' + res.status));
				}
				return data;
			});
		});
	}

	/* ---------- 颜色/标签（内存内更新，不用重载整图） ---------- */
	function recolorNode(g, graph, id, tag) {
		var c = graph.tagColors && graph.tagColors.getColor ? graph.tagColors.getColor(tag) : null;
		var bg = c && c.bg ? c.bg : null;
		if (bg && graph.colors) {
			for (var k = 0; k < 4; ++k) graph.colors[id * 4 + k] = bg[k] == null ? 0 : bg[k];
		}
		graph.nodeTags[id] = tag;
		if (graph.nodeProperties[id]) graph.nodeProperties[id].type = String(tag).replace(/^type-/, '');
		if (graph.nodeProperties && graph.nodeProperties[id]) graph.nodeProperties[id].tag = tag;
		graph.dirtyNodes = true;
	}
	function recolorEdge(g, graph, eid, tag) {
		var c = graph.tagColors && graph.tagColors.getColor ? graph.tagColors.getColor(tag) : null;
		var bg = c && c.bg ? c.bg : null;
		if (bg && graph.edgeColors) {
			for (var k = 0; k < 3; ++k) graph.edgeColors[eid * 3 + k] = bg[k] == null ? 0 : bg[k];
		}
		graph.edgeTags[eid] = tag;
		graph.dirtyEdges = true;
	}
	function refreshStats() {
		try { if (typeof window.refreshGraphStats === 'function') window.refreshGraphStats(); } catch (e) { /* ignore */ }
	}

	/* ---------- 命中检测 ---------- */
	function hitNode(g, clientX, clientY) {
		var canvas = document.getElementById('graph-canvas');
		if (!canvas || !g.controls || typeof g.controls.hitTest !== 'function') return null;
		var rect = canvas.getBoundingClientRect();
		if (clientX < rect.left || clientY < rect.top || clientX > rect.right || clientY > rect.bottom) return null;
		var id = g.controls.hitTest((clientX - rect.left) * dpr(g), (clientY - rect.top) * dpr(g));
		return id == null ? null : { id: id };
	}
	function screenOf(g, wx, wy, canvasRect) {
		var p = g.camera.worldToScreen(wx, wy);
		var d = dpr(g);
		return { x: p[0] / d + canvasRect.left, y: p[1] / d + canvasRect.top };
	}
	function distToSeg(px, py, ax, ay, bx, by) {
		var dx = bx - ax, dy = by - ay;
		var len2 = dx * dx + dy * dy;
		if (!len2) return Math.hypot(px - ax, py - ay);
		var t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
		return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
	}
	function hitEdge(g, clientX, clientY) {
		var graph = graphOf(g);
		var canvas = document.getElementById('graph-canvas');
		if (!graph || !canvas || !g.camera || typeof g.camera.worldToScreen !== 'function') return null;
		var rect = canvas.getBoundingClientRect();
		var rawIds = typeof graph.activeEdgeIds === 'function' ? graph.activeEdgeIds() : [];
		var ids = Array.isArray(rawIds) ? rawIds : Array.from(rawIds || []);
		var best = null;
		var bestD = 9;
		for (var i = 0; i < ids.length; ++i) {
			var eid = ids[i];
			if (graph.edgeTags[eid] == null) continue;
			var a = graph.edgeIndices[eid * 2];
			var b = graph.edgeIndices[eid * 2 + 1];
			if (a == null || b == null) continue;
			var ax = graph.positions[a * 2], ay = graph.positions[a * 2 + 1];
			var bx = graph.positions[b * 2], by = graph.positions[b * 2 + 1];
			var pa = screenOf(g, ax, ay, rect);
			var pb = screenOf(g, bx, by, rect);
			var d = distToSeg(clientX, clientY, pa.x, pa.y, pb.x, pb.y);
			if (d < bestD) {
				bestD = d;
				best = { eid: eid, props: graph.edgeProperties[eid] || {}, tag: graph.edgeTags[eid] };
			}
		}
		return best;
	}

	/* ---------- 菜单 ---------- */
	function closeMenu() {
		if (state.menu) { state.menu.remove(); state.menu = null; }
		state.node = null;
		state.edge = null;
		state.edgeId = null;
	}
	function menuButton(text, cls, onClick) {
		var b = document.createElement('button');
		b.type = 'button';
		b.className = 'ote-item ' + (cls || '');
		b.textContent = text;
		b.addEventListener('click', function (ev) { ev.stopPropagation(); onClick(); });
		return b;
	}
	function openMenu(x, y, content, title) {
		closeMenu();
		var m = document.createElement('div');
		m.id = 'ocisTopoEditMenu';
		m.setAttribute('role', 'menu');
		m.innerHTML = '<div class="ote-title"></div>';
		m.querySelector('.ote-title').textContent = title;
		m.appendChild(content);
		document.body.appendChild(m);
		state.menu = m;
		var rect = m.getBoundingClientRect();
		var left = Math.min(x, window.innerWidth - rect.width - 10);
		var top = Math.min(y, window.innerHeight - rect.height - 10);
		m.style.left = Math.max(10, left) + 'px';
		m.style.top = Math.max(10, top) + 'px';
	}

	function openNodeMenu(g, nodeId, clientX, clientY) {
		var graph = graphOf(g);
		var node = graph.getNode(nodeId);
		if (!node) return;
		var props = node.properties || {};
		var name = String(props.name || '').trim();
		var kind = String(props.kind || '').trim();
		var isCanal = kind === '渠段' || /^渠段-/.test(name);
		var displayName = name || String(props.title || props.canal || ('节点#' + nodeId));
		if (!name) {
			toast('该节点没有名称，无法写回 edges.csv（可尝试点击相邻闸门节点）', true);
		}
		var body = document.createElement('div');
		body.className = 'ote-body';
		if (!isCanal) {
			var lab = document.createElement('div');
			lab.className = 'ote-label';
			lab.textContent = '修改类型';
			body.appendChild(lab);
			var grid = document.createElement('div');
			grid.className = 'ote-types';
			var cur = String(props.type != null ? props.type : String(node.tag || '').replace(/^type-/, '')).trim();
			[0, 1, 2, 3, 4, 5, 6, 7].forEach(function (t) {
				var b = document.createElement('button');
				b.type = 'button';
				b.className = 'ote-type' + (String(t) === cur ? ' is-cur' : '');
				b.textContent = t + ' ' + TYPE_LABELS[t];
				b.title = 'type=' + t + (String(t) === cur ? '（当前）' : '');
				b.addEventListener('click', function (ev) {
					ev.stopPropagation();
					var oldTag = node.tag;
					var oldType = props.type;
					postEdit({ op: 'setNodeType', name: name, type: String(t) }).then(function (data) {
						recolorNode(g, graph, nodeId, 'type-' + t);
						refreshStats();
						toast('已修改 ' + name + ' → type=' + t + '（' + data.note + '）');
						closeMenu();
					}).catch(function (err) {
						toast('修改类型失败：' + (err && err.message ? err.message : err), true);
					});
				});
				grid.appendChild(b);
			});
			body.appendChild(grid);
		}
		body.appendChild(menuButton('删除节点（同时删除相连边）', 'is-danger', function () {
			if (!name) { toast('该节点没有名称，无法删除', true); return; }
			if (!window.confirm('删除节点「' + name + '」及其相连边？会写回 edges.csv（自动备份）。')) return;
			postEdit({ op: 'deleteNode', name: name }).then(function (data) {
				try { g.unput(nodeId); } catch (e) { /* ignore */ }
				refreshStats();
				toast('已删除节点 ' + name + '（' + data.note + '）');
				closeMenu();
			}).catch(function (err) {
				toast('删除节点失败：' + (err && err.message ? err.message : err), true);
			});
		}));
		openMenu(clientX, clientY, body, (isCanal ? '渠段：' : '节点：') + displayName + '  （type=' + (props.type != null ? props.type : '?') + '）');
	}

	function openEdgeMenu(g, hit, clientX, clientY) {
		var graph = graphOf(g);
		var props = hit.props || {};
		var conn = String(props.ConnectionType || hit.tag || '');
		var title = '边：' + (props.source || '?') + ' → ' + (props.target || props.end || '?') + '  (' + conn + ')';
		var body = document.createElement('div');
		body.className = 'ote-body';
		var edgeRef = {
			source: props.source, target: props.target, end: props.end,
			ConnectionType: props.ConnectionType, id: props.id, type: props.type
		};
		if (conn.toLowerCase() !== 'direct') {
			body.appendChild(menuButton('改为 direct（直连）', '', function () {
				postEdit({ op: 'setEdgeType', edge: edgeRef, connectionType: 'direct' }).then(function (data) {
					recolorEdge(g, graph, hit.eid, 'direct');
					toast('已改为 direct（' + data.note + '）');
					closeMenu();
				}).catch(function (err) { toast('修改边类型失败：' + (err && err.message ? err.message : err), true); });
			}));
		}
		if (conn.toLowerCase() !== 'indirect') {
			body.appendChild(menuButton('改为 indirect（间接渠段）', '', function () {
				postEdit({ op: 'setEdgeType', edge: edgeRef, connectionType: 'indirect' }).then(function (data) {
					recolorEdge(g, graph, hit.eid, 'indirect');
					toast('已改为 indirect（' + data.note + '）');
					closeMenu();
				}).catch(function (err) { toast('修改边类型失败：' + (err && err.message ? err.message : err), true); });
			}));
		}
		body.appendChild(menuButton('删除这条边', 'is-danger', function () {
			if (!window.confirm('删除边「' + (props.source || '') + ' → ' + (props.target || props.end || '') + '」？会写回 edges.csv（自动备份）。')) return;
			postEdit({ op: 'deleteEdge', edge: edgeRef }).then(function (data) {
				try { if (typeof g.unlink === 'function') g.unlink(hit.eid); else graph.removeEdge(hit.eid); } catch (e) { /* ignore */ }
				refreshStats();
				toast('已删除边（' + data.note + '）');
				closeMenu();
			}).catch(function (err) {
				toast('删除边失败：' + (err && err.message ? err.message : err), true);
			});
		}));
		openMenu(clientX, clientY, body, title);
	}

	/* ---------- 事件 ---------- */
	function onContextMenu(ev) {
		var g = gObj();
		if (!g || !state.ready) return;
		var canvas = document.getElementById('graph-canvas');
		if (!canvas || !canvas.contains(ev.target)) return;
		var hitN = hitNode(g, ev.clientX, ev.clientY);
		if (!hitN) {
			var hitE = hitEdge(g, ev.clientX, ev.clientY);
			if (!hitE) { closeMenu(); return; }
			ev.preventDefault();
			ev.stopPropagation();
			openEdgeMenu(g, hitE, ev.clientX, ev.clientY);
			return;
		}
		ev.preventDefault();
		ev.stopPropagation();
		openNodeMenu(g, hitN.id, ev.clientX, ev.clientY);
	}

	function bind() {
		if (state.ready) return;
		var g = gObj();
		if (!g || typeof g.getGraph !== 'function' || !g.controls) return;
		state.ready = true;
		window.addEventListener('contextmenu', onContextMenu, true);
		document.addEventListener('mousedown', function (ev) {
			if (state.menu && !state.menu.contains(ev.target)) closeMenu();
		}, true);
		document.addEventListener('keydown', function (ev) { if (ev.key === 'Escape') closeMenu(); });
		window.addEventListener('blur', closeMenu);
	}

	// 调试/外部调用接口
	window.OcisTopoEdit = {
		ready: function () { return state.ready; },
		hitNode: function (x, y) { var g = gObj(); return g ? hitNode(g, x, y) : null; },
		hitEdge: function (x, y) { var g = gObj(); return g ? hitEdge(g, x, y) : null; },
		closeMenu: closeMenu
	};

	var tries = 0;
	var timer = setInterval(function () {
		tries += 1;
		bind();
		if (state.ready) { clearInterval(timer); return; }
		if (tries > 200) clearInterval(timer);
	}, 250);
})();
