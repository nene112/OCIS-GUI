/**
 * 最小供水网络：选中的渠段和闸门保持原色。
 * 未入选的节点、边和渠段标识随「展示最小供水网络之外的网络」一起显示或收起。
 * GET /api/opt-milp/min-supply?case=&file=
 * 打开 /topo?data=<case>&minSupply=1 时自动套上。
 */
(function ocisMinSupply() {
	'use strict';

	var GRAY_NODE = [0.58, 0.6, 0.63, 0.22];
	var GRAY_EDGE = [0.5, 0.52, 0.55];
	var OVERLAY_ID = 'ocis-min-supply-overlay';

	var STORAGE_KEY = 'ocisMinSupplySelection';

	var showSeq = 0;

	var OUTSIDE_KEY = 'ocisShowOutsideNet';

	var state = {
		active: false,
		showOutside: false,
		snap: null,
		keep: null,
		labels: [],
		timer: 0,
		raf: 0,
		selection: null,
		minSource: 'off'
	};
	var MIN_SRC_KEY = 'ocisMinSupplySource';

	/**
	 * 图层「节点」：默认勾选。取消勾选时给 body 加 ocis-nodes-off，
	 * 由 index.html 的 CSS 隐藏 #graph-canvas / #fallback-canvas —— 节点与边都不展示。
	 */
	var nodesVisible = true;

	function applyNodesVisible(on) {
		nodesVisible = !!on;
		try { document.body.classList.toggle('ocis-nodes-off', !nodesVisible); } catch (e) { /* ignore */ }
		syncLayerChecks();
	}

	function setNodesVisible(on) {
		applyNodesVisible(!!on);
	}

	try {
		if (localStorage.getItem(OUTSIDE_KEY) === '1') state.showOutside = true;
	} catch (e) { /* ignore */ }

	function remember(caseName, body) {
		var poolSources = [];
		(body.selectedPools || []).forEach(function (pool) {
			if (pool && pool.source) poolSources.push(String(pool.source));
		});
		state.selection = {
			caseName: caseName,
			poolSources: poolSources,
			nodes: (body.selectedNodes || []).slice()
		};
		try { sessionStorage.setItem(STORAGE_KEY, JSON.stringify(state.selection)); } catch (e) { /* ignore */ }
	}

	function forget() {
		state.selection = null;
		try { sessionStorage.removeItem(STORAGE_KEY); } catch (e) { /* ignore */ }
	}

	function gObj() {
		return window.g || null;
	}

	function graphOf() {
		var g = gObj();
		return g && typeof g.getGraph === 'function' ? g.getGraph() : null;
	}

	function realName(node) {
		if (!node) return '';
		var props = node.properties || {};
		if (props.__ocisSupplyName) return String(props.__ocisSupplyName).trim();
		var name = props.name || props.title || '';
		if (name === '\u200b') return '';
		return String(name).trim();
	}

	function isCanal(node) {
		if (!node) return false;
		var props = node.properties || {};
		var kind = String(props.kind || node.tag || '').trim();
		return kind === '渠段' || /^渠段-/.test(realName(node));
	}

	function nodeKept(node, selected) {
		if (isCanal(node)) {
			var props = node.properties || {};
			var source = String(props.source || '').trim();
			var target = String(props.target || '').trim();
			return !!(source && target && selected[source] && selected[target]);
		}
		var name = realName(node);
		return !!(name && selected[name]);
	}

	function syncButton(shown) {
		var btn = document.getElementById('ocisOptMinSupply');
		if (!btn) return;
		btn.classList.toggle('is-supply-on', !!shown);
		btn.setAttribute('aria-pressed', shown ? 'true' : 'false');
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

	function chip(summary, bad) {
		var el = document.getElementById('ocisMinSupplyChip');
		if (!el) {
			el = document.createElement('div');
			el.id = 'ocisMinSupplyChip';
			el.className = 'ocis-min-supply-chip';
			el.innerHTML = '<span></span><button type="button">恢复</button>';
			sideHost().insertBefore(el, sideHost().firstChild);
			el.querySelector('button').addEventListener('click', function () { clear(); });
		}
		el.classList.toggle('is-bad', !!bad);
		el.querySelector('span').textContent = summary || '';
		el.hidden = false;
		syncLayerChecks();
	}

	function hideChip() {
		var el = document.getElementById('ocisMinSupplyChip');
		if (el) el.hidden = true;
	}

	function markDirty() {
		var g = gObj();
		var graph = graphOf();
		if (!graph) return;
		graph.dirtyNodes = true;
		graph.dirtyEdges = true;
		if (g && typeof g.markDirty === 'function') g.markDirty();
	}

	function restore() {
		var graph = graphOf();
		var snap = state.snap;
		if (!graph || !snap) {
			state.snap = null;
			state.keep = null;
			state.labels = [];
			return;
		}
		Object.keys(snap.nodes).forEach(function (id) {
			var rec = snap.nodes[id];
			var i = Number(id);
			if (!graph.colors || i * 4 + 3 >= graph.colors.length) return;
			graph.colors[i * 4] = rec.color[0];
			graph.colors[i * 4 + 1] = rec.color[1];
			graph.colors[i * 4 + 2] = rec.color[2];
			graph.colors[i * 4 + 3] = rec.color[3];
			var node = graph.getNode(i);
			if (node && node.properties) {
				node.properties.name = rec.name;
				node.properties.title = rec.title;
				delete node.properties.__ocisSupplyName;
			}
			if (graph.sizes && rec.size != null) graph.sizes[i] = rec.size;
			if (node && rec.nodeSize != null) node.size = rec.nodeSize;
		});
		Object.keys(snap.edges).forEach(function (id) {
			var rec = snap.edges[id];
			var i = Number(id);
			if (graph.edgeTags && snap.edgeTags && snap.edgeTags[id] !== undefined &&
				graph.edgeTags[i] === undefined) {
				graph.edgeTags[i] = snap.edgeTags[id];
			}
			if (!graph.edgeColors || i * 3 + 2 >= graph.edgeColors.length) return;
			graph.edgeColors[i * 3] = rec[0];
			graph.edgeColors[i * 3 + 1] = rec[1];
			graph.edgeColors[i * 3 + 2] = rec[2];
		});
		state.snap = null;
		state.keep = null;
		state.labels = [];
		markDirty();
		var overlay = document.getElementById(OVERLAY_ID);
		if (overlay) overlay.remove();
	}

	function paint() {
		var graph = graphOf();
		var snap = state.snap;
		if (!graph || !snap || !state.keep) return;
		Object.keys(snap.nodes).forEach(function (id) {
			var i = Number(id);
			if (!graph.colors || i * 4 + 3 >= graph.colors.length) return;
			var color = state.keep[id] ? snap.nodes[id].color
				: (state.showOutside ? GRAY_NODE : [GRAY_NODE[0], GRAY_NODE[1], GRAY_NODE[2], 0]);
			graph.colors[i * 4] = color[0];
			graph.colors[i * 4 + 1] = color[1];
			graph.colors[i * 4 + 2] = color[2];
			graph.colors[i * 4 + 3] = color[3];
			var shown = !!(state.keep[id] || state.showOutside);
			var rec = snap.nodes[id];
			if (graph.sizes && rec && rec.size != null) graph.sizes[i] = shown ? rec.size : 0;
			var node = graph.getNode(i);
			if (node && rec && rec.nodeSize != null) node.size = shown ? rec.nodeSize : 0;
		});
		if (graph.edgeIndices && graph.edgeColors) {
			Object.keys(snap.edges).forEach(function (id) {
				var i = Number(id);
				if (i * 3 + 2 >= graph.edgeColors.length) return;
				var a = graph.edgeIndices[i * 2];
				var b = graph.edgeIndices[i * 2 + 1];
				var on = !!(state.keep[a] && state.keep[b]);
				var visible = on || state.showOutside;
				if (graph.edgeTags && snap.edgeTags && snap.edgeTags[id] !== undefined) {
					if (visible) {
						if (graph.edgeTags[i] === undefined) graph.edgeTags[i] = snap.edgeTags[id];
					} else if (graph.edgeTags[i] !== undefined) {
						graph.edgeTags[i] = undefined;
					}
				}
				if (!visible) return;
				var color = on ? snap.edges[id] : GRAY_EDGE;
				graph.edgeColors[i * 3] = color[0];
				graph.edgeColors[i * 3 + 1] = color[1];
				graph.edgeColors[i * 3 + 2] = color[2];
			});
		}
		markDirty();
	}

	function apply(selectedList) {
		var graph = graphOf();
		if (!graph || typeof graph.activeNodeIds !== 'function') {
			throw new Error('拓扑图还没加载好');
		}
		restore();
		var selected = Object.create(null);
		(selectedList || []).forEach(function (name) {
			if (name) selected[String(name)] = true;
		});
		var snap = { nodes: {}, edges: {}, edgeTags: {} };
		var keep = Object.create(null);
		var labels = [];
		graph.activeNodeIds().forEach(function (id) {
			var node = graph.getNode(id);
			if (!node) return;
			var props = node.properties || (node.properties = {});
			var name = realName(node);
			snap.nodes[id] = {
				color: [
					graph.colors[id * 4],
					graph.colors[id * 4 + 1],
					graph.colors[id * 4 + 2],
					graph.colors[id * 4 + 3]
				],
				name: props.name,
				title: props.title,
				size: graph.sizes ? graph.sizes[id] : node.size,
				nodeSize: node.size
			};
			var on = nodeKept(node, selected);
			keep[id] = on;
			// 原生标注不看节点透明度，渠段名会留在已经隐藏的边上。
			// 未入选的闸门和渠段都改由本层绘制，才能跟图层开关一起收起。
			if (!on && name) {
				labels.push({ id: id, name: name, canal: isCanal(node) });
				props.__ocisSupplyName = name;
				props.name = '\u200b';
				props.title = '';
			}
		});
		if (typeof graph.activeEdgeIds === 'function' && graph.edgeColors) {
			graph.activeEdgeIds().forEach(function (id) {
				snap.edges[id] = [
					graph.edgeColors[id * 3],
					graph.edgeColors[id * 3 + 1],
					graph.edgeColors[id * 3 + 2]
				];
				if (graph.edgeTags) snap.edgeTags[id] = graph.edgeTags[id];
			});
		}
		state.snap = snap;
		state.keep = keep;
		state.labels = labels;
		state.active = true;
		paint();
	}

	function worldToCss(g, x, y) {
		if (!g || !g.camera || typeof g.camera.worldToScreen !== 'function') return null;
		var s = g.camera.worldToScreen(x, y);
		var dpr = (g.renderer && g.renderer.pixelRatio > 0) ? Number(g.renderer.pixelRatio) : (window.devicePixelRatio || 1);
		var sx = s && s.length >= 2 ? s[0] : (s && s.x);
		var sy = s && s.length >= 2 ? s[1] : (s && s.y);
		if (!isFinite(sx) || !isFinite(sy)) return null;
		return [sx / dpr, sy / dpr];
	}

	function drawLabels() {
		var host = document.querySelector('.canvas-container');
		if (!host || !state.active) return;
		var overlay = document.getElementById(OVERLAY_ID);
		if (!overlay) {
			overlay = document.createElement('canvas');
			overlay.id = OVERLAY_ID;
			overlay.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:5;';
			var cs = window.getComputedStyle(host);
			if (cs.position === 'static') host.style.position = 'relative';
			host.appendChild(overlay);
		}
		var ctx = overlay.getContext('2d');
		var dpr = window.devicePixelRatio || 1;
		var w = overlay.clientWidth || host.clientWidth || 1;
		var h = overlay.clientHeight || host.clientHeight || 1;
		overlay.width = Math.max(1, Math.floor(w * dpr));
		overlay.height = Math.max(1, Math.floor(h * dpr));
		ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		ctx.clearRect(0, 0, w, h);
		var g = gObj();
		var graph = graphOf();
		if (!g || !graph) return;
		var dark = document.body.classList.contains('dark');
		ctx.font = '12px "Source Sans 3","Microsoft YaHei",sans-serif';
		ctx.textAlign = 'center';
		ctx.textBaseline = 'bottom';
		// 激活时高亮：网络内节点加青色外圈（网络外灰色，两者一眼可分）
		if (state.keep) {
			ctx.strokeStyle = '#06b6d4';
			ctx.lineWidth = 2;
			Object.keys(state.keep).forEach(function (id) {
				if (!state.keep[id]) return;
				var i = Number(id);
				if (!graph.positions) return;
				var pt = worldToCss(g, graph.positions[i * 2], graph.positions[i * 2 + 1]);
				if (!pt) return;
				ctx.beginPath();
				ctx.arc(pt[0], pt[1], 9, 0, Math.PI * 2);
				ctx.stroke();
			});
		}
		ctx.fillStyle = dark ? 'rgba(186,190,204,0.38)' : 'rgba(90,94,110,0.40)';
		if (!state.showOutside) return;
		state.labels.forEach(function (item) {
			var x = graph.positions[item.id * 2];
			var y = graph.positions[item.id * 2 + 1];
			var pt = worldToCss(g, x, y);
			if (!pt) return;
			ctx.fillText(item.name, pt[0], pt[1] - 8);
		});
	}

	function loop() {
		if (!state.active) {
			state.raf = 0;
			return;
		}
		drawLabels();
		state.raf = requestAnimationFrame(loop);
	}

	function clear() {
		showSeq += 1;
		state.active = false;
		forget();
		if (state.timer) clearInterval(state.timer);
		state.timer = 0;
		if (state.raf) cancelAnimationFrame(state.raf);
		state.raf = 0;
		restore();
		hideChip();
		syncButton(false);
		syncLayerChecks();
		notifyVisibility();
	}

	function clickSettings(id) {
		var el = document.getElementById(id);
		if (el) el.click();
	}

	function settingsOn(id) {
		var el = document.getElementById(id);
		return !!(el && el.classList.contains('active'));
	}

	function syncLayerChecks() {
		var menu = document.getElementById('ocisLayerMenu');
		if (!menu) return;
		var flags = (window.__ocisSpatial && window.__ocisSpatial.flags)
			? window.__ocisSpatial.flags()
			: {
				shp: settingsOn('ocisToggleShpLayer'),
				attract: settingsOn('ocisToggleAttractLayer'),
				center: settingsOn('ocisToggleScaleCenter')
			};
		var map = {
			nodes: nodesVisible,
			shp: !!flags.shp,
			attract: !!flags.attract,
			center: !!flags.center,
			minSupply: state.active,
			outside: state.showOutside
		};
		Object.keys(map).forEach(function (key) {
			var box = menu.querySelector('input[data-layer="' + key + '"]');
			if (box) box.checked = !!map[key];
		});
		var radioSrc = state.active ? state.minSource : 'off';
		var radios = menu.querySelectorAll('input[data-minsrc]');
		for (var ri = 0; ri < radios.length; ++ri) {
			radios[ri].checked = radios[ri].getAttribute('data-minsrc') === radioSrc;
		}
	}

	function nodeVisible(ref) {
		if (!state.active || state.showOutside || !state.keep) return true;
		if (ref !== null && ref !== undefined && state.keep[ref] === false) return false;
		if (ref !== null && ref !== undefined && state.keep[ref] === true) return true;
		var name = String(ref || '');
		for (var i = 0; i < state.labels.length; i++) {
			if (state.labels[i].name === name) return false;
		}
		return true;
	}

	function notifyVisibility() {
		try {
			window.dispatchEvent(new CustomEvent('ocis-node-visibility'));
			document.dispatchEvent(new CustomEvent('ocis-node-visibility'));
		} catch (e) { /* ignore */ }
	}

	function setShowOutside(on) {
		state.showOutside = !!on;
		try { localStorage.setItem(OUTSIDE_KEY, state.showOutside ? '1' : '0'); } catch (e) { /* ignore */ }
		if (state.active) {
			paint();
			if (state.showOutside) {
				if (!state.raf) state.raf = requestAnimationFrame(loop);
			} else if (state.raf) {
				cancelAnimationFrame(state.raf);
				state.raf = 0;
				drawLabels();
			}
		}
		syncLayerChecks();
		notifyVisibility();
	}

	function currentCaseName() {
		var params = new URLSearchParams(window.location.search);
		return String(params.get('data') || window.__ocisCurrentCaseName || '').trim();
	}

	function setMinSource(src) {
		state.minSource = (src === 'obs' || src === 'demand') ? src : 'off';
		try { localStorage.setItem(MIN_SRC_KEY, state.minSource); } catch (e) { /* ignore */ }
	}

	function fetchRegistryList(caseName) {
		return fetch('/api/opt-milp/min-supply/networks?case=' + encodeURIComponent(caseName)).then(function (res) { return res.json(); });
	}

	function fetchRegistryItem(caseName, id) {
		return fetch('/api/opt-milp/min-supply/network?case=' + encodeURIComponent(caseName) + '&id=' + encodeURIComponent(id)).then(function (res) { return res.json(); });
	}

	function activateNetwork(caseName, id) {
		return fetch('/api/opt-milp/min-supply/active', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ case: caseName, id: id })
		}).then(function (res) { return res.json(); });
	}

	function applyRegistryItem(item, caseName, opts) {
		opts = opts || {};
		var nodes = (item && item.nodes) || [];
		var pools = (item && item.poolSources) || [];
		if (!nodes.length) throw new Error('网络为空（节点数为 0）');
		applyNetwork({ caseName: caseName, poolSources: pools, nodes: nodes }, {
			summary: opts.summary || item.summary || item.name,
			source: opts.source || item.source
		});
		setMinSource(opts.source || item.source || 'obs');
		syncLayerChecks();
	}

	/**
	 * 选择最小供水网络来源（写进服务端 registry 的 activeId，刷新后自动恢复）：
	 *   off    —— 不筛选（显示全部节点）
	 *   obs    —— 用「实测」推导的网络（实测质量检查算过并登记的那份）
	 *   demand —— 按案例需水文件现算，登记成「需求网络」
	 */
	function selectMinSupplySource(src) {
		var caseName = currentCaseName();
		if (!caseName) throw new Error('请先打开工程');
		if (src === 'off') {
			setMinSource('off');
			clear();
			syncLayerChecks();
			return Promise.resolve(false);
		}
		if (src === 'obs') {
			return fetchRegistryList(caseName).then(function (list) {
				var items = (list && list.items) || [];
				var cand = null;
				for (var i = 0; i < items.length; ++i) {
					if (items[i].source !== 'obs') continue;
					if (!cand || items[i].active) cand = items[i];
				}
				if (!cand) throw new Error('还没有实测网络：先在「实测质量检查」里点「最小供水网络」算一次');
				return fetchRegistryItem(caseName, cand.id).then(function (item) {
					if (!item || item.ok === false) throw new Error((item && item.error) || '读取实测网络失败');
					applyRegistryItem(item, caseName, { source: 'obs' });
					activateNetwork(caseName, item.id).catch(function () { /* ignore */ });
					return true;
				});
			});
		}
		// demand：现算需求网络并登记
		return fetchMinSupply(caseName).then(function (body) {
			var nodes = (body && body.selectedNodes) || [];
			var pools = [];
			((body && body.selectedPools) || []).forEach(function (p) { if (p && p.source) pools.push(String(p.source)); });
			if (!nodes.length) throw new Error((body && body.summary) || '需水文件里没有正的需水');
			var dsum = (body.summary || '需水网络') +
				(body.demandFile ? ' · ' + String(body.demandFile).replace(/^.*[\\/]/, '') : '');
			return fetch('/api/opt-milp/min-supply/networks', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					case: caseName,
					name: '需求网络 · ' + caseName,
					source: 'demand',
					poolSources: pools,
					nodes: nodes,
					summary: dsum,
					activate: true
				})
			}).then(function (res) { return res.json(); }).then(function (saved) {
				if (!saved || saved.ok === false) throw new Error((saved && saved.error) || '登记需求网络失败');
				applyNetwork({ caseName: caseName, poolSources: pools, nodes: nodes }, { summary: dsum, source: 'demand' });
				setMinSource('demand');
				syncLayerChecks();
				return true;
			});
		});
	}

	/** 刷新/打开工程后：恢复服务端登记的当前最小供水网络。 */
	function restoreActiveNetwork() {
		var caseName = currentCaseName();
		if (!caseName) return Promise.resolve(false);
		return fetch('/api/opt-milp/min-supply/network?case=' + encodeURIComponent(caseName))
			.then(function (res) { return res.json(); })
			.then(function (pack) {
				var item = pack && pack.active;
				if (!item || !item.nodes || !item.nodes.length) {
					setMinSource('off');
					syncLayerChecks();
					return false;
				}
				var src = item.source === 'demand' ? 'demand' : 'obs';
				applyRegistryItem(item, caseName, { source: src });
				return true;
			})
			.catch(function () { return false; });
	}

	function ensureLayer() {
		if (document.getElementById('ocisLayerDock')) return;
		var dock = document.createElement('div');
		dock.id = 'ocisLayerDock';
		dock.className = 'ocis-layer-dock';
		dock.innerHTML = '' +
			'<button type="button" class="ocis-min-supply-chip ocis-layer-btn" id="ocisLayerToggle" title="图层管理">图层</button>' +
			'<div class="ocis-layer-menu" id="ocisLayerMenu" hidden>' +
			'<div class="ocis-layer-title">显示</div>' +
			'<label><input type="checkbox" data-layer="nodes" checked> 节点</label>' +
			'<label><input type="checkbox" data-layer="shp"> SHP</label>' +
			'<label><input type="checkbox" data-layer="attract"> 吸引虚线</label>' +
			'<label><input type="checkbox" data-layer="center"> 缩放中心</label>' +
			'<div class="ocis-layer-sep"></div>' +
			'<div class="ocis-layer-title">最小供水网络</div>' +
			'<label class="ocis-layer-radio"><input type="radio" name="ocisMinSupplySource" data-minsrc="off" checked> 不筛选</label>' +
			'<label class="ocis-layer-radio"><input type="radio" name="ocisMinSupplySource" data-minsrc="obs"> 实测网络</label>' +
			'<label class="ocis-layer-radio"><input type="radio" name="ocisMinSupplySource" data-minsrc="demand"> 需求网络</label>' +
			'<label><input type="checkbox" data-layer="outside"> 同时显示之外网络（看全节点）</label>' +
			'<button type="button" class="ocis-layer-action" data-layer="resetCenter">重置中心</button>' +
			'</div>';
		sideHost().appendChild(dock);
		dock.querySelector('#ocisLayerToggle').addEventListener('click', function () {
			var menu = document.getElementById('ocisLayerMenu');
			if (!menu) return;
			menu.hidden = !menu.hidden;
			if (!menu.hidden) syncLayerChecks();
		});
		dock.addEventListener('change', function (ev) {
			var box = ev.target;
			if (!box || !box.getAttribute) return;
			var minSrc = box.getAttribute('data-minsrc');
			if (minSrc) {
				selectMinSupplySource(minSrc).catch(function (err) {
					chip(err && err.message ? err.message : '最小供水网络失败', true);
					state.minSource = 'off';
					syncLayerChecks();
				});
				return;
			}
			var key = box.getAttribute('data-layer');
			var spatial = window.__ocisSpatial;
			if (key === 'nodes') applyNodesVisible(!!box.checked);
			else if (key === 'shp' && spatial && spatial.setShowShpLayer) spatial.setShowShpLayer(!!box.checked);
			else if (key === 'attract' && spatial && spatial.setShowAttractLayer) spatial.setShowAttractLayer(!!box.checked);
			else if (key === 'center' && spatial && spatial.setShowScaleCenter) spatial.setShowScaleCenter(!!box.checked);
			else if (key === 'shp') clickSettings('ocisToggleShpLayer');
			else if (key === 'attract') clickSettings('ocisToggleAttractLayer');
			else if (key === 'center') clickSettings('ocisToggleScaleCenter');
			else if (key === 'minSupply') {
				toggle({}).catch(function (err) {
					chip(err && err.message ? err.message : '最小供水网络失败', true);
					syncLayerChecks();
				});
			} else if (key === 'outside') setShowOutside(!!box.checked);
		});
		dock.querySelector('[data-layer="resetCenter"]').addEventListener('click', function () {
			var spatial = window.__ocisSpatial;
			if (spatial && typeof spatial.resetScaleCenter === 'function') {
				spatial.resetScaleCenter();
				if (spatial.flags && !spatial.flags().center && spatial.setShowScaleCenter) {
					spatial.setShowScaleCenter(true);
				}
				syncLayerChecks();
			} else clickSettings('ocisResetScaleCenter');
		});
		document.addEventListener('click', function (ev) {
			var menu = document.getElementById('ocisLayerMenu');
			if (!menu || menu.hidden) return;
			if (dock.contains(ev.target)) return;
			menu.hidden = true;
		});
		syncLayerChecks();
		applyNodesVisible(nodesVisible);
		// 供其它扩展/排障读取和程序化控制（默认勾选 = 显示节点与边）。
		window.__ocisNodesLayer = {
			isVisible: function () { return nodesVisible; },
			setVisible: setNodesVisible
		};
	}

	function fetchMinSupply(caseName, file) {
		var url = '/api/opt-milp/min-supply?case=' + encodeURIComponent(caseName);
		if (file) url += '&file=' + encodeURIComponent(file);
		return fetch(url).then(function (res) {
			return res.text().then(function (text) {
				var body = {};
				if (text) {
					try { body = JSON.parse(text); } catch (e) {
						throw new Error(text.replace(/\s+/g, ' ').slice(0, 180));
					}
				}
				if (!res.ok || body.ok === false) throw new Error(body.error || ('HTTP ' + res.status));
				return body;
			});
		});
	}

	/** 案例里名字像需水的 csv（用来在配置文件全 0 时换一个有正需水的）。 */
	function isDemandFile(rel) {
		return /demand[^\/]*\.csv$/i.test(String(rel || ''));
	}

	/**
	 * 配置的需水文件全为 0 时（石津灌区就是 waterdemand_obs_td.csv 全 0），
	 * 依次试案例里其它需水文件，返回第一个能选出网络的。
	 */
	function tryOtherDemandFiles(caseName, skipRel) {
		function chain(list) {
			if (!list.length) return Promise.resolve(null);
			var rel = list.shift();
			return fetchMinSupply(caseName, rel).then(function (body) {
				if (body.selectedNodes && body.selectedNodes.length) {
					return { file: rel, body: body };
				}
				return chain(list);
			}).catch(function () { return chain(list); });
		}
		return fetch('/api/opt-milp/algorithms?case=' + encodeURIComponent(caseName), { cache: 'no-store' })
			.then(function (res) { return res.json(); })
			.then(function (data) {
				var list = (data && data.files ? data.files : []).map(function (f) {
					return f && (f.rel || f.name) || '';
				}).filter(isDemandFile).filter(function (rel) {
					if (!rel) return false;
					if (!skipRel) return true;
					return rel.replace(/^.*[\\/]/, '') !== String(skipRel).replace(/^.*[\\/]/, '');
				});
				// 测试用需水（*test*）放最后，免得选中一个明显超容量的样本
				list.sort(function (a, b) {
					var ta = /test/i.test(a) ? 1 : 0;
					var tb = /test/i.test(b) ? 1 : 0;
					return ta - tb;
				});
				return chain(list.slice(0, 5));
			})
			.catch(function () { return null; });
	}

	function finish(caseName, body, usedFile) {
		apply(body.selectedNodes);
		remember(caseName, body);
		var label = body.summary || '最小供水网络';
		if (usedFile) label += ' · ' + String(usedFile).replace(/^.*[\\/]/, '');
		chip(label, !body.capacityFeasible);
		syncButton(true);
		if (state.timer) clearInterval(state.timer);
		state.timer = setInterval(paint, 800);
		if (state.raf) cancelAnimationFrame(state.raf);
		state.raf = requestAnimationFrame(loop);
		notifyVisibility();
		return body;
	}

	/**
	 * 直接套用一个「已经算好的」网络（节点名 + 渠池入口），不重新请求接口。
	 * 实测质量检查用它把实测推导出的网络套到图层上：节点、边都按同一套 keep 规则过滤。
	 */
	function applyNetwork(sel, meta) {
		meta = meta || {};
		var caseName = String((sel && sel.caseName) || '').trim();
		var nodes = ((sel && sel.nodes) || []).slice();
		var pools = ((sel && sel.poolSources) || []).slice();
		if (!nodes.length) throw new Error('没有可显示的节点');
		apply(nodes);
		state.selection = { caseName: caseName, poolSources: pools, nodes: nodes };
		try { sessionStorage.setItem(STORAGE_KEY, JSON.stringify(state.selection)); } catch (e) { /* ignore */ }
		if (meta.source === 'obs' || meta.source === 'demand') setMinSource(meta.source);
		var label = meta.summary || ('最小供水网络 ' + pools.length + ' 渠段 / ' + nodes.length + ' 节点');
		chip(label, !!meta.capacityInfeasible);
		syncLayerChecks();
		syncButton(true);
		if (state.timer) clearInterval(state.timer);
		state.timer = setInterval(paint, 800);
		if (state.raf) cancelAnimationFrame(state.raf);
		state.raf = requestAnimationFrame(loop);
		notifyVisibility();
		return { nodes: nodes.length, pools: pools.length };
	}

	function show(opts) {
		opts = opts || {};
		var params = new URLSearchParams(window.location.search);
		var caseName = String(opts.caseName || params.get('data') || window.__ocisCurrentCaseName || '').trim();
		if (!caseName) return Promise.reject(new Error('请先打开工程'));
		var file = String(opts.file || params.get('demand') || '').trim();
		var seq = ++showSeq;
		return fetchMinSupply(caseName, file).then(function (body) {
			if (seq !== showSeq) return body;
			if (body.selectedNodes && body.selectedNodes.length) {
				return finish(caseName, body, body.demandFile || file);
			}
			// 配置的需水全 0：换案例里其它需水文件再试
			return tryOtherDemandFiles(caseName, file || body.demandFile).then(function (alt) {
				if (seq !== showSeq) return null;
				if (!alt) {
					throw new Error((body.summary || '没有可显示的最小供水网络') +
						'（' + (body.demandFile || '需水文件') + ' 里没有正的需水，其它候选文件也没有）');
				}
				return finish(caseName, alt.body, alt.file);
			});
		});
	}

	function toggle(opts) {
		if (state.active) {
			clear();
			return Promise.resolve(false);
		}
		return show(opts).then(function () { return true; });
	}

	function boot() {
		ensureLayer();
		var flag = '';
		try { flag = new URLSearchParams(window.location.search).get('minSupply') || ''; } catch (e) { flag = ''; }
		// 刷新后默认恢复"当前"最小供水网络（服务端 registry.active）
		if (flag !== '1') {
			(function restoreWhenReady(tries) {
				var graph = graphOf();
				var ready = graph && typeof graph.activeNodeIds === 'function' && graph.numNodes > 0;
				if (ready) { restoreActiveNetwork(); return; }
				if (tries > 80) return;
				setTimeout(function () { restoreWhenReady(tries + 1); }, 250);
			})(0);
		}
		if (flag !== '1') return;
		var tries = 0;
		var timer = setInterval(function () {
			tries += 1;
			var graph = graphOf();
			var ready = graph && typeof graph.activeNodeIds === 'function' && graph.numNodes > 0;
			if (ready) {
				clearInterval(timer);
				show({}).catch(function (err) {
					chip(err && err.message ? err.message : '最小供水网络失败', true);
				});
			} else if (tries > 80) {
				clearInterval(timer);
			}
		}, 250);
	}

	function census() {
		var graph = graphOf();
		if (!graph || typeof graph.activeNodeIds !== 'function') return null;
		var selected = null;
		if (state.active && state.selection && state.selection.nodes && state.selection.nodes.length) {
			selected = Object.create(null);
			state.selection.nodes.forEach(function (name) {
				if (name) selected[String(name)] = true;
			});
		}
		var keep = Object.create(null);
		var nodes = 0;
		graph.activeNodeIds().forEach(function (id) {
			var node = graph.getNode(id);
			if (!node) return;
			var on = !selected || nodeKept(node, selected);
			keep[id] = on;
			if (on) nodes += 1;
		});
		var edges = 0;
		var edgesKnown = typeof graph.activeEdgeIds === 'function' && graph.edgeIndices;
		if (edgesKnown) {
			graph.activeEdgeIds().forEach(function (id) {
				var a = graph.edgeIndices[id * 2];
				var b = graph.edgeIndices[id * 2 + 1];
				if (keep[a] && keep[b]) edges += 1;
			});
		}
		return {
			nodes: nodes,
			edges: edgesKnown ? edges : null,
			supply: !!selected
		};
	}

	window.OcisMinSupply = {
		show: show,
		applyNetwork: applyNetwork,
		clear: clear,
		toggle: toggle,
		active: function () { return state.active; },
		census: census,
		nodeVisible: nodeVisible,
		setShowOutside: setShowOutside,
		selection: function () {
			if (!state.active || !state.selection) return null;
			if (!state.selection.poolSources || !state.selection.poolSources.length) return null;
			return state.selection;
		},
		minSource: function () { return state.active ? state.minSource : 'off'; },
		selectSource: selectMinSupplySource,
		restoreActive: restoreActiveNetwork
	};

	if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
	else boot();
})();
