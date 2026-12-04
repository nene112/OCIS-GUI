/**
 * Node hover card (拓扑图节点悬停卡片).
 *
 * On hover a glass telemetry card slides in beside the node. The rounded-square
 * morph and ripple are off for now. Three metric rows:
 *
 *   1. 流量 / 设计流量      Q (m³/s) vs edges.csv maxFlow → 百分比
 *   2. 已灌溉 / 需水量      delivered m³ vs demand → 百分比
 *   3. 闸前 / 闸后 实测水位  stage1 / stage2 (m) + 水位差
 *
 * Data: `/api/node-kpi?case=` snapshot (Q_td / W_completed_ratio_td / W_td /
 * stage1_td / stage2_td / edges.csv:maxFlow) overlaid by live pushes
 * (`TopoLive.setGateHydro`, optional) and `TopoLive.getState().irrigation`.
 *
 * GraphGPU itself is untouched: the square and the card are overlays, so the
 * WebGPU node never has to be rebuilt on hover.
 */
(function graphNodeHoverCard() {
	'use strict';

	var OVERLAY_ID = 'nv-node-hover-overlay';
	/** 圆点放大、回弹成方块、向外涟漪先关掉。 */
	var SHOW_NODE_MORPH = false;
	var CARD_W = 276;
	var MORPH_MS = 260;
	var RIPPLE_MS = 520;
	var EXIT_MS = 150;
	var CONTENT_REFRESH_MS = 700;
	var SNAPSHOT_TTL_MS = 15000;
	var LIVE_TTL_MS = 12000;
	var SKIP_KINDS = {};
	/** 节点标盘选中的结果文件（按案例记住）；空串 = 自动取 result_opt 最新。 */
	var RESULT_REL_KEY = 'ocisNodeResultRel:';
	var RESULT_LIST_TTL = 60000;
	/** 节点标盘方案下拉：只保留这一份重建结果（不存在时回退最新 6 份，避免空白）。 */
	var RESULT_ALLOWLIST = ['result_opt/action_reconstruct_20261203162600.csv'];

	var KIND_TEXT = {
		'type-0': '水源',
		'type-1': '入流',
		'type-2': '出流',
		'type-3': '泄水',
		'type-4': '节制',
		'type-5': '地表径流',
		'type-6': '损失'
	};

	var state = {
		hoverId: null,
		hoverName: '',
		hoverAt: 0,
		leavingAt: 0,
		leavingGeom: null,
		geom: null,
		card: null,
		cardRows: null,
		cardH: 0,
		contentAt: 0,
		numbers: Object.create(null),
		snapshot: null,
		snapshotAt: 0,
		snapshotPending: false,
		live: Object.create(null),
		liveAt: 0,
		raf: 0,
		overlay: null,
		ctx: null,
		lastPointer: null,
		open: false,
		pinned: [],
		plan: null,
		planKey: '',
		planWait: null,
		resultRel: '',
		resultList: null,
		resultListAt: 0,
		resultListWait: null,
		obsMap: null,
		obsMapWait: null,
		obsSeries: Object.create(null),
		obsSeriesWait: Object.create(null)
	};

	/* ------------------------------------------------------------------ utils */

	function gObj() {
		return window.g || null;
	}

	function graphOf(g) {
		return g && typeof g.getGraph === 'function' ? g.getGraph() : null;
	}

	function dpr() {
		var g = gObj();
		if (g && g.renderer && g.renderer.pixelRatio > 0) return Number(g.renderer.pixelRatio);
		return window.devicePixelRatio || 1;
	}

	function isDark() {
		return document.body.classList.contains('dark');
	}

	function clamp(v, lo, hi) {
		return Math.max(lo, Math.min(hi, v));
	}

	function easeOutCubic(t) {
		var u = 1 - t;
		return 1 - u * u * u;
	}

	/** Slight overshoot so the square "pops" then settles. */
	function easeOutBack(t) {
		var c1 = 1.22;
		var c3 = c1 + 1;
		var u = t - 1;
		return 1 + c3 * u * u * u + c1 * u * u;
	}

	function fmtFlow(v) {
		if (v === null || v === undefined || !isFinite(v)) return '—';
		var a = Math.abs(v);
		if (a >= 100) return v.toFixed(0);
		if (a >= 10) return v.toFixed(1);
		return v.toFixed(2);
	}

	function fmtStage(v) {
		if (v === null || v === undefined || !isFinite(v)) return '—';
		return v.toFixed(2);
	}

	function fmtVolume(v) {
		if (v === null || v === undefined || !isFinite(v)) return '—';
		var a = Math.abs(v);
		if (a >= 1e8) return (v / 1e8).toFixed(2) + ' 亿m³';
		if (a >= 1e4) return (v / 1e4).toFixed(1) + ' 万m³';
		if (a >= 100) return Math.round(v) + ' m³';
		return v.toFixed(1) + ' m³';
	}

	/** Same unit for both numbers, so "已供 / 需水" reads as a ratio pair. */
	function fmtVolumePair(a, b) {
		var scale = Math.max(Math.abs(a || 0), Math.abs(b || 0));
		if (scale >= 1e8) return [(a / 1e8).toFixed(2) + ' 亿m³', (b / 1e8).toFixed(2) + ' 亿m³'];
		if (scale >= 1e4) return [(a / 1e4).toFixed(2) + ' 万m³', (b / 1e4).toFixed(2) + ' 万m³'];
		return [Math.round(a) + ' m³', Math.round(b) + ' m³'];
	}

	function pctText(ratio) {
		if (ratio === null || ratio === undefined || !isFinite(ratio)) return '—';
		return String(Math.round(ratio * 100));
	}

	function flowColor(ratio) {
		if (ratio === null || ratio === undefined || !isFinite(ratio)) return null;
		if (ratio > 1.0) return '#ef4444';
		if (ratio >= 0.85) return '#f59e0b';
		if (ratio >= 0.35) return '#22c55e';
		return '#38bdf8';
	}

	/** Irrigation completion: cold when far from target, emerald near it, amber when over. */
	function irrColor(ratio) {
		if (ratio === null || ratio === undefined || !isFinite(ratio)) return null;
		if (ratio > 1.02) return '#f59e0b';
		if (ratio >= 0.85) return '#10b981';
		if (ratio >= 0.45) return '#22c55e';
		return '#38bdf8';
	}

	function rgbCss(r, g, b, alpha) {
		var R = Math.round(clamp(r, 0, 1) * 255);
		var G = Math.round(clamp(g, 0, 1) * 255);
		var B = Math.round(clamp(b, 0, 1) * 255);
		if (alpha === undefined) return 'rgb(' + R + ',' + G + ',' + B + ')';
		return 'rgba(' + R + ',' + G + ',' + B + ',' + alpha + ')';
	}

	function rgba(hexOrRgb, alpha) {
		var m = String(hexOrRgb).match(/^rgba?\(([^)]+)\)$/);
		if (m) {
			var parts = m[1].split(',').map(function (s) { return Number(s.trim()); });
			return 'rgba(' + parts[0] + ',' + parts[1] + ',' + parts[2] + ',' + alpha + ')';
		}
		var h = String(hexOrRgb).replace('#', '');
		if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
		if (h.length !== 6) return String(hexOrRgb);
		var r = parseInt(h.slice(0, 2), 16);
		var g = parseInt(h.slice(2, 4), 16);
		var b = parseInt(h.slice(4, 6), 16);
		return 'rgba(' + r + ',' + g + ',' + b + ',' + alpha + ')';
	}

	function caseName() {
		var q = new URLSearchParams(window.location.search).get('data');
		return (q && q.trim()) || '';
	}

	/* --------------------------------------------------------------- overlay */

	function ensureOverlay() {
		var host = document.querySelector('.canvas-container') ||
			(document.getElementById('graph-canvas') && document.getElementById('graph-canvas').parentElement);
		if (!host) return null;
		state.overlay = document.getElementById(OVERLAY_ID);
		if (!state.overlay) {
			state.overlay = document.createElement('canvas');
			state.overlay.id = OVERLAY_ID;
			state.overlay.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:7;';
			var cs = window.getComputedStyle(host);
			if (cs.position === 'static') host.style.position = 'relative';
			host.appendChild(state.overlay);
		}
		state.ctx = state.overlay.getContext('2d');
		return state.overlay;
	}

	function resizeOverlay() {
		if (!ensureOverlay()) return;
		var d = dpr();
		var w = state.overlay.clientWidth || state.overlay.parentElement.clientWidth || 800;
		var h = state.overlay.clientHeight || state.overlay.parentElement.clientHeight || 600;
		state.overlay.width = Math.max(1, Math.floor(w * d));
		state.overlay.height = Math.max(1, Math.floor(h * d));
		state.ctx.setTransform(d, 0, 0, d, 0, 0);
	}

	/* ------------------------------------------------------------- node geom */

	function nodeWorldRadius(g, graph, id) {
		var node = graph.getNode(id);
		var size = node && isFinite(node.size) && node.size > 0 ? node.size : (graph.defaultNodeSize || 6);
		var scale = (g.renderer && isFinite(g.renderer.nodeScale) && g.renderer.nodeScale > 0) ? g.renderer.nodeScale : 8;
		return size * scale * 0.01;
	}

	/** CSS-px geometry of a node: { x, y, r } relative to the overlay. */
	function nodeGeom(g, graph, id) {
		if (!g || !graph || !g.camera || typeof g.camera.worldToScreen !== 'function') return null;
		var wx = graph.positions[id * 2];
		var wy = graph.positions[id * 2 + 1];
		if (!isFinite(wx) || !isFinite(wy)) return null;
		var p = g.camera.worldToScreen(wx, wy);
		var ws = nodeWorldRadius(g, graph, id);
		var px = g.camera.worldToScreen(wx + ws, wy);
		var py = g.camera.worldToScreen(wx, wy + ws);
		var rx = Math.abs(px[0] - p[0]);
		var ry = Math.abs(py[1] - p[1]);
		var d = dpr();
		var canvas = document.getElementById('graph-canvas');
		var rect = canvas ? canvas.getBoundingClientRect() : null;
		var overlayRect = state.overlay ? state.overlay.getBoundingClientRect() : null;
		var offX = (rect && overlayRect) ? (rect.left - overlayRect.left) : 0;
		var offY = (rect && overlayRect) ? (rect.top - overlayRect.top) : 0;
		return {
			x: p[0] / d + offX,
			y: p[1] / d + offY,
			r: Math.max(3.2, Math.max(rx, ry) / d),
			clientX: (rect ? rect.left : 0) + p[0] / d,
			clientY: (rect ? rect.top : 0) + p[1] / d
		};
	}

	function nodeInfo(g, graph, id) {
		var node = graph.getNode(id);
		if (!node) return null;
		var props = node.properties || {};
		var rawName = String(props.name || '').replace(/\u200b/g, '').trim();
		var savedName = String(props.__ocisSupplyName || '').trim();
		var name = rawName || savedName || String(props.title || '').replace(/\u200b/g, '').trim();
		if (!name) return null;
		if (window.OcisMinSupply && typeof window.OcisMinSupply.nodeVisible === 'function' &&
			!window.OcisMinSupply.nodeVisible(id)) return null;
		var kind = String(props.kind || '').trim();
		if (SKIP_KINDS[kind]) return null;
		var isCanal = kind === '渠段' || /^渠段/.test(name);
		return {
			id: id,
			name: name,
			kind: kind,
			tag: node.tag || '',
			canal: String(props.canal || '').trim(),
			isCanal: isCanal,
			source: String(props.source || '').trim(),
			target: String(props.target || '').trim(),
			accent: rgbCss(node.r, node.g, node.b)
		};
	}

	function pickNode(clientX, clientY) {
		var g = gObj();
		var graph = graphOf(g);
		if (!g || !graph || !g.controls || typeof g.controls.hitTest !== 'function') return null;
		var canvas = document.getElementById('graph-canvas');
		if (!canvas) return null;
		var rect = canvas.getBoundingClientRect();
		if (clientX < rect.left || clientY < rect.top || clientX > rect.right || clientY > rect.bottom) return null;
		var d = dpr();
		var id = g.controls.hitTest((clientX - rect.left) * d, (clientY - rect.top) * d);
		if (id === null || id === undefined) return null;
		return nodeInfo(g, graph, id);
	}

	/* ------------------------------------------------------------- data feed */

	function refreshSnapshot(force) {
		var name = caseName();
		if (!name) return;
		if (state.snapshotPending) return;
		if (!force && state.snapshot && Date.now() - state.snapshotAt < SNAPSHOT_TTL_MS) return;
		state.snapshotPending = true;
		cacheGet('kpi:' + name).then(function (row) {
			if (row && row.data && Date.now() - Number(row.at || 0) < 180000) {
				if (!state.snapshot || row.at >= state.snapshotAt) {
					state.snapshot = row.data;
					state.snapshotAt = Number(row.at || Date.now());
					updateCardContent(true);
				}
				if (Date.now() - Number(row.at || 0) < SNAPSHOT_TTL_MS) {
					state.snapshotPending = false;
					return;
				}
			}
			return fetch('/api/node-kpi?case=' + encodeURIComponent(name) + '&_=' + Date.now(), { cache: 'no-store' })
				.then(function (resp) {
					if (!resp.ok) throw new Error('HTTP ' + resp.status);
					return resp.json();
				})
				.then(function (data) {
					state.snapshot = data || null;
					state.snapshotAt = Date.now();
					cachePut('kpi:' + name, { at: state.snapshotAt, data: state.snapshot });
				});
		}).catch(function () { /* keep previous snapshot */ })
			.then(function () {
				state.snapshotPending = false;
				updateCardContent(true);
			});
	}

	function liveFor(name) {
		var row = state.live[name];
		if (!row) return null;
		if (Date.now() - state.liveAt > LIVE_TTL_MS) return null;
		return row;
	}

	function irrigationFor(name) {
		try {
			if (typeof window.TopoLive === 'undefined' || typeof window.TopoLive.getState !== 'function') return null;
			var all = window.TopoLive.getState();
			var irr = all && all.irrigation;
			return (irr && irr[name]) ? irr[name] : null;
		} catch (e) {
			return null;
		}
	}

	/** Merged view of one node: live values win over the case snapshot. */
	function metricsFor(name) {
		var snap = state.snapshot && state.snapshot.nodes ? state.snapshot.nodes[name] : null;
		var live = liveFor(name);
		var irr = irrigationFor(name);
		var q = snap ? snap.q : null;
		var qDesign = snap ? snap.qDesign : null;
		var wRatio = snap ? snap.wRatio : null;
		var wDelivered = snap ? snap.wDelivered : null;
		var wDemand = snap ? snap.wDemand : null;
		var wScope = snap ? snap.wScope : null;
		var wUnits = snap ? snap.wUnits : 0;
		var stageUp = snap ? snap.stageUp : null;
		var stageDown = snap ? snap.stageDown : null;
		var depthUp = null;
		var depthDown = null;
		var isLive = false;

		if (live) {
			isLive = true;
			if (live.q != null && isFinite(live.q)) q = Math.abs(live.q);
			if (live.z1 != null && isFinite(live.z1)) stageUp = live.z1;
			if (live.z2 != null && isFinite(live.z2)) stageDown = live.z2;
			if (live.h1 != null && isFinite(live.h1)) depthUp = live.h1;
			if (live.h2 != null && isFinite(live.h2)) depthDown = live.h2;
		}
		if (irr) {
			if (irr.ratio != null && isFinite(irr.ratio)) wRatio = irr.ratio;
			if (irr.volume != null && isFinite(irr.volume)) wDelivered = irr.volume;
			if (irr.target != null && isFinite(irr.target)) wDemand = irr.target;
		}

		return {
			q: q,
			qDesign: qDesign,
			qRatio: (q != null && qDesign != null && qDesign > 0) ? Math.abs(q) / qDesign : null,
			wRatio: wRatio,
			wDelivered: wDelivered,
			wDemand: wDemand,
			wScope: wScope,
			wUnits: wUnits,
			stageUp: stageUp,
			stageDown: stageDown,
			depthUp: depthUp,
			depthDown: depthDown,
			live: isLive
		};
	}

	/* ------------------------------------------------------------------- card */

	function ensureCard() {
		if (state.card) return state.card;
		var el = document.createElement('div');
		el.className = 'nv-node-card';
		el.setAttribute('role', 'dialog');
		el.innerHTML = '' +
			'<span class="nvc-accent"></span>' +
			'<div class="nvc-head">' +
			'<span class="nvc-dot"></span>' +
			'<span class="nvc-name"></span>' +
			'<span class="nvc-chip"></span>' +
			'<button type="button" class="nvc-x" title="关闭" hidden>×</button>' +
			'</div>' +
			'<div class="nvc-sep"></div>' +
			'<div class="nvc-ends" hidden></div>' +
			'<div class="nvc-metrics">' +
			'<div class="nvc-row" data-k="flow" style="--d:40ms">' +
			'<div class="nvc-line"><span class="nvc-k">流量 / 设计流量</span>' +
			'<span class="nvc-v"><b class="nvc-pct">—</b><i class="nvc-unit">%</i></span></div>' +
			'<div class="nvc-track"><i class="nvc-fill"></i></div>' +
			'<div class="nvc-sub"></div>' +
			'</div>' +
			'<div class="nvc-row" data-k="irr" style="--d:90ms">' +
			'<div class="nvc-line"><span class="nvc-k">已灌溉 / 需水量</span>' +
			'<span class="nvc-v"><b class="nvc-pct">—</b><i class="nvc-unit">%</i></span></div>' +
			'<div class="nvc-track"><i class="nvc-fill"></i></div>' +
			'<div class="nvc-sub"></div>' +
			'</div>' +
			'</div>' +
			'<div class="nvc-res-row" data-k="res">' +
			'<div class="nvc-line"><span class="nvc-k">结果 / 实测</span>' +
			'<span class="nvc-v"><b class="nvc-res-v">—</b><i class="nvc-res-unit"></i></span></div>' +
			'<div class="nvc-sub nvc-res-sub is-empty">选择结果文件…</div>' +
			'</div>' +
			'<div class="nvc-fold" data-fold="flow">' +
			'<button type="button" class="nvc-fold-h" aria-expanded="true"><span>流量</span><i class="nvc-fold-unit">m³/s</i></button>' +
			'<div class="nvc-chart nvc-chart-flow"></div>' +
			'</div>' +
			'<div class="nvc-fold nvc-fold-level" data-fold="level">' +
			'<button type="button" class="nvc-fold-h" aria-expanded="true"><span>水位</span><i class="nvc-fold-unit">m</i></button>' +
			'<div class="nvc-chart nvc-chart-level"></div>' +
			'</div>' +
			'<div class="nvc-foot"><span class="nvc-live"></span><span class="nvc-foot-text"></span></div>' +
			'<i class="nvc-resize" title="拖动调整大小"></i>';
		document.body.appendChild(el);
		state.card = el;
		state.cardRows = {
			name: el.querySelector('.nvc-name'),
			chip: el.querySelector('.nvc-chip'),
			dot: el.querySelector('.nvc-dot'),
			accent: el.querySelector('.nvc-accent'),
			flowPct: el.querySelector('[data-k="flow"] .nvc-pct'),
			flowFill: el.querySelector('[data-k="flow"] .nvc-fill'),
			flowSub: el.querySelector('[data-k="flow"] .nvc-sub'),
			irrK: el.querySelector('[data-k="irr"] .nvc-k'),
			irrPct: el.querySelector('[data-k="irr"] .nvc-pct'),
			irrFill: el.querySelector('[data-k="irr"] .nvc-fill'),
			irrSub: el.querySelector('[data-k="irr"] .nvc-sub'),
			foot: el.querySelector('.nvc-foot-text'),
			liveDot: el.querySelector('.nvc-live'),
			resK: el.querySelector('[data-k="res"] .nvc-k'),
			resVal: el.querySelector('[data-k="res"] .nvc-res-val, [data-k="res"] .nvc-res-v'),
			resUnit: el.querySelector('[data-k="res"] .nvc-res-unit'),
			resSub: el.querySelector('[data-k="res"] .nvc-sub'),
			ends: el.querySelector('.nvc-ends'),
			chart: el.querySelector('.nvc-chart'),
			close: el.querySelector('.nvc-x')
		};
		bindCardDrag(el);
		bindCardResize(el);
		bindFolds(el);
		bindChartLegend(el);
		return el;
	}

	function animateNumber(el, to) {
		if (!el) return;
		var target = (to === null || to === undefined) ? NaN : Number(to);
		var from = Number(el.__nvcFrom);
		if (!isFinite(from)) from = 0;
		el.__nvcFrom = target;
		if (!isFinite(target)) {
			el.textContent = '—';
			return;
		}
		var t0 = performance.now();
		var token = (el.__nvcToken || 0) + 1;
		el.__nvcToken = token;
		var dur = 380;
		function step(now) {
			if (el.__nvcToken !== token) return;
			var k = clamp((now - t0) / dur, 0, 1);
			var e = easeOutCubic(k);
			var v = from + (target - from) * e;
			el.textContent = String(Math.round(v));
			if (k < 1) requestAnimationFrame(step);
		}
		requestAnimationFrame(step);
	}

	function setFill(el, ratio, color) {
		if (!el) return;
		var r = (ratio === null || ratio === undefined || !isFinite(ratio)) ? 0 : clamp(ratio, 0, 1);
		el.style.background = color || '';
		el.style.width = (r * 100).toFixed(2) + '%';
	}

	function updateCardContent(force) {
		var now = performance.now();
		if (!state.open) return;
		if (!force && now - state.contentAt < CONTENT_REFRESH_MS) return;
		state.contentAt = now;

		var g = gObj();
		var graph = graphOf(g);
		if (!g || !graph || state.hoverId === null) return;
		var info = nodeInfo(g, graph, state.hoverId);
		if (!info) return;
		var m = metricsFor(info.name);
		ensureCard();

		var rows = state.cardRows;
		var kindText = KIND_TEXT[info.tag] || info.kind || '节点';
		ensureResultFileList(false);
		syncResultBar();

		state.card.classList.toggle('is-canal', !!info.isCanal);
		state.card.classList.add('has-chart');
		state.card.__nodeId = info.id;
		state.card.__info = info;
		if (rows.ends) {
			if (info.isCanal && (info.source || info.target)) {
				rows.ends.hidden = false;
				rows.ends.textContent = (info.canal ? info.canal + ' · ' : '') + (info.source || '—') + ' → ' + (info.target || '—');
			} else {
				rows.ends.hidden = true;
				rows.ends.textContent = '';
			}
		}
		if (state.card.__nvcName !== info.name) {
			state.card.__nvcName = info.name;
			rows.name.textContent = info.name;
			rows.name.title = info.name;
			rows.chip.textContent = kindText;
			rows.dot.style.background = info.accent;
			rows.dot.style.boxShadow = '0 0 10px ' + rgba(info.accent, 0.75);
			rows.chip.style.color = info.accent;
			rows.chip.style.background = rgba(info.accent, 0.13);
			rows.accent.style.background = 'linear-gradient(90deg,' + info.accent + ',transparent)';
			state.card.style.setProperty('--nvc-accent', info.accent);
			// reset bars so the fill animates from 0 on a fresh node
			rows.flowFill.style.width = '0%';
			rows.irrFill.style.width = '0%';
			requestAnimationFrame(function () {
				if (state.cardRows) applyBars(m, info);
			});
		} else {
			applyBars(m, info);
		}

		// numbers (count-up only when the value actually moves)
		var flowPct = (m.qRatio === null || !isFinite(m.qRatio)) ? null : m.qRatio * 100;
		var flowKey = flowPct === null ? 'x' : Math.round(flowPct);
		if (rows.flowPct.__nvcTarget !== flowKey) {
			rows.flowPct.__nvcTarget = flowKey;
			animateNumber(rows.flowPct, flowPct);
		}
		var irrPct = (m.wRatio === null || !isFinite(m.wRatio)) ? null : m.wRatio * 100;
		var irrKey = irrPct === null ? 'x' : Math.round(irrPct);
		if (rows.irrPct.__nvcTarget !== irrKey) {
			rows.irrPct.__nvcTarget = irrKey;
			animateNumber(rows.irrPct, irrPct);
		}

		// flow sub-line
		if (m.q === null && m.qDesign === null) {
			rows.flowSub.textContent = '无流量记录';
			rows.flowSub.classList.add('is-empty');
		} else {
			rows.flowSub.classList.remove('is-empty');
			var parts = [];
			parts.push('实测 ' + fmtFlow(m.q) + ' m³/s');
			parts.push('设计 ' + fmtFlow(m.qDesign) + ' m³/s');
			rows.flowSub.textContent = parts.join(' · ');
		}

		// irrigation sub-line
		rows.irrK.textContent = m.wScope === 'downstream' ? '已灌溉 / 下游需水' : '已灌溉 / 需水量';
		if (m.wRatio === null && m.wDelivered === null) {
			rows.irrSub.textContent = '该节点无配水任务';
			rows.irrSub.classList.add('is-empty');
			rows.irrSub.classList.remove('nvc-sub-wrap');
		} else if (m.wRatio === null) {
			rows.irrSub.classList.remove('is-empty');
			rows.irrSub.textContent = '已供 ' + fmtVolume(m.wDelivered) + ' · 无需求记录';
			rows.irrSub.classList.remove('nvc-sub-wrap');
		} else {
			rows.irrSub.classList.remove('is-empty');
			var s = [];
			if (m.wDelivered !== null && m.wDemand !== null) {
				var pair = fmtVolumePair(m.wDelivered, m.wDemand);
				s.push('已供 ' + pair[0]);
				s.push('需水 ' + pair[1]);
			} else if (m.wDelivered !== null) {
				s.push('已供 ' + fmtVolume(m.wDelivered));
			} else if (m.wDemand !== null) {
				s.push('需水 ' + fmtVolume(m.wDemand));
			} else {
				s.push('调度完成度 ' + Math.round(m.wRatio * 100) + '%');
			}
			if (m.wScope === 'downstream' && m.wUnits > 0) s.push('下游 ' + m.wUnits + ' 个配水单元');
			rows.irrSub.textContent = s.join(' · ');
			rows.irrSub.classList.toggle('nvc-sub-wrap', m.wScope === 'downstream');
		}

		// footer
		var when = state.snapshot && state.snapshot.time ? String(state.snapshot.time) : '';
		var bits = [];
		bits.push(m.live ? '实时仿真' : '案例记录');
		if (when) bits.push(when);
		if (info.canal) bits.push(info.canal);
		rows.foot.textContent = bits.join(' · ');
		rows.liveDot.classList.toggle('is-live', !!m.live);
		paintSchedule(state.card, info);
		if (!info.isCanal) paintLevel(state.card, info);
	}

	function applyBars(m, info) {
		var rows = state.cardRows;
		if (!rows) return;
		var fc = flowColor(m.qRatio);
		setFill(rows.flowFill, m.qRatio, fc ? 'linear-gradient(90deg,' + rgba(fc, 0.55) + ',' + fc + ')' : '');
		rows.flowPct.style.color = fc || '';
		var ic = irrColor(m.wRatio);
		setFill(rows.irrFill, m.wRatio, ic ? 'linear-gradient(90deg,' + rgba(ic, 0.5) + ',' + ic + ')' : '');
		rows.irrPct.style.color = ic || '';
		rows.flowFill.parentElement.classList.toggle('is-over', m.qRatio !== null && m.qRatio > 1.005);
		rows.irrFill.parentElement.classList.toggle('is-over', m.wRatio !== null && m.wRatio > 1.005);
		void info;
	}

	/* ------------------------------------------------------- schedule chart */

	function caseName() {
		try {
			return new URLSearchParams(location.search).get('data') || '';
		} catch (e) {
			return '';
		}
	}

	function selectedResultRel() {
		// 顶部拓扑页优先用标盘自己的选择（按案例记忆）
		if (state.resultRel) return state.resultRel;
		try {
			var saved = localStorage.getItem(RESULT_REL_KEY + caseName());
			if (saved) return String(saved).trim();
		} catch (e) { /* ignore */ }
		// 旧的优化调度窗口下拉（存在且非空时才用，兼容 3D 内嵌场景）
		var legacy = document.getElementById('optMilpResultFile');
		var legacyRel = legacy ? String(legacy.value || '').trim() : '';
		return legacyRel;
	}

	function baseName(rel) {
		return String(rel || '').replace(/^.*[\\/]/, '');
	}

	/** 结果文件 → 指标类型 + 来源标签（优化调度 / 边界重建·流量 / 边界重建·水深 / …）。 */
	function resultFileInfo(rel) {
		var name = baseName(rel);
		var relText = String(rel || '').replace(/\\/g, '/');
		if (/^opt_milp\//.test(relText)) {
			if (/action_td/i.test(name)) return { kind: 'flow', source: '优化调度·SLP' };
			return { kind: 'flow', source: '优化调度' };
		}
		if (/^depth|^level|^stage/i.test(name)) return { kind: 'level', source: '边界重建·水深' };
		if (/^flow_baseline/i.test(name)) return { kind: 'flow', source: '边界重建·流量' };
		if (/action_reconstruct|block_reconstruct|action_td_reconstruct/i.test(name)) return { kind: 'flow', source: '边界重建' };
		if (/command/i.test(name)) return { kind: 'flow', source: '重建·指令' };
		if (/^action/i.test(name)) return { kind: 'flow', source: '优化调度' };
		if (/reconstruct/i.test(name)) return { kind: 'flow', source: '边界重建' };
		return { kind: 'flow', source: '结果' };
	}

	function resultKind() {
		return resultFileInfo(selectedResultRel()).kind;
	}

	function setResultRel(rel) {
		state.resultRel = String(rel || '').trim();
		try {
			if (state.resultRel) localStorage.setItem(RESULT_REL_KEY + caseName(), state.resultRel);
			else localStorage.removeItem(RESULT_REL_KEY + caseName());
		} catch (e) { /* ignore */ }
		state.plan = null;
		state.planKey = '';
		state.planWait = null;
		syncResultBar();
		refreshPinnedCharts();
		updateCardContent(true);
	}

	function ensureSrcList() {
		if (document.getElementById('nvc-src-list')) return;
		var dl = document.createElement('datalist');
		dl.id = 'nvc-src-list';
		document.body.appendChild(dl);
	}

	/** 当前下拉候选（已按输入过滤，最多 40 条）。 */
	function filteredFiles(query) {
		var list = state.resultList || [];
		var q = String(query || '').trim().toLowerCase();
		if (!q) return list.slice(0, 40);
		var tokens = q.split(/\s+/).filter(Boolean);
		var out = [];
		for (var i = 0; i < list.length && out.length < 40; ++i) {
			var f = list[i];
			var hay = (String(f.rel) + ' ' + String(f.name || '') + ' ' + resultFileInfo(f.rel).source).toLowerCase();
			var ok = true;
			for (var k = 0; k < tokens.length; ++k) {
				if (hay.indexOf(tokens[k]) < 0) { ok = false; break; }
			}
			if (ok) out.push(f);
		}
		return out;
	}

	function fillResultOptions(files) {
		var dl = document.getElementById('nvc-src-list');
		if (!dl) return;
		dl.innerHTML = '';
		(files || []).forEach(function (f) {
			if (!f || !f.rel) return;
			var info = resultFileInfo(f.rel);
			var opt = document.createElement('option');
			opt.value = f.rel;
			opt.label = '[' + info.source + '] ' + (f.name || baseName(f.rel)) + (f.tag ? ' · ' + f.tag : '');
			dl.appendChild(opt);
		});
	}

	function ensureResultFileList(force) {
		var now = Date.now();
		if (!force && state.resultList && now - state.resultListAt < RESULT_LIST_TTL) {
			return Promise.resolve(state.resultList);
		}
		if (state.resultListWait) return state.resultListWait;
		var name = caseName();
		function listOf(dir) {
			return fetch('/api/schedule-files?case=' + encodeURIComponent(name) + '&dir=' + dir, { cache: 'no-store' })
				.then(function (r) { return r.json(); })
				.then(function (data) { return (data && data.files) || []; })
				.catch(function () { return []; });
		}
		state.resultListWait = Promise.all([listOf('result_opt'), listOf('opt_milp')])
			.then(function (arrs) {
				var out = [];
				var seen = Object.create(null);
				function push(f) {
					if (!f || !f.rel || seen[f.rel]) return;
					seen[f.rel] = true;
					out.push(f);
				}
				// 边界重建/重建结果（result_opt）
				(arrs[0] || []).forEach(function (f) {
					if (!f || !f.rel || /command/i.test(String(f.name || f.rel))) return;
					push(f);
				});
				// 优化调度 SLP 结果（opt_milp/action_*.csv）
				(arrs[1] || []).forEach(function (f) {
					if (!f || !f.rel) return;
					var rel = String(f.rel).replace(/\\/g, '/');
					if (!/^opt_milp\//.test(rel)) return;
					if (!/action/i.test(String(f.name || rel))) return;
					if (/duration|lbbd|meta|debug/i.test(String(f.name || rel))) return;
					push(f);
				});
				var allow = RESULT_ALLOWLIST.filter(function (rel) {
					return out.some(function (x) { return x.rel === rel; });
				});
				if (allow.length) {
					out = out.filter(function (x) { return allow.indexOf(x.rel) >= 0; });
				} else {
					out = out.slice(0, 6);
				}
				state.resultList = out;
				state.resultListAt = Date.now();
				fillResultOptions(out);
				return out;
			})
			.catch(function () { return []; })
			.then(function (files) {
				state.resultListWait = null;
				return files;
			});
		return state.resultListWait;
	}

	/** 左下角全局「节点标盘方案」选择条：一处选择，所有节点卡片统一更新。 */
	var resultBar = null;
	function ensureResultBar() {
		ensureSrcList();
		if (resultBar && document.body.contains(resultBar)) return resultBar;
		resultBar = document.createElement('div');
		resultBar.id = 'ocisNodeResultBar';
		resultBar.innerHTML = '' +
			'<span class="onr-k">节点标盘方案</span>' +
			'<input class="onr-i" type="text" placeholder="自动（最新结果）" spellcheck="false" autocomplete="off" aria-haspopup="listbox" aria-expanded="false"' +
			' title="选择节点标盘统一显示的结果文件：可输入关键字模糊筛选（优化调度 action_* / 边界重建 action_reconstruct_*、depth_* 等）">' +
			'<button type="button" class="onr-auto" title="自动：使用 result_opt 里最新的结果文件">自动</button>';
		document.body.appendChild(resultBar);
		var input = resultBar.querySelector('.onr-i');
		var autoBtn = resultBar.querySelector('.onr-auto');
		var menu = document.createElement('div');
		menu.className = 'onr-menu';
		menu.hidden = true;
		resultBar.appendChild(menu);
		var activeIdx = -1;
		var timer = 0;

		function closeMenu() { menu.hidden = true; activeIdx = -1; input.setAttribute('aria-expanded', 'false'); }
		function choose(rel) {
			input.value = rel || '';
			closeMenu();
			setResultRel(rel || '');
		}
		function renderMenu() {
			var files = filteredFiles(input.value);
			menu.innerHTML = '';
			if (!files.length) {
				var empty = document.createElement('div');
				empty.className = 'onr-item is-empty';
				empty.textContent = state.resultList ? '没有匹配的结果文件' : '正在读取结果文件…';
				menu.appendChild(empty);
				menu.hidden = false;
				input.setAttribute('aria-expanded', 'true');
				return;
			}
			var frag = document.createDocumentFragment();
			var auto = document.createElement('button');
			auto.type = 'button';
			auto.className = 'onr-item is-auto';
			auto.textContent = '自动（最新结果）';
			auto.addEventListener('mousedown', function (ev) { ev.preventDefault(); choose(''); });
			frag.appendChild(auto);
			files.forEach(function (file) {
				var b = document.createElement('button');
				b.type = 'button';
				b.className = 'onr-item';
				var info = resultFileInfo(file.rel);
				var tag = document.createElement('span');
				tag.className = 'onr-tag';
				tag.textContent = info.source;
				var name = document.createElement('span');
				name.className = 'onr-name';
				name.textContent = file.name || baseName(file.rel);
				b.appendChild(tag);
				b.appendChild(name);
				b.title = file.rel;
				b.addEventListener('mousedown', function (ev) { ev.preventDefault(); choose(file.rel); });
				frag.appendChild(b);
			});
			menu.appendChild(frag);
			menu.hidden = false;
			input.setAttribute('aria-expanded', 'true');
			activeIdx = -1;
		}
		function moveActive(delta) {
			var items = menu.querySelectorAll('.onr-item:not(.is-empty)');
			if (!items.length) return;
			activeIdx = (activeIdx + delta + items.length) % items.length;
			for (var i = 0; i < items.length; ++i) items[i].classList.toggle('is-active', i === activeIdx);
			items[activeIdx].scrollIntoView({ block: 'nearest' });
		}
		input.addEventListener('focus', function () {
			renderMenu();
			ensureResultFileList(true).then(function () { if (!menu.hidden) renderMenu(); });
		});
		input.addEventListener('click', function () {
			if (menu.hidden) {
				renderMenu();
				ensureResultFileList(true).then(function () { if (!menu.hidden) renderMenu(); });
			}
		});
		input.addEventListener('input', function () {
			if (timer) clearTimeout(timer);
			timer = setTimeout(function () {
				ensureResultFileList(false).then(renderMenu);
			}, 80);
		});
		input.addEventListener('keydown', function (ev) {
			if (ev.key === 'ArrowDown') { ev.preventDefault(); if (menu.hidden) renderMenu(); else moveActive(1); }
			else if (ev.key === 'ArrowUp') { ev.preventDefault(); if (menu.hidden) renderMenu(); else moveActive(-1); }
			else if (ev.key === 'Enter') {
				ev.preventDefault();
				var items = menu.querySelectorAll('.onr-item:not(.is-empty)');
				if (!menu.hidden && activeIdx >= 0 && items[activeIdx]) {
					var rel = items[activeIdx].classList.contains('is-auto') ? ''
						: (items[activeIdx].title || '');
					choose(rel);
				} else { choose(input.value); }
			} else if (ev.key === 'Escape') { ev.preventDefault(); closeMenu(); }
		});
		input.addEventListener('blur', function () { setTimeout(closeMenu, 120); });
		input.addEventListener('change', function () {
			if (menu.hidden) setResultRel(input.value);
		});
		autoBtn.addEventListener('click', function (ev) {
			ev.stopPropagation();
			input.value = '';
			setResultRel('');
		});
		syncResultBar();
		return resultBar;
	}

	function syncResultBar() {
		if (!resultBar) return;
		var input = resultBar.querySelector('.onr-i');
		if (!input) return;
		var cur = selectedResultRel();
		if (document.activeElement !== input && input.value !== cur) input.value = cur;
		var info = resultFileInfo(cur || '');
		input.title = cur
			? '当前方案：' + cur + '（' + info.source + '，输入可模糊筛选）'
			: '自动：使用 result_opt 里最新结果；输入关键字可切换（优化调度 / 边界重建）';
	}

	/* ---------- 实测数据（节点 → 观测站 → 流量/水位过程） ---------- */
	function ensureObsQualityMap() {
		if (state.obsMap) return Promise.resolve(state.obsMap);
		if (state.obsMapWait) return state.obsMapWait;
		state.obsMapWait = fetch('/api/obs-quality?case=' + encodeURIComponent(caseName()), { cache: 'no-store' })
			.then(function (r) { return r.json(); })
			.then(function (data) {
				var map = Object.create(null);
				((data && data.items) || []).forEach(function (it) {
					if (it && it.node && it.stationId) map[String(it.node).trim()] = it;
				});
				if (Object.keys(map).length) state.obsMap = map;
				state.obsMapWait = null;
				return map;
			})
			.catch(function () { state.obsMapWait = null; return Object.create(null); });
		return state.obsMapWait;
	}

	function fmtLocal(ms) {
		var d = new Date(Number(ms));
		if (!isFinite(d.getTime())) return '';
		function p2(n) { return (n < 10 ? '0' : '') + n; }
		return d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' +
			p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds());
	}

	/** 结果文件的绝对起点（ms）：t0 是 ISO 起始时刻，times 是相对它的秒偏移。 */
	function planBaseMs(plan) {
		if (!plan) return null;
		var t0 = Date.parse(String(plan.t0 || ''));
		if (isFinite(t0)) return t0;
		var labels = plan.timeLabels || [];
		if (labels.length) {
			var p = Date.parse(String(labels[0]));
			if (isFinite(p)) return p;
		}
		return null;
	}

	function planAbsTimes(plan) {
		var times = ((plan && plan.times) || []).map(Number);
		var base = planBaseMs(plan);
		if (base == null) return times;
		return times.map(function (t) { return base + t * 1000; });
	}

	/** 结果文件时间范围（ms）；没有就用默认调度窗口。 */
	function planRange(plan) {
		var abs = planAbsTimes(plan);
		if (abs.length < 2) return null;
		var a = abs[0];
		var b = abs[abs.length - 1];
		if (!isFinite(a) || !isFinite(b) || b <= a) return null;
		return { startMs: a, endMs: b };
	}

	function loadObsSeries(name, plan) {
		var w = readObsWindow();
		var range = planRange(plan);
		var key = caseName() + '|' + name + '|' + (range ? ('plan' + range.startMs + '-' + range.endMs) : (w.start + '|' + w.hours));
		if (state.obsSeries[key]) return Promise.resolve(state.obsSeries[key]);
		if (state.obsSeriesWait[key]) return state.obsSeriesWait[key];
		var p = ensureObsQualityMap().then(function (map) {
			var item = map[String(name || '').trim()];
			if (!item || !item.stationId) return null;
			return ensureObsWindow().then(function (win) {
				var startMs = range ? range.startMs : parseLocalMs(win.start);
				var endMs = range ? range.endMs : (startMs != null ? startMs + Number(win.hours) * 3600000 : null);
				var q = '/api/obs-quality/series?case=' + encodeURIComponent(caseName()) +
					'&station_id=' + encodeURIComponent(item.stationId);
				if (startMs != null) {
					q += '&start=' + encodeURIComponent(fmtLocal(startMs)) +
						'&end=' + encodeURIComponent(fmtLocal(endMs));
				}
				return fetch(q, { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (body) {
					if (!body || body.ok === false) return null;
					var out = { flow: null, level: null };
					(body.series || []).forEach(function (s) {
						if (!s || !s.points || !s.points.length) return;
						if (s.metric === 'flow') out.flow = s.points;
						else if (s.metric === 'level_up' && !out.level) out.level = s.points;
					});
					return out;
				});
			});
		}).catch(function () { return null; });
		state.obsSeriesWait[key] = p;
		p.then(function (val) {
			state.obsSeries[key] = val;
			delete state.obsSeriesWait[key];
		});
		return p;
	}

	function paintResultRow(card, info, plan) {
		if (!card || !info || info.isCanal) return;
		var rows = state.cardRows;
		if (!rows || !rows.resVal) return;
		var rel = selectedResultRel();
		var sig = String(info.id) + '|' + rel;
		if (card.__resSig === sig && card.__resReady) return;
		card.__resSig = sig;
		card.__resReady = false;
		var token = (card.__resToken || 0) + 1;
		card.__resToken = token;
		var effRel = (plan && plan.__file) || rel;
		var fileInfo = resultFileInfo(effRel);
		var kind = fileInfo.kind;
		var source = fileInfo.source;
		loadObsSeries(info.name, plan).then(function (obs) {
			if (card.__resToken !== token) return;
			card.__resReady = true;
			function meanOf(list, pick) {
				if (!list || !list.length) return null;
				var sum = 0;
				var n = 0;
				for (var k = 0; k < list.length; ++k) {
					var v = pick(list[k]);
					if (v != null && isFinite(Number(v))) { sum += Number(v); n += 1; }
				}
				return n ? sum / n : null;
			}
			var col = plan ? columnSeries(plan, info.name) : null;
			var resultVal = meanOf(col, function (v) { return v; });
			var list = obs ? (kind === 'level' ? obs.level : obs.flow) : null;
			var measured = meanOf(list, function (p) { return p && p[1]; });
			var unit = kind === 'level' ? 'm' : 'm³/s';
			rows.resK.textContent = kind === 'level' ? '结果水位 / 实测均值' : '结果流量 / 实测均值';
			rows.resUnit.textContent = resultVal == null ? '' : unit;
			rows.resVal.textContent = resultVal == null ? '—' :
				(kind === 'level' ? fmtStage(resultVal) : fmtFlow(resultVal));
			var bits = [];
			bits.push('实测 ' + (measured == null ? '—' :
				(kind === 'level' ? fmtStage(measured) : fmtFlow(measured)) + ' ' + unit));
			if (resultVal != null && measured != null) {
				var diff = Math.round((resultVal - measured) * 100) / 100;
				bits.push('差 ' + (diff >= 0 ? '+' : '') + diff);
			}
			bits.push('[' + source + '] ' + (rel ? baseName(rel) : '自动最新'));
			rows.resSub.textContent = bits.join(' · ');
			rows.resSub.classList.remove('is-empty');
		});
	}

	function cacheDb() {
		return new Promise(function (resolve, reject) {
			if (!window.indexedDB) { reject(new Error('no idb')); return; }
			var req = window.indexedDB.open('ocis-topo-cache', 1);
			req.onupgradeneeded = function () {
				var db = req.result;
				if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
			};
			req.onsuccess = function () { resolve(req.result); };
			req.onerror = function () { reject(req.error); };
		});
	}

	function cacheGet(key) {
		return cacheDb().then(function (db) {
			return new Promise(function (resolve) {
				var tx = db.transaction('kv', 'readonly');
				var q = tx.objectStore('kv').get(key);
				q.onsuccess = function () { resolve(q.result || null); };
				q.onerror = function () { resolve(null); };
			});
		}).catch(function () { return null; });
	}

	function cachePut(key, value) {
		return cacheDb().then(function (db) {
			return new Promise(function (resolve) {
				var tx = db.transaction('kv', 'readwrite');
				tx.objectStore('kv').put(value, key);
				tx.oncomplete = function () { resolve(true); };
				tx.onerror = function () { resolve(false); };
			});
		}).catch(function () { return false; });
	}

	function loadPlan() {
		var name = caseName();
		var rel = selectedResultRel();
		var key = name + '|' + rel;
		if (state.plan && state.planKey === key && rel) return Promise.resolve(state.plan);
		if (state.planWait && state.planWait.key === key) return state.planWait.promise;
		var promise = Promise.resolve().then(function () {
			if (rel) return rel;
			return fetch('/api/schedule-files?case=' + encodeURIComponent(name) + '&dir=result_opt', { cache: 'no-store' })
				.then(function (r) { return r.json(); })
				.then(function (body) {
					var files = body && body.files ? body.files : [];
					return files.length ? String(files[0].rel || '') : '';
				});
		}).then(function (file) {
			if (!file) return null;
			var fileKey = name + '|' + file;
			if (state.plan && state.planKey === fileKey) return state.plan;
			return cacheGet('plan:' + fileKey).then(function (cached) {
				if (cached && cached.series) {
					cached.__file = file;
					state.plan = cached;
					state.planKey = fileKey;
					return cached;
				}
				return fetch('/api/schedule-plan?case=' + encodeURIComponent(name) + '&file=' + encodeURIComponent(file), { cache: 'no-store' })
					.then(function (r) { return r.json(); })
					.then(function (plan) {
						if (!plan || !plan.series) return null;
						plan.__file = file;
						state.plan = plan;
						state.planKey = fileKey;
						cachePut('plan:' + fileKey, {
							times: plan.times,
							timeLabels: plan.timeLabels,
							columns: plan.columns,
							series: plan.series,
							__file: file
						});
						return plan;
					});
			});
		}).catch(function () { return null; });
		state.planWait = { key: key, promise: promise };
		return promise;
	}

	function columnSeries(plan, name) {
		if (!plan || !plan.series || !name) return null;
		var series = plan.series[name];
		if (series) return series;
		var cols = plan.columns || [];
		for (var i = 0; i < cols.length; i++) {
			if (String(cols[i]) === name) return plan.series[cols[i]] || null;
		}
		return null;
	}

	function lateralNames(sourceName, targetName) {
		var g = gObj();
		var graph = graphOf(g);
		if (!graph || !sourceName) return [];
		var src = null;
		graph.activeNodeIds().forEach(function (id) {
			if (src) return;
			var n = graph.getNode(id);
			var p = n && n.properties;
			if (p && String(p.name || '') === sourceName) src = n;
		});
		if (!src) return [];
		var names = [];
		var seen = Object.create(null);
		graph.activeEdgeIds().forEach(function (eid) {
			var e = graph.getEdge(eid);
			if (!e || String(e.tag || '') !== 'direct') return;
			var other = null;
			if (e.source === src.id) other = e.target;
			else if (e.target === src.id) other = e.source;
			if (other == null) return;
			var n = graph.getNode(other);
			var p = n && n.properties || {};
			var nm = String(p.name || '').trim();
			if (!nm || nm === targetName || seen[nm]) return;
			if (p.kind === '渠段' || /^渠段/.test(nm)) return;
			if (String(p.type || '') !== '2') return;
			seen[nm] = true;
			names.push(nm);
		});
		return names;
	}

	function addSeries(a, b) {
		var n = Math.max(a ? a.length : 0, b ? b.length : 0);
		var out = [];
		for (var i = 0; i < n; i++) {
			var x = a && isFinite(Number(a[i])) ? Number(a[i]) : 0;
			var y = b && isFinite(Number(b[i])) ? Number(b[i]) : 0;
			out.push(x + y);
		}
		return out;
	}

	function axisLabels(plan) {
		var labels = plan.timeLabels || plan.labels || [];
		if (labels.length) return labels.map(function (s) { return String(s).slice(0, 16); });
		return (plan.times || []).map(function (t) { return String(Math.round(Number(t) / 3600)) + 'h'; });
	}

	function stepSeconds(plan) {
		var times = plan.times || [];
		var dt = [];
		var i;
		for (i = 0; i < times.length; i++) {
			var a = Number(times[i]);
			var b = Number(times[i + 1]);
			var d = (isFinite(a) && isFinite(b)) ? (b - a) : NaN;
			if (!(d > 0)) d = dt.length ? dt[dt.length - 1] : 86400;
			dt.push(d);
		}
		return dt;
	}

	function chartText() {
		return document.body.classList.contains('dark') ? '#d5d5e2' : '#3a3d4d';
	}

	function fontScale() {
		var n = Number(document.documentElement.style.getPropertyValue('--nvc-scale'));
		if (!isFinite(n) || n <= 0) n = 1;
		return n;
	}

	function scaleOptionFonts(option) {
		var s = fontScale();
		if (s === 1 || !option) return option;
		function walk(node) {
			if (!node || typeof node !== 'object') return;
			if (Array.isArray(node)) {
				node.forEach(walk);
				return;
			}
			Object.keys(node).forEach(function (k) {
				if (k === 'fontSize' && typeof node[k] === 'number') node[k] = Math.round(node[k] * s * 10) / 10;
				else walk(node[k]);
			});
		}
		walk(option);
		return option;
	}

	var LEGEND_COLORS = ['#5470c6', '#91cc75', '#fac858', '#ee6666', '#73c0de', '#3ba272', '#fc8452', '#9a60b4', '#ea7ccc'];

	function escHtml(s) {
		return String(s == null ? '' : s)
			.replace(/&/g, '&amp;')
			.replace(/</g, '&lt;')
			.replace(/>/g, '&gt;')
			.replace(/"/g, '&quot;');
	}

	function legendMeta(option) {
		var list = [];
		(option && option.series || []).forEach(function (s) {
			if (!s || !s.name) return;
			var i = list.length;
			list.push({
				name: String(s.name),
				color: (s.itemStyle && s.itemStyle.color) || (s.lineStyle && s.lineStyle.color) || LEGEND_COLORS[i % LEGEND_COLORS.length],
				dashed: !!(s.lineStyle && s.lineStyle.type === 'dashed')
			});
		});
		return list;
	}

	function renderChartLegend(dom, items) {
		var host = dom.previousElementSibling;
		if (!host || !host.classList || !host.classList.contains('nvc-chart-legend')) {
			host = document.createElement('div');
			host.className = 'nvc-chart-legend is-folded';
			dom.parentNode.insertBefore(host, dom);
		}
		if (!items.length) {
			host.hidden = true;
			host.innerHTML = '';
			return;
		}
		host.hidden = false;
		if (items.length <= 4) host.classList.add('is-folded');
		var folded = host.classList.contains('is-folded');
		host.innerHTML = items.map(function (item) {
			return '<button type="button" class="nvc-leg-item" data-name="' + escHtml(item.name) + '">' +
				'<i class="' + (item.dashed ? 'is-dashed' : '') + '" style="color:' + escHtml(item.color) + '"></i>' +
				'<span>' + escHtml(item.name) + '</span></button>';
		}).join('') +
			'<button type="button" class="nvc-leg-more"' + (items.length > 4 ? '' : ' hidden') + '>' +
			(folded ? '展开' : '收起') + '</button>';
	}

	function bindChartLegend(card) {
		card.addEventListener('click', function (ev) {
			var more = ev.target && ev.target.closest && ev.target.closest('.nvc-leg-more');
			if (more && card.contains(more)) {
				ev.preventDefault();
				ev.stopPropagation();
				var host = more.parentElement;
				var folded = host.classList.toggle('is-folded');
				more.textContent = folded ? '展开' : '收起';
				if (card === state.card && state.geom) placeCard(state.geom);
				return;
			}
			var item = ev.target && ev.target.closest && ev.target.closest('.nvc-leg-item');
			if (!item || !card.contains(item)) return;
			ev.preventDefault();
			ev.stopPropagation();
			var fold = item.closest('.nvc-fold');
			var dom = fold && fold.querySelector('.nvc-chart');
			var chart = dom && window.echarts && window.echarts.getInstanceByDom(dom);
			var name = item.getAttribute('data-name');
			if (chart && name) chart.dispatchAction({ type: 'legendToggleSelect', name: name });
			item.classList.toggle('is-off');
		});
	}

	function drawChart(card, option, slot) {
		var dom = card.querySelector(slot || '.nvc-chart-flow');
		if (!dom) return;
		if (!window.echarts) {
			dom.textContent = '图表组件未加载';
			return;
		}
		var chart = window.echarts.getInstanceByDom(dom);
		if (!chart) chart = window.echarts.init(dom);
		var items = legendMeta(option);
		if (items.length) option.legend = { show: false, data: items.map(function (item) { return item.name; }) };
		scaleOptionFonts(option);
		chart.setOption(option, true);
		renderChartLegend(dom, items);
		if (slot === '.nvc-chart-level') card.__levelChart = chart;
		else card.__chart = chart;
	}

	function emptyChart(card, text, slot) {
		drawChart(card, {
			title: { text: text, left: 'center', top: 'middle', textStyle: { fontSize: 12, fontWeight: 500, color: chartText() } }
		}, slot);
	}

	function yAxis(unit) {
		return {
			type: 'value',
			name: unit,
			nameLocation: 'end',
			nameGap: 8,
			nameTextStyle: { fontSize: 10, color: chartText() },
			axisLabel: { fontSize: 9, color: chartText() },
			splitLine: { lineStyle: { opacity: 0.15 } }
		};
	}

	function paintSchedule(card, info) {
		if (!card || !info) return;
		var sig = String(info.id) + '|' + selectedResultRel();
		if (card.__chartSig === sig && card.__chartReady) return;
		card.__chartSig = sig;
		card.__chartReady = false;
		var token = (card.__chartToken || 0) + 1;
		card.__chartToken = token;
		loadPlan().then(function (plan) {
			if (card.__chartToken !== token) return;
			card.__chartReady = true;
			if (!plan) {
				emptyChart(card, '暂无调度结果', '.nvc-chart-flow');
				return;
			}
			var labels = axisLabels(plan);
			if (info.isCanal) paintCanalChart(card, info, plan, labels);
			else paintGateChart(card, info, plan, labels);
			if (!info.isCanal) paintResultRow(card, info, plan);
			if (card.__chart) card.__chart.resize();
			if (card === state.card && state.geom) placeCard(state.geom);
		});
	}

	function paintGateChart(card, info, plan, labels) {
		var token = card.__chartToken;
		var kind = resultFileInfo((plan && plan.__file) || selectedResultRel()).kind;
		var unitEl = card.querySelector('[data-fold="flow"] .nvc-fold-unit');
		if (unitEl) unitEl.textContent = 'm³/s';
		var times = planAbsTimes(plan);
		var q = plan ? columnSeries(plan, info.name) : null;
		loadObsSeries(info.name, plan).then(function (obs) {
			if (card.__chartToken !== token) return;
			var series = [];
			if (q && kind === 'flow' && times.length) {
				var pts = [];
				for (var i = 0; i < Math.min(times.length, q.length); ++i) {
					if (isFinite(Number(q[i]))) pts.push([times[i], Number(q[i])]);
				}
				if (pts.length) {
					series.push({ name: '结果流量', type: 'line', showSymbol: false, data: pts, lineStyle: { width: 1.7, color: '#5470c6' } });
				}
			}
			if (obs && obs.flow && obs.flow.length) {
				series.push({ name: '实测流量', type: 'line', showSymbol: false, data: obs.flow, lineStyle: { width: 1.4, color: '#f59e0b' } });
			}
			if (!series.length) {
				emptyChart(card, kind === 'level' ? '所选文件是水位结果，见下方「水位」' : '结果与实测都没有该节点流量', '.nvc-chart-flow');
				return;
			}
			drawChart(card, {
				grid: { left: 46, right: 12, top: 16, bottom: 22 },
				tooltip: { trigger: 'axis', valueFormatter: function (v) { return v == null ? '—' : v + ' m³/s'; } },
				xAxis: { type: 'time', axisLabel: { fontSize: 9, color: chartText(), hideOverlap: true } },
				yAxis: yAxis('m³/s'),
				series: series
			}, '.nvc-chart-flow');
			if (card.__chart) card.__chart.resize();
			if (card === state.card && state.geom) placeCard(state.geom);
		});
	}

	function readObsWindow() {
		var startEl = document.getElementById('optMilpStartTime');
		var hoursEl = document.getElementById('optMilpObsHours');
		var hours = hoursEl ? Number(hoursEl.value) : 24;
		if (!isFinite(hours) || hours <= 0) hours = 24;
		if (hours > 24000) hours = 24000;
		return {
			start: startEl ? String(startEl.value || '').trim() : '',
			hours: hours
		};
	}

	function ensureObsWindow() {
		var win = readObsWindow();
		if (win.start) return Promise.resolve(win);
		if (state.obsWindowWait) return state.obsWindowWait;
		var name = caseName();
		state.obsWindowWait = fetch('/api/opt-milp/algorithms?case=' + encodeURIComponent(name), { cache: 'no-store' })
			.then(function (r) { return r.json(); })
			.then(function (data) {
				var start = data && data.time && data.time.start_time ? String(data.time.start_time) : '';
				var el = document.getElementById('optMilpStartTime');
				if (el && !String(el.value || '').trim() && start) el.value = start;
				state.obsWindowWait = null;
				return readObsWindow();
			})
			.catch(function () {
				state.obsWindowWait = null;
				return readObsWindow();
			});
		return state.obsWindowWait;
	}

	function parseLocalMs(text) {
		var t = Date.parse(String(text || '').trim().replace(/-/g, '/'));
		return isFinite(t) ? t : null;
	}

	function loadLevel(name, range) {
		return ensureObsWindow().then(function (win) {
			var startMs = range && isFinite(range.startMs) ? range.startMs : parseLocalMs(win.start);
			var endMs = range && isFinite(range.endMs) ? range.endMs : (startMs != null ? startMs + Number(win.hours) * 3600000 : null);
			if (startMs == null) return { missing: '未设置调度开始时间' };
			var key = 'level:' + caseName() + '|' + name + '|' + fmtLocal(startMs) + '|' + fmtLocal(endMs);
			return cacheGet(key).then(function (cached) {
				if (cached && cached.series) return cached;
				var hours = Math.max(1, Math.round((endMs - startMs) / 3600000));
				var q = '/api/obs/preview?case=' + encodeURIComponent(caseName()) +
					'&start=' + encodeURIComponent(fmtLocal(startMs)) +
					'&hours=' + encodeURIComponent(String(hours)) +
					'&station=' + encodeURIComponent(name);
				return fetch(q, { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (body) {
					if (!body || body.ok === false) return { missing: (body && body.error) || '实测水位获取失败', start: win.start, hours: win.hours };
					var kept = (body.series || []).filter(function (s) {
						return s && (s.metric === 'level_up' || s.metric === 'level_down' || s.metric === 'depth_m');
					});
					var labelCount = {};
					kept.forEach(function (s) {
						var lab = s.label || s.metric;
						labelCount[lab] = (labelCount[lab] || 0) + 1;
					});
					var pack = {
						start: body.start || fmtLocal(startMs),
						end: body.end || fmtLocal(endMs),
						hours: body.hours || hours,
						series: kept.map(function (s) {
							var lab = s.label || s.metric;
							return {
								metric: s.metric,
								label: labelCount[lab] > 1 && s.station ? (s.station + ' ' + lab) : lab,
								points: s.points || []
							};
						})
					};
					cachePut(key, pack);
					return pack;
				});
			});
		}).catch(function () { return { missing: '实测水位获取失败' }; });
	}

	function paintLevel(card, info) {
		if (!card || !info || info.isCanal) return;
		var win = readObsWindow();
		var sig = String(info.id) + '|' + win.start + '|' + win.hours + '|' + selectedResultRel();
		if (card.__levelSig === sig && card.__levelReady) return;
		card.__levelSig = sig;
		card.__levelReady = false;
		var token = (card.__levelToken || 0) + 1;
		card.__levelToken = token;
		loadPlan().then(function (plan) {
			var lvRange = planRange(plan);
			return Promise.all([
				loadObsSeries(info.name, plan),
				loadLevel(info.name, lvRange),
				Promise.resolve(plan)
			]).then(function (arr) {
			var obs = arr[0];
			var pack = arr[1];
			var plan = arr[2];
			if (card.__levelToken !== token) return;
			card.__levelReady = true;
			var kind = resultFileInfo((plan && plan.__file) || selectedResultRel()).kind;
			var xMin = pack && parseLocalMs(pack.start);
			var xMax = pack && parseLocalMs(pack.end);
			var series = [];
			var unitEl = card.querySelector('[data-fold="level"] .nvc-fold-unit');
			if (unitEl) unitEl.textContent = 'm';
			if (plan && kind === 'level') {
				var depth = columnSeries(plan, info.name);
				var times = planAbsTimes(plan);
				if (depth && times.length) {
					var pts = [];
					for (var i = 0; i < Math.min(times.length, depth.length); ++i) {
						if (isFinite(Number(depth[i]))) pts.push([times[i], Number(depth[i])]);
					}
					if (pts.length) {
						series.push({ name: '结果水深', type: 'line', showSymbol: false, data: pts, lineStyle: { width: 1.7, color: '#5470c6' } });
						if (xMin == null) xMin = pts[0][0];
						if (xMax == null) xMax = pts[pts.length - 1][0];
					}
				}
			}
			var list = (pack && pack.series) || [];
			if (obs && obs.level && obs.level.length) {
				series.push({
					name: '实测 闸前水深',
					type: 'line',
					showSymbol: false,
					data: obs.level,
					lineStyle: { width: 1.4, color: '#ee6666' }
				});
			} else {
				list.forEach(function (s) {
					series.push({
						name: '实测 ' + (s.label || '水位'),
						type: 'line',
						showSymbol: false,
						data: s.points,
						lineStyle: { width: 1.4, color: s.metric === 'level_down' ? '#f59e0b' : '#ee6666', type: s.metric === 'level_down' ? 'dashed' : 'solid' }
					});
				});
			}
			if (!series.length) {
				drawChart(card, {
					title: {
						text: (pack && pack.missing) || (kind === 'level' ? '该时段无水位数据' : '该时段无实测水位'),
						left: 'center', top: 'middle',
						textStyle: { fontSize: 12, fontWeight: 500, color: chartText() }
					},
					xAxis: { type: 'time', min: xMin || undefined, max: xMax || undefined, axisLabel: { show: false } },
					yAxis: yAxis('m'),
					series: []
				}, '.nvc-chart-level');
				return;
			}
			drawChart(card, {
				grid: { left: 42, right: 12, top: 16, bottom: 22 },
				tooltip: { trigger: 'axis', valueFormatter: function (v) { return v == null ? '—' : v + ' m'; } },
				xAxis: {
					type: 'time',
					min: xMin || undefined,
					max: xMax || undefined,
					axisLabel: { fontSize: 9, color: chartText(), hideOverlap: true }
				},
				yAxis: yAxis('m'),
				series: series
			}, '.nvc-chart-level');
			if (card.__levelChart) card.__levelChart.resize();
			if (card === state.card && state.geom) placeCard(state.geom);
			});
		});
	}

	function paintCanalChart(card, info, plan, labels) {
		var unit = card.querySelector('[data-fold="flow"] .nvc-fold-unit');
		if (unit) unit.textContent = 'm³/s · m³';
		var qin = columnSeries(plan, info.source);
		var qDown = columnSeries(plan, info.target);
		if (!qin && !qDown) {
			emptyChart(card, '结果里没有该渠段上下游流量', '.nvc-chart-flow');
			return;
		}
		var qout = qDown ? qDown.slice() : [];
		lateralNames(info.source, info.target).forEach(function (nm) {
			var lat = columnSeries(plan, nm);
			if (lat) qout = addSeries(qout, lat);
		});
		var dt = stepSeconds(plan);
		var dV = [];
		var bal = [];
		var acc = 0;
		var n = labels.length;
		for (var i = 0; i < n; i++) {
			var inn = qin && isFinite(Number(qin[i])) ? Number(qin[i]) : 0;
			var out = qout && isFinite(Number(qout[i])) ? Number(qout[i]) : 0;
			var step = (inn - out) * (dt[i] || 0);
			dV.push(Math.round(step * 10) / 10);
			acc += step;
			bal.push(Math.round(acc * 10) / 10);
		}
		drawChart(card, {
			grid: { left: 46, right: 46, top: 16, bottom: 22 },
			tooltip: { trigger: 'axis' },
			xAxis: { type: 'category', data: labels, axisLabel: { fontSize: 9, color: chartText(), hideOverlap: true } },
			yAxis: [
				yAxis('m³/s'),
				{ type: 'value', name: 'm³', nameLocation: 'end', nameGap: 8, nameTextStyle: { fontSize: 10, color: chartText() }, axisLabel: { fontSize: 9, color: chartText() }, splitLine: { show: false } }
			],
			series: [
				{ name: '入流', type: 'line', showSymbol: false, yAxisIndex: 0, data: qin || [], lineStyle: { width: 1.6 } },
				{ name: '出流', type: 'line', showSymbol: false, yAxisIndex: 0, data: qout, lineStyle: { width: 1.6 } },
				{ name: '蓄量变化', type: 'line', showSymbol: false, yAxisIndex: 1, data: dV, lineStyle: { width: 1.4 } },
				{ name: '水量平衡', type: 'line', showSymbol: false, yAxisIndex: 1, data: bal, lineStyle: { width: 1.4 } }
			]
		});
	}

	function isPinned(id) {
		for (var i = 0; i < state.pinned.length; i++) {
			if (state.pinned[i].__nodeId === id) return true;
		}
		return false;
	}

	function pinCard(card) {
		if (!card || card.__pinned) return;
		card.__pinned = true;
		card.classList.add('is-pinned', 'is-open');
		var close = card.querySelector('.nvc-x');
		if (close) close.hidden = false;
		if (state.card === card) {
			state.card = null;
			state.cardRows = null;
			state.hoverId = null;
			state.open = false;
		}
		state.pinned.push(card);
	}

	function dismissCard(card) {
		if (!card) return;
		if (card.__chart && typeof card.__chart.dispose === 'function') card.__chart.dispose();
		if (card.__levelChart && typeof card.__levelChart.dispose === 'function') card.__levelChart.dispose();
		if (card.__pinned) {
			state.pinned = state.pinned.filter(function (c) { return c !== card; });
		}
		if (state.card === card) {
			state.card = null;
			state.cardRows = null;
			state.hoverId = null;
			state.open = false;
		}
		if (card.parentNode) card.parentNode.removeChild(card);
		syncClip();
	}

	function bindFolds(card) {
		card.querySelectorAll('.nvc-fold-h').forEach(function (btn) {
			btn.addEventListener('click', function (ev) {
				ev.preventDefault();
				ev.stopPropagation();
				var fold = btn.parentElement;
				var collapsed = fold.classList.toggle('is-collapsed');
				btn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
				if (!collapsed && window.echarts) {
					var dom = fold.querySelector('.nvc-chart');
					var chart = dom && window.echarts.getInstanceByDom(dom);
					if (chart) chart.resize();
				}
				if (card === state.card && state.geom) placeCard(state.geom);
			});
		});
	}

	function resizeCardCharts(card) {
		if (!card || !window.echarts) return;
		card.querySelectorAll('.nvc-chart').forEach(function (dom) {
			var chart = window.echarts.getInstanceByDom(dom);
			if (chart) chart.resize();
		});
	}

	function bindCardResize(card) {
		var grip = card.querySelector('.nvc-resize');
		if (!grip) return;
		grip.addEventListener('pointerdown', function (ev) {
			if (ev.button !== 0) return;
			ev.preventDefault();
			ev.stopPropagation();
			pinCard(card);
			var startX = ev.clientX;
			var startY = ev.clientY;
			var w0 = card.offsetWidth;
			var h0 = card.offsetHeight;
			function onMove(e) {
				var w = Math.round(Math.max(240, Math.min(window.innerWidth - 16, w0 + (e.clientX - startX))));
				var h = Math.round(Math.max(180, Math.min(window.innerHeight - 48, h0 + (e.clientY - startY))));
				card.style.width = w + 'px';
				card.style.height = h + 'px';
				card.classList.add('is-sized');
				resizeCardCharts(card);
			}
			function onUp() {
				window.removeEventListener('pointermove', onMove);
				window.removeEventListener('pointerup', onUp);
			}
			window.addEventListener('pointermove', onMove);
			window.addEventListener('pointerup', onUp);
		});
	}

	var FONT_KEY = 'ocisCardFontScale';

	function readFontScale() {
		var raw = localStorage.getItem(FONT_KEY);
		if (raw == null || raw === '') return 1;
		var n = Number(raw);
		if (!isFinite(n)) return 1;
		return Math.round(Math.max(0.8, Math.min(1.8, n)) * 10) / 10;
	}

	function shownCards() {
		var list = state.pinned.filter(function (card) {
			return card.classList.contains('is-open') && !card.classList.contains('is-stashed');
		});
		if (state.card && state.open && !state.card.classList.contains('is-stashed')) list.push(state.card);
		if (!list.length && state.card && !state.card.__pinned && !state.card.classList.contains('is-stashed')) {
			var left = parseFloat(state.card.style.left);
			if (isFinite(left) && left > -100) list.push(state.card);
		}
		return list;
	}

	function syncClip() {
		var clip = document.getElementById('nvcClip');
		if (!clip) return;
		var n = document.querySelectorAll('.nv-node-card.is-stashed, .nv-node-card.is-docking').length;
		var holding = n > 0;
		clip.classList.toggle('is-holding', holding);
		var badge = clip.querySelector('.nvc-clip-n');
		if (badge) {
			badge.hidden = !holding;
			badge.textContent = String(n);
		}
		var btn = clip.querySelector('.nvc-clip-btn');
		if (btn) btn.title = holding ? '放回卡片' : '收纳当前卡片';
	}

	function clipPoint() {
		var btn = document.querySelector('.nvc-clip-btn');
		if (!btn) return { x: window.innerWidth - 36, y: window.innerHeight - 64 };
		var r = btn.getBoundingClientRect();
		return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
	}

	function clearFlight(card) {
		card.classList.remove('is-flying', 'is-docking');
		card.style.transition = '';
		card.style.transform = '';
		card.style.opacity = '';
		card.style.transformOrigin = '';
	}

	function whenFlightEnds(card, fn, ms) {
		var ran = false;
		function go(ev) {
			if (ev && ev.propertyName && ev.propertyName !== 'transform') return;
			if (ran) return;
			ran = true;
			card.removeEventListener('transitionend', go);
			fn();
		}
		card.addEventListener('transitionend', go);
		setTimeout(go, ms);
	}

	function stashCards() {
		var cards = shownCards();
		if (!cards.length || state.clipBusy) return;
		state.clipBusy = true;
		var c = clipPoint();
		var pending = cards.length;
		cards.forEach(function (card, i) {
			card.__stashBox = {
				left: card.style.left,
				top: card.style.top,
				width: card.style.width,
				height: card.style.height
			};
			if (!card.__pinned) pinCard(card);
			var rect = card.getBoundingClientRect();
			var dx = c.x - (rect.left + rect.width / 2);
			var dy = c.y - (rect.top + rect.height / 2);
			card.classList.add('is-flying', 'is-docking');
			card.style.transformOrigin = 'center center';
			card.style.transition = 'none';
			card.style.transform = 'translate3d(0,0,0) scale(1)';
			card.style.opacity = '1';
			void card.offsetWidth;
			setTimeout(function () {
				card.style.transition = 'transform .5s cubic-bezier(.4,0,.7,.2), opacity .38s ease';
				card.style.transform = 'translate3d(' + dx.toFixed(1) + 'px,' + dy.toFixed(1) + 'px,0) scale(.08)';
				card.style.opacity = '0';
			}, i * 28);
			whenFlightEnds(card, function () {
				card.classList.add('is-stashed');
				clearFlight(card);
				pending--;
				if (pending <= 0) {
					state.clipBusy = false;
					syncClip();
				}
			}, 680 + i * 28);
		});
		syncClip();
	}

	function restoreCards() {
		var cards = Array.prototype.slice.call(document.querySelectorAll('.nv-node-card.is-stashed'));
		if (!cards.length || state.clipBusy) return;
		state.clipBusy = true;
		var c = clipPoint();
		var pending = cards.length;
		cards.forEach(function (card, i) {
			var box = card.__stashBox || {};
			card.style.left = box.left || card.style.left;
			card.style.top = box.top || card.style.top;
			card.style.width = box.width || '';
			card.style.height = box.height || '';
			card.classList.toggle('is-sized', !!(box.width || box.height));
			var rect = card.getBoundingClientRect();
			var dx = c.x - (rect.left + rect.width / 2);
			var dy = c.y - (rect.top + rect.height / 2);
			card.style.transition = 'none';
			card.style.transformOrigin = 'center center';
			card.style.transform = 'translate3d(' + dx.toFixed(1) + 'px,' + dy.toFixed(1) + 'px,0) scale(.12)';
			card.style.opacity = '1';
			card.classList.remove('is-stashed');
			card.classList.add('is-flying');
			void card.offsetWidth;
			setTimeout(function () {
				card.style.transition = 'transform .72s cubic-bezier(.16,1.22,.3,1), opacity .45s ease';
				card.style.transform = 'translate3d(0,0,0) scale(1)';
				card.style.opacity = '1';
			}, 16 + i * 40);
			whenFlightEnds(card, function () {
				clearFlight(card);
				resizeCardCharts(card);
				pending--;
				if (pending <= 0) {
					state.clipBusy = false;
					syncClip();
				}
			}, 900 + i * 40);
		});
		syncClip();
	}

	function clearPinnedCards() {
		state.clipBusy = false;
		var cards = state.pinned.slice();
		document.querySelectorAll('.nv-node-card.is-pinned, .nv-node-card.is-stashed, .nv-node-card.is-docking').forEach(function (card) {
			if (cards.indexOf(card) < 0) cards.push(card);
		});
		cards.forEach(function (card) { dismissCard(card); });
		syncClip();
	}

	function applyFontScale(next, repaint) {
		var n = Math.round(Math.max(0.8, Math.min(1.8, next)) * 10) / 10;
		try { localStorage.setItem(FONT_KEY, String(n)); } catch (e) { /* ignore */ }
		document.documentElement.style.setProperty('--nvc-scale', String(n));
		var label = document.querySelector('.nvc-clip-pct');
		if (label) label.textContent = Math.round(n * 100) + '%';
		if (!repaint) return;
		function again(card) {
			if (!card || !card.__info) return;
			card.__chartReady = false;
			card.__chartSig = '';
			card.__levelReady = false;
			card.__levelSig = '';
			card.__resReady = false;
			card.__resSig = '';
			paintSchedule(card, card.__info);
			if (!card.__info.isCanal) paintLevel(card, card.__info);
		}
		state.pinned.forEach(again);
		again(state.card);
	}

	function ensureClip() {
		if (document.getElementById('nvcClip')) return;
		var el = document.createElement('div');
		el.id = 'nvcClip';
		el.className = 'nvc-clip';
		el.innerHTML = '' +
			'<div class="nvc-clip-size">' +
			'<button type="button" data-d="-1" title="减小字号">A−</button>' +
			'<span class="nvc-clip-pct">100%</span>' +
			'<button type="button" data-d="1" title="增大字号">A+</button>' +
			'</div>' +
			'<button type="button" class="nvc-clip-clear" title="清除已固定的卡片">清空</button>' +
			'<button type="button" class="nvc-clip-btn" title="收纳当前卡片" aria-label="卡片夹">' +
			'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
			'<path d="M9 7.5V16a3 3 0 0 0 6 0V6.5a2 2 0 0 0-4 0V15a1 1 0 0 0 2 0V8"/>' +
			'</svg>' +
			'<span class="nvc-clip-n" hidden>0</span>' +
			'</button>';
		document.body.appendChild(el);
		applyFontScale(readFontScale(), false);
		el.querySelector('.nvc-clip-size').addEventListener('click', function (ev) {
			var btn = ev.target.closest('button');
			if (!btn) return;
			ev.preventDefault();
			ev.stopPropagation();
			applyFontScale(readFontScale() + Number(btn.getAttribute('data-d')) * 0.1, true);
		});
		el.querySelector('.nvc-clip-clear').addEventListener('click', function (ev) {
			ev.preventDefault();
			ev.stopPropagation();
			clearPinnedCards();
		});
		el.querySelector('.nvc-clip-btn').addEventListener('click', function (ev) {
			ev.preventDefault();
			ev.stopPropagation();
			if (document.querySelector('.nv-node-card.is-stashed')) restoreCards();
			else stashCards();
		});
	}

	function bindCardDrag(card) {
		var head = card.querySelector('.nvc-head');
		if (!head) return;
		head.addEventListener('pointerdown', function (ev) {
			if (ev.button !== 0) return;
			if (ev.target && ev.target.closest && ev.target.closest('.nvc-x')) return;
			ev.preventDefault();
			ev.stopPropagation();
			var startX = ev.clientX;
			var startY = ev.clientY;
			var origL = card.offsetLeft;
			var origT = card.offsetTop;
			var moved = false;
			function onMove(e) {
				var dx = e.clientX - startX;
				var dy = e.clientY - startY;
				if (!moved && Math.abs(dx) + Math.abs(dy) < 5) return;
				moved = true;
				pinCard(card);
				card.style.left = Math.round(origL + dx) + 'px';
				card.style.top = Math.round(Math.max(8, origT + dy)) + 'px';
			}
			function onUp() {
				window.removeEventListener('pointermove', onMove);
				window.removeEventListener('pointerup', onUp);
			}
			window.addEventListener('pointermove', onMove);
			window.addEventListener('pointerup', onUp);
		});
		card.addEventListener('pointerleave', function (ev) {
			if (card.__pinned || card !== state.card) return;
			var canvas = document.getElementById('graph-canvas');
			if (ev.relatedTarget === canvas) return;
			closeHover();
		});
		var close = card.querySelector('.nvc-x');
		if (close) {
			close.addEventListener('pointerdown', function (ev) { ev.stopPropagation(); });
			close.addEventListener('click', function (ev) {
				ev.preventDefault();
				ev.stopPropagation();
				dismissCard(card);
			});
		}
	}

	function refreshPinnedCharts() {
		state.plan = null;
		state.planKey = '';
		function again(card) {
			if (!card || !card.__info) return;
			card.__chartReady = false;
			card.__chartSig = '';
			card.__levelReady = false;
			card.__levelSig = '';
			paintSchedule(card, card.__info);
			if (!card.__info.isCanal) paintLevel(card, card.__info);
		}
		state.pinned.forEach(again);
		again(state.card);
	}

	/* --------------------------------------------------------------- position */

	function placeCard(geom) {
		var card = state.card;
		if (!card || !geom || card.__pinned) return;
		var vw = window.innerWidth;
		var vh = window.innerHeight;
		var w = card.offsetWidth || CARD_W;
		var h = state.cardH || card.offsetHeight || 210;
		if (card.offsetHeight && card.offsetHeight !== state.cardH) state.cardH = card.offsetHeight;
		var gap = Math.max(12, geom.r * 1.62 + 14);
		var left = geom.clientX + gap;
		if (left + w > vw - 10) left = geom.clientX - gap - w;
		if (left < 10) left = Math.min(vw - w - 10, geom.clientX + gap);
		var top = geom.clientY - h / 2;
		top = clamp(top, 52, vh - 46 - h);
		card.style.left = Math.round(left) + 'px';
		card.style.top = Math.round(top) + 'px';
	}

	/* ------------------------------------------------------------------ paint */

	function paintSquare(ctx, geom, text, e, ripple, accent, dark) {
		var side = geom.r * 2 * (1 + 0.56 * e);
		var radius = geom.r + (side * 0.27 - geom.r) * e;
		var hx = geom.x - side / 2;
		var hy = geom.y - side / 2;

		// expanding ripple: reads as "the node wakes up"
		if (ripple < 1) {
			var rs = side * (1 + 0.5 * ripple);
			var rr = radius * (1 + 0.55 * ripple);
			ctx.beginPath();
			roundRect(ctx, geom.x - rs / 2, geom.y - rs / 2, rs, rs, rr);
			ctx.strokeStyle = rgba(accent, 0.42 * (1 - ripple));
			ctx.lineWidth = 1.6;
			ctx.stroke();
		}

		// soft glow behind the square
		ctx.save();
		ctx.shadowColor = rgba(accent, dark ? 0.5 : 0.34);
		ctx.shadowBlur = (10 + 12 * e);
		ctx.beginPath();
		roundRect(ctx, hx, hy, side, side, radius);
		var fill = ctx.createLinearGradient(hx, hy, hx + side, hy + side);
		if (dark) {
			fill.addColorStop(0, 'rgba(43,45,58,0.97)');
			fill.addColorStop(1, 'rgba(22,23,30,0.97)');
		} else {
			fill.addColorStop(0, 'rgba(255,255,255,0.98)');
			fill.addColorStop(1, 'rgba(246,246,250,0.98)');
		}
		ctx.fillStyle = fill;
		ctx.fill();
		ctx.restore();

		// accent border + inner hairline
		ctx.beginPath();
		roundRect(ctx, hx, hy, side, side, radius);
		ctx.strokeStyle = rgba(accent, 0.9 * e);
		ctx.lineWidth = 1.8;
		ctx.stroke();

		ctx.beginPath();
		roundRect(ctx, hx + 3, hy + 3, side - 6, side - 6, Math.max(1, radius - 3));
		ctx.strokeStyle = dark ? 'rgba(255,255,255,0.10)' : 'rgba(0,0,0,0.06)';
		ctx.lineWidth = 1;
		ctx.stroke();

		// name tag under the square (replaces the GPU label hidden by the square)
		if (text && e > 0.55) {
			var a = (e - 0.55) / 0.45;
			ctx.save();
			ctx.globalAlpha = clamp(a, 0, 1);
			ctx.font = '600 11px "Source Sans 3","Microsoft YaHei",sans-serif';
			ctx.textAlign = 'center';
			ctx.textBaseline = 'top';
			var label = text;
			var tw = ctx.measureText(label).width;
			var padX = 7;
			var boxW = tw + padX * 2;
			var boxH = 17;
			var bx = geom.x - boxW / 2;
			var by = geom.y + side / 2 + 6;
			ctx.beginPath();
			roundRect(ctx, bx, by, boxW, boxH, 5);
			ctx.fillStyle = dark ? 'rgba(20,21,28,0.92)' : 'rgba(255,255,255,0.95)';
			ctx.fill();
			ctx.strokeStyle = rgba(accent, 0.35);
			ctx.lineWidth = 1;
			ctx.stroke();
			ctx.fillStyle = dark ? '#e8e6f0' : '#1d1d1f';
			ctx.fillText(label, geom.x, by + 3.5);
			ctx.restore();
		}
	}

	function roundRect(ctx, x, y, w, h, r) {
		var rr = Math.max(0, Math.min(r, Math.min(w, h) / 2));
		ctx.moveTo(x + rr, y);
		ctx.lineTo(x + w - rr, y);
		ctx.arcTo(x + w, y, x + w, y + rr, rr);
		ctx.lineTo(x + w, y + h - rr);
		ctx.arcTo(x + w, y + h, x + w - rr, y + h, rr);
		ctx.lineTo(x + rr, y + h);
		ctx.arcTo(x, y + h, x, y + h - rr, rr);
		ctx.lineTo(x, y + rr);
		ctx.arcTo(x, y, x + rr, y, rr);
		ctx.closePath();
	}

	function clearOverlay() {
		if (!state.ctx || !state.overlay) return;
		state.ctx.clearRect(0, 0, state.overlay.clientWidth || 1, state.overlay.clientHeight || 1);
	}

	function frame() {
		state.raf = 0;
		var g = gObj();
		var graph = graphOf(g);
		if (!ensureOverlay()) return;

		if (state.overlay.width < 2 || Math.abs(state.overlay.clientWidth * dpr() - state.overlay.width) > 2) {
			resizeOverlay();
		}
		clearOverlay();
		if (!g || !graph) return;

		var now = performance.now();
		var dark = isDark();
		var hovering = state.hoverId !== null;

		if (hovering) {
			var geom = nodeGeom(g, graph, state.hoverId);
			if (geom) {
				state.geom = geom;
				var info = nodeInfo(g, graph, state.hoverId);
				var accent = info ? info.accent : (dark ? '#7c6ff7' : '#6850d8');
				if (SHOW_NODE_MORPH) {
					var dt = now - state.hoverAt;
					var e = dt >= MORPH_MS ? 1 : easeOutBack(clamp(dt / MORPH_MS, 0, 1));
					var ripple = clamp(dt / RIPPLE_MS, 0, 1);
					paintSquare(state.ctx, geom, info ? info.name : '', e, ripple, accent, dark);
				}
				placeCard(geom);
				if (state.open) updateCardContent(false);
			}
		} else if (SHOW_NODE_MORPH && state.leavingGeom && now < state.leavingAt + EXIT_MS) {
			var ge = state.leavingGeom;
			var k = clamp((now - state.leavingAt) / EXIT_MS, 0, 1);
			var ef = 1 - easeOutCubic(k);
			paintSquare(state.ctx, ge, '', ef, 1, ge.accent || (dark ? '#7c6ff7' : '#6850d8'), dark);
		} else {
			state.leavingGeom = null;
		}

		// keep painting while the card is open (node may be dragged / camera eased)
		if (state.hoverId !== null || (SHOW_NODE_MORPH && state.leavingGeom && now < state.leavingAt + EXIT_MS)) {
			if (!state.raf) state.raf = requestAnimationFrame(frame);
		}
	}

	function kick() {
		if (!state.raf) state.raf = requestAnimationFrame(frame);
	}

	/* ------------------------------------------------------------- hover flow */

	function openFor(info) {
		if (!info) return;
		if (isPinned(info.id)) {
			if (state.hoverId !== null) closeHover();
			return;
		}
		if (state.hoverId === info.id) return;
		ensureCard();
		state.hoverId = info.id;
		state.hoverName = info.name;
		state.hoverAt = performance.now();
		state.leavingGeom = null;
		var g = gObj();
		var graph = graphOf(g);
		var geom = graph ? nodeGeom(g, graph, info.id) : null;
		if (geom) state.geom = geom;
		state.open = true;
		state.card.style.setProperty('--nvc-accent', info.accent);
		state.card.classList.add('is-open');
		document.body.classList.add('nv-node-card-open');
		state.contentAt = 0;
		updateCardContent(true);
		refreshSnapshot(false);
		kick();
	}

	function closeHover() {
		if (state.hoverId === null) return;
		var g = gObj();
		var graph = graphOf(g);
		var geom = null;
		if (graph) {
			var info = nodeInfo(g, graph, state.hoverId);
			var accent = info ? info.accent : null;
			geom = nodeGeom(g, graph, state.hoverId);
			if (geom) geom.accent = accent;
		}
		state.leavingGeom = geom;
		state.leavingAt = performance.now();
		state.hoverId = null;
		state.hoverName = '';
		state.open = false;
		if (state.card) state.card.classList.remove('is-open');
		document.body.classList.remove('nv-node-card-open');
		kick();
	}

	/* -------------------------------------------------------------------- boot */

	function approachingCard(ev) {
		var card = state.card;
		if (!card || !card.classList.contains('is-open') || card.__pinned || !state.geom) return false;
		var rect = card.getBoundingClientRect();
		if (!rect.width || !rect.height) return false;
		var px = ev.clientX;
		var py = ev.clientY;
		var pad = 42;
		if (px >= rect.left - pad && px <= rect.right + pad && py >= rect.top - pad && py <= rect.bottom + pad) return true;
		var nx = state.geom.clientX;
		var ny = state.geom.clientY;
		var tx = (rect.left + rect.right) / 2;
		var ty = (rect.top + rect.bottom) / 2;
		var vx = tx - nx;
		var vy = ty - ny;
		var len2 = vx * vx + vy * vy;
		if (len2 < 1) return false;
		var t = ((px - nx) * vx + (py - ny) * vy) / len2;
		if (t < -0.08 || t > 1.2) return false;
		var dx = px - (nx + t * vx);
		var dy = py - (ny + t * vy);
		return dx * dx + dy * dy <= 56 * 56;
	}

	function concealHiddenCards() {
		var api = window.OcisMinSupply;
		if (!api || typeof api.nodeVisible !== 'function') return;
		if (state.hoverId !== null && !api.nodeVisible(state.hoverId)) closeHover();
		state.pinned.slice().forEach(function (card) {
			if (card.__nodeId != null && !api.nodeVisible(card.__nodeId)) dismissCard(card);
		});
	}

	function onPointerMove(ev) {
		var g = gObj();
		// dragging a node / panning: drop the card so it never fights the gesture
		if (g && g.controls && g.controls.drag && g.controls.drag.active) {
			closeHover();
			return;
		}
		state.lastPointer = { x: ev.clientX, y: ev.clientY };
		var info = pickNode(ev.clientX, ev.clientY);
		if (!info) {
			if (state.hoverId !== null && (approachingCard(ev) || performance.now() - state.hoverAt < 180)) {
				kick();
				return;
			}
			closeHover();
			return;
		}
		if (state.hoverId === info.id) {
			kick();
			return;
		}
		openFor(info);
	}

	function onPointerLeave(ev) {
		if (ev && ev.relatedTarget && state.card && state.card.contains(ev.relatedTarget)) return;
		var clip = document.getElementById('nvcClip');
		if (ev && ev.relatedTarget && clip && clip.contains(ev.relatedTarget)) return;
		closeHover();
	}

	function boot() {
		var canvas = document.getElementById('graph-canvas');
		if (!canvas) return false;
		ensureClip();
		ensureCard();
		ensureResultBar();
		if (!ensureOverlay()) return false;
		resizeOverlay();
		kick();
		canvas.addEventListener('pointermove', onPointerMove);
		canvas.addEventListener('pointerdown', function () { closeHover(); }, true);
		canvas.addEventListener('pointerleave', onPointerLeave);
		canvas.addEventListener('wheel', function () {
			if (state.hoverId !== null) kick();
		}, { passive: true });
		window.addEventListener('resize', function () {
			resizeOverlay();
			if (state.hoverId !== null) kick();
		});
		window.addEventListener('scroll', function () {
			if (state.hoverId !== null) kick();
		}, true);
		document.addEventListener('change', function (ev) {
			if (!ev.target) return;
			if (ev.target.id === 'optMilpResultFile') refreshPinnedCharts();
			if (ev.target.id === 'optMilpObsHours' || ev.target.id === 'optMilpStartTime') {
				state.pinned.concat(state.card ? [state.card] : []).forEach(function (card) {
					if (!card || !card.__info || card.__info.isCanal) return;
					card.__levelReady = false;
					card.__levelSig = '';
					paintLevel(card, card.__info);
				});
			}
		});
		document.addEventListener('ocis-node-visibility', concealHiddenCards);
		document.addEventListener('keydown', function (ev) {
			if (ev.key === 'Escape') closeHover();
		});
		ensureResultFileList(false);
		refreshSnapshot(true);
		setInterval(function () {
			if (document.hidden) return;
			if (state.hoverId !== null) refreshSnapshot(false);
		}, 10000);
		return true;
	}

	/* live bridge: TopoLive.setGateHydro({ name: {q,h1,h2,z1,z2} }) */
	function setGateHydro(payload) {
		if (!payload || typeof payload !== 'object') return { ok: false };
		var map = payload;
		if (Array.isArray(payload)) {
			map = Object.create(null);
			payload.forEach(function (row) {
				if (!row) return;
				var n = String(row.name || row.gate || '').trim();
				if (n) map[n] = row;
			});
		}
		var names = Object.keys(map);
		for (var i = 0; i < names.length; ++i) {
			var n = String(names[i] || '').trim();
			var row = map[names[i]];
			if (!n || !row || typeof row !== 'object') continue;
			var cur = state.live[n] || {};
			['q', 'h1', 'h2', 'z1', 'z2', 't'].forEach(function (k) {
				var v = row[k];
				if (v !== undefined && v !== null && isFinite(Number(v))) cur[k] = Number(v);
			});
			cur.at = Date.now();
			state.live[n] = cur;
		}
		state.liveAt = Date.now();
		if (state.hoverId !== null) {
			state.contentAt = 0;
			if (state.open) updateCardContent(true);
		}
		return { ok: true, count: names.length };
	}

	window.addEventListener('message', function (ev) {
		var data = ev && ev.data;
		if (!data || data.type !== 'topoLive') return;
		if (String(data.action || '') === 'setGateHydro') setGateHydro(data.payload);
	});

	function waitForGraph() {
		var started = Date.now();
		var timer = setInterval(function () {
			if (window.g && typeof window.g.getGraph === 'function' && window.g.getGraph()) {
				clearInterval(timer);
				if (boot()) return;
			}
			if (Date.now() - started > 25000) clearInterval(timer);
		}, 60);
	}

	// Extend the existing TopoLive bridge (graph-live-api.js) instead of replacing it.
	function patchTopoLive() {
		if (typeof window.TopoLive !== 'object' || !window.TopoLive) return false;
		window.TopoLive.setGateHydro = setGateHydro;
		return true;
	}
	if (!patchTopoLive()) {
		var timer = setInterval(function () {
			if (patchTopoLive()) clearInterval(timer);
		}, 120);
		setTimeout(function () { clearInterval(timer); }, 20000);
	}

	window.NVNodeCard = {
		open: function () { if (state.hoverId !== null) kick(); },
		close: closeHover,
		selectResult: setResultRel,
		currentResult: selectedResultRel,
		obsSeries: loadObsSeries,
		_debug: function () {
			return {
				resultRel: selectedResultRel(),
				mapSize: state.obsMap ? Object.keys(state.obsMap).length : -1,
				obsKeys: Object.keys(state.obsSeries).map(function (k) {
					var v = state.obsSeries[k];
					return k + ' => ' + (v ? ('flow=' + (v.flow ? v.flow.length : 'null') + ',level=' + (v.level ? v.level.length : 'null')) : 'null');
				}),
				planKey: state.planKey
			};
		},
		refresh: function () { refreshPinnedCharts(); updateCardContent(true); },
		reload: function () { refreshSnapshot(true); },
		setGateHydro: setGateHydro,
		getState: function () {
			return {
				hover: state.hoverName || null,
				open: state.open,
				snapshotAt: state.snapshotAt,
				live: Object.keys(state.live)
			};
		}
	};

	if (document.readyState === 'loading') {
		document.addEventListener('DOMContentLoaded', waitForGraph);
	} else {
		waitForGraph();
	}
})();
