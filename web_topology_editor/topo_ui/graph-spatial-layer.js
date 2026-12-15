/**
 * Spatial attractors + SHP overlay for GraphGPU topo.
 *
 * - Map raw GIS coords into the *initial* topo bounding box (shrink xy).
 * - Scale about initial-box center (draggable; Settings toggle show).
 * - Velocity attractors only for type=4 节制 nodes; others follow springs.
 * - Optional SHP layer draws mapped shp positions.
 */
(function graphSpatialLayer() {
	console.log('[topo-spatial BUILD] 20261007-1341 v2-keys');
	var SCALE_KEY = 'ocisSpatialScale';
	var STRENGTH_KEY = 'ocisSpatialStrength';
	var STRENGTH_BY_TYPE_KEY = 'ocisSpatialStrengthByType';
	var STRENGTH_TYPE_SEL_KEY = 'ocisSpatialStrengthTypeSel';
	var STUB_RADIUS_KEY = 'ocisStubRadius';
	var STUB_SNAP_KEY = 'ocisStubSnap';
	var STUB_PULL_KEY = 'ocisStubPull';
	var SPATIAL_REPULSE_KEY = 'ocisSpatialRepulse';
	/** 运动时长（秒，0=一直吸到收敛）与「整体跟随 SHP 位移」开关。 */
	var DURATION_KEY = 'ocisSpatialDuration';
	var FOLLOW_ALL_KEY = 'ocisSpatialFollowAll';
	// v2 键名：隔离旧版本（尤其 Chrome 里可能残留的 ocisShowShpLayer=0 关闭值），
	// 新键无值即默认显示，避免按域名/浏览器隔离的 localStorage 造成两边表现不一致。
	var SHOW_CENTER_KEY = 'ocisShowScaleCenterV2';
	var SHOW_SHP_KEY = 'ocisShowShpLayerV2';
	var SHOW_ATTRACT_KEY = 'ocisShowAttractLayerV2';
	var ATTRACT_K_KEY = 'ocisAttractK';
	var FORCE_KIND_KEY = 'ocisForceKinds';
	/** 空间分布「粘住」标记（sessionStorage）：用户点开后，刷新/换案例也不自动解除。 */
	var STICKY_KEY = 'ocisSpatialSticky';
	var OVERLAY_ID = 'ocis-spatial-overlay';
	var FORCE_KINDS = ['shp', 'canal', 'stub'];
	var FORCE_KIND_COLOR = {
		shp: 'rgba(245, 158, 11, 0.9)',
		canal: 'rgba(34, 211, 238, 0.9)',
		stub: 'rgba(192, 132, 252, 0.45)'
	};

	var STRENGTH_TYPES = ['type-4', 'type-0', 'canal', 'stub', 'other'];
	/** @type {Record<string,number>} */
	var strengthByType = Object.create(null);
	var selectedStrengthType = 'type-4';

	var busy = false;
	/** 最近一次 SHP 底图/空间布局失败的原因与地址，供页面提示与 __ocisSpatial.diag() 查。 */
	var lastShpError = '';
	var lastShpUrl = '';
	var lastSpatialError = '';

	/**
	 * 页内提示条（不用 alert，不打断操作）。失败信息不能只进 console.warn：
	 * Windows 上一切正常时没人看控制台，Mac 上「点了没反应」就查不出原因。
	 */
	function spatialToast(msg, bad) {		var box = document.getElementById('ocisSpatialToast');
		if (!box) {
			box = document.createElement('div');
			box.id = 'ocisSpatialToast';
			box.style.cssText = 'position:fixed;left:50%;bottom:64px;transform:translateX(-50%);z-index:12000;' +
				'max-width:72vw;padding:8px 14px;border-radius:10px;color:#fff;display:none;' +
				'font:12px/1.5 "Source Sans 3","Microsoft YaHei",sans-serif;' +
				'box-shadow:0 10px 26px -14px rgba(0,0,0,.65);pointer-events:none;';
			document.body.appendChild(box);
		}
		box.textContent = String(msg || '');
		box.style.background = bad ? 'rgba(185,28,28,.95)' : 'rgba(30,41,59,.95)';
		box.style.display = 'block';
		clearTimeout(spatialToast._t);
		spatialToast._t = setTimeout(function () { box.style.display = 'none'; }, bad ? 9000 : 4000);
	}

	/**
	 * WebGPU 设备丢失（macOS 双显卡切换、休眠唤醒后常见）：canvas 会冻住不动，
	 * 但 JS 与物理还在跑，看起来就像「空间分布不生效」。挂在 renderer.device.lost 上提示刷新。
	 */
	var deviceWatch = { attached: false, lostAt: '', reason: '' };
	/** 布局 tick 计数：用来判断「tick 到底有没有在跑」——Mac 上曾出现 tick 被暂停/节流，吸引看似无效。 */
	var tickStats = { count: 0, lastTickAt: 0, selfDriven: 0 };
	var spatialDriveRaf = 0;
	/** 设置里「运动时长」到点时间；0 = 不限制。 */
	var spatialEndsAt = 0;
	/** 时长到点只暂停运动，不取消空间分布（手动开启后不允许自动关闭）。 */
	var spatialPaused = false;
	/** 分布起始时间：1.2 s 后开始钉住非自由节点。 */
	var spatialStartedAt = 0;	function watchDeviceLoss() {
		if (deviceWatch.attached) return;
		var g = gObj();
		var dev = g && g.renderer && g.renderer.device;
		if (!dev || !dev.lost || typeof dev.lost.then !== 'function') return;
		deviceWatch.attached = true;
		dev.lost.then(function (info) {
			deviceWatch.lostAt = new Date().toISOString();
			deviceWatch.reason = String((info && info.reason) || 'unknown');
			console.error('WebGPU device lost', info);
			spatialToast('WebGPU 设备丢失（' + deviceWatch.reason + '）：画面会冻结，请刷新页面', true);
		});
	}

	/** @type {{minX:number,maxX:number,minY:number,maxY:number,cx:number,cy:number,w:number,h:number}|null} */
	var initialBBox = null;
	/** Frozen force-layout AABB — only used for default scaleCenter. */
	/** @type {{minX:number,maxX:number,minY:number,maxY:number,cx:number,cy:number,w:number,h:number}|null} */
	var layoutBBox = null;
	/** Dashed frame = AABB of displayed SHP after 缩放 (attract targets live inside). */
	/** @type {{minX:number,maxX:number,minY:number,maxY:number,cx:number,cy:number,w:number,h:number}|null} */
	var spatialFrame = null;
	/** @type {{x:number,y:number}|null} */
	var scaleCenter = null;
	/** @type {Record<string,{x:number,y:number}>|null} raw GIS for type=4 gates */
	var rawGateGis = null;
	/** @type {Array<{name:string,x:number,y:number}>} raw GIS for shp layer */
	var rawShpAll = [];
	/** @type {Record<string,{x:number,y:number}>|null} mapped attractor targets */
	var forceTargets = null;
	/** @type {Array<{name:string,x:number,y:number}>} mapped shp layer points */
	var mappedShp = [];

	var showScaleCenter = false;
	// SHP 图层 / 吸引虚线默认开启：新域名（如 Tailscale）首次打开即与已有域名一致，
	// 不依赖按域名隔离的 localStorage 才能看到橙色 SHP 目标点与虚线吸引关系。
	var showShpLayer = true;
	var showAttractLayer = true;
	/** @type {Set<string>} */
	var forceKinds = new Set(FORCE_KINDS);
	var overlay = null;
	var octx = null;
	var raf = 0;
	var dragCenter = null;

	try {
		if (localStorage.getItem(SHOW_CENTER_KEY) === '1') showScaleCenter = true;
		if (localStorage.getItem(SHOW_SHP_KEY) === '0') showShpLayer = false;
		if (localStorage.getItem(SHOW_ATTRACT_KEY) === '0') showAttractLayer = false;
	} catch (e0) { /* ignore */ }

	/**
	 * 空间分布粘住：用户手动点开后记 sessionStorage。页面刷新、切换案例（整页重载）、
	 * 工具栏重绘都不会解除；只有用户再点一次「空间分布」才解除。
	 */
	function stickyOn() {
		try { return sessionStorage.getItem(STICKY_KEY) === '1'; } catch (e) { return false; }
	}
	function setSticky(on) {
		try {
			if (on) sessionStorage.setItem(STICKY_KEY, '1');
			else sessionStorage.removeItem(STICKY_KEY);
		} catch (e) { /* ignore */ }
	}
	/** Canvas 2D 回退激活时，空间分布由 canvas2d-fallback 的 2D 版接管并负责自动恢复。 */
	function fallback2dOn() {
		var fb = document.getElementById('fallback');
		return !!(fb && fb.classList.contains('fallback-2d-on'));
	}

	function caseName() {
		if (typeof window.__ocisCurrentCaseName === 'function') {
			return window.__ocisCurrentCaseName() || '';
		}
		var q = new URLSearchParams(window.location.search).get('data');
		return q ? String(q).trim() : '';
	}

	function gObj() {
		return window.g || null;
	}

	function graphOf(g) {
		return g && typeof g.getGraph === 'function' ? g.getGraph() : null;
	}

	function viewDpr() {
		var g = gObj();
		if (g && g.renderer && g.renderer.pixelRatio > 0) return Number(g.renderer.pixelRatio);
		return window.devicePixelRatio || 1;
	}

	function readScale() {
		var el = document.getElementById('ocisSpatialScale');
		var v = el ? Number(el.value) : Number(localStorage.getItem(SCALE_KEY));
		if (!isFinite(v) || v <= 0) v = 1;
		return Math.max(0.2, Math.min(5, v));
	}

	function readAttractK() {
		var el = document.getElementById('ocisAttractK');
		var v = el ? Number(el.value) : Number(localStorage.getItem(ATTRACT_K_KEY));
		if (!isFinite(v) || v <= 0) v = 1;
		return Math.max(0.05, Math.min(5, v));
	}

	/** 运动时长（秒）。0 = 一直吸到收敛（老行为）。 */
	function readDuration() {
		var el = document.getElementById('ocisSpatialDuration');
		var raw = el ? el.value : localStorage.getItem(DURATION_KEY);
		var v = Number(raw);
		if (!isFinite(v) || v < 0) v = 0;
		return Math.min(3600, Math.round(v));
	}

	function readFollowAll() {
		var el = document.getElementById('ocisSpatialFollowAll');
		if (el) return !!el.checked;
		try { return localStorage.getItem(FOLLOW_ALL_KEY) === '1'; } catch (e) { return false; }
	}

	function writeAttractK(v, persist) {
		if (!isFinite(v)) return readAttractK();
		v = Math.round(Math.max(0.05, Math.min(5, v)) * 100) / 100;
		var el = document.getElementById('ocisAttractK');
		if (el) el.value = String(v);
		var lab = document.getElementById('ocisAttractKVal');
		if (lab) lab.textContent = v.toFixed(2);
		if (persist !== false) {
			try { localStorage.setItem(ATTRACT_K_KEY, String(v)); } catch (e) { /* ignore */ }
		}
		return v;
	}

	/** Mix toward target: far = close the gap this frame; near = hold. k is 吸引力度. */
	function approachMix(dist, k) {
		var kk = isFinite(k) && k > 0 ? k : 1;
		if (!(dist > 0) || !isFinite(dist)) return 0.2;
		if (dist > 12) return Math.min(0.95, 0.4 + kk * 0.2);
		if (dist > 4) return Math.min(0.8, 0.22 + kk * 0.14);
		return Math.min(0.5, 0.1 + kk * 0.08);
	}

	function disableGlobalSprings() {
		var g = gObj();
		if (!g || !g.layout || !g.layout.config) return;
		var c = g.layout.config;
		// 自由力导走 GraphGPU 原力导：弹簧必须留着，否则只有斥力，节点会一直外扩。
		if (freeForceTypes && freeForceTypes.size > 0) {
			applyGraphForce();
			return;
		}
		c.springConstant = 0;
		// N-body repulsion is what turns direct laterals into a starburst.
		if (spatialActive) {
			c.gravitationalConstant = 0;
			c.centralGravity = 0;
		}
	}

	function restoreNonSpatialForce(layout) {
		var c = layout && layout.config;
		if (!c) return;
		if (c.__ocisCenterPull > 0) c.centralGravity = c.__ocisCenterPull;
		if (c.__ocisSavedG != null && isFinite(c.__ocisSavedG)) {
			c.gravitationalConstant = c.__ocisSavedG;
			c.__ocisSavedG = null;
		}
	}

	/**
	 * 没有 SHP、也没开自由力导的节点不另加力，只留求解器里的速度，靠阻尼惯性停下。
	 * 空间分布打开时，渠段和内边界仍由各自的约束带动。
	 */
	function nodeMayBeDriven(node) {
		if (!node) return false;
		if (allowFreeForce(nodeTypeKey(node)) || allowFreeForce('other')) return true;
		if (spatialActive && isCanalNode(node)) return true;
		if (isShpAnchorNode(node)) return true;
		return false;
	}

	/** type-0 / type-4 的惯性以 type-2、渠段为准：求解器阻尼速度，不加缩放中心的额外力。 */
	function keepsOwnInertia(node) {
		var key = nodeTypeKey(node);
		return key === 'type-0' || key === 'type-4';
	}

	/**
	 * GraphGPU 的中心引力拉向坐标原点。缩放中心不在原点时，节点会一起离开缩放中心。
	 * 远距离互斥（负的 gravitationalConstant）则把节点从云团中心推开。
	 * 不空间分布时关掉这股远距离互斥。有 SHP、且不是 type-0 / type-4 的节点才拉向缩放中心。
	 * type-0、type-4 与 type-2、渠段一样，只留求解器里的速度。
	 */
	function retargetGravityToScaleCenter(mode) {
		if (spatialActive) return;
		var g = gObj();
		if (!g || !g.layout || !g.layout.config) return;
		if (!scaleCenter) captureInitialBBox(false);
		if (!scaleCenter) return;
		var c = g.layout.config;
		var m = Number(c.centralGravity);
		if (m > 0) c.__ocisCenterPull = m;
		m = Number(c.__ocisCenterPull);
		if (!(m > 0)) m = GRAPH_FORCE.centralGravity;
		c.centralGravity = 0;
		var graph = graphOf(g);
		var vel = g.layout.velocities;
		var pinned = g.layout.pinned;
		if (!graph || !vel) return;
		var cx = scaleCenter.x;
		var cy = scaleCenter.y;
		var dt = isFinite(c.timestep) && c.timestep > 0 ? c.timestep : 0.35;
		var maxV = isFinite(c.maxVelocity) && c.maxVelocity > 0 ? c.maxVelocity : 0.06;
		var damp = isFinite(c.damping) ? c.damping : 0.18;
		graph.activeNodeIds().forEach(function (id) {
			if (pinned && pinned.has(id)) return;
			var node = graph.getNode(id);
			if (keepsOwnInertia(node)) return;
			if (!isShpAnchorNode(node) && !allowFreeForce(nodeTypeKey(node)) && !allowFreeForce('other')) return;
			var x = graph.positions[id * 2];
			var y = graph.positions[id * 2 + 1];
			if (!isFinite(x) || !isFinite(y)) return;
			var dx = cx - x;
			var dy = cy - y;
			var dist = Math.sqrt(dx * dx + dy * dy);
			if (!(dist > 0.01)) return;
			var fx = dx / dist * m;
			var fy = dy / dist * m;
			var i2 = id * 2;
			if (mode === 'force') {
				vel[i2] += fx * dt;
				vel[i2 + 1] += fy * dt;
			} else {
				vel[i2] += -damp * vel[i2] * dt;
				vel[i2 + 1] += -damp * vel[i2 + 1] * dt;
				graph.positions[i2] += vel[i2] * dt;
				graph.positions[i2 + 1] += vel[i2 + 1] * dt;
			}
			if (Math.abs(vel[i2]) > maxV) vel[i2] = vel[i2] > 0 ? maxV : -maxV;
			if (Math.abs(vel[i2 + 1]) > maxV) vel[i2 + 1] = vel[i2 + 1] > 0 ? maxV : -maxV;
		});
		graph.dirtyNodes = true;
		graph.dirtyEdges = true;
	}

	function writeScale(v, persist) {
		if (!isFinite(v)) return readScale();
		v = Math.round(Math.max(0.2, Math.min(5, v)) * 100) / 100;
		var el = document.getElementById('ocisSpatialScale');
		if (el) el.value = String(v);
		var lab = document.getElementById('ocisSpatialScaleVal');
		if (lab) lab.textContent = v.toFixed(2) + '×';
		if (persist !== false) {
			try { localStorage.setItem(SCALE_KEY, String(v)); } catch (e) { /* ignore */ }
		}
		return v;
	}

	function readStrength() {
		return readStrengthFor(selectedStrengthType);
	}
	function writeStrength(v, persist) {
		return writeStrengthFor(selectedStrengthType, v, persist);
	}

	function defaultStrengthMap() {
		var legacy = Number(localStorage.getItem(STRENGTH_KEY));
		if (!isFinite(legacy) || legacy <= 0) legacy = 0.8;
		var m = Object.create(null);
		STRENGTH_TYPES.forEach(function (t) { m[t] = legacy; });
		return m;
	}

	function loadStrengthByType() {
		strengthByType = defaultStrengthMap();
		try {
			var raw = localStorage.getItem(STRENGTH_BY_TYPE_KEY);
			if (raw) {
				var obj = JSON.parse(raw);
				if (obj && typeof obj === 'object') {
					STRENGTH_TYPES.forEach(function (t) {
						if (obj[t] != null && isFinite(Number(obj[t]))) {
							strengthByType[t] = Number(obj[t]);
						}
					});
				}
			}
			var sel = localStorage.getItem(STRENGTH_TYPE_SEL_KEY);
			if (sel && STRENGTH_TYPES.indexOf(sel) >= 0) selectedStrengthType = sel;
		} catch (e) { /* ignore */ }
	}

	function persistStrengthByType() {
		try {
			localStorage.setItem(STRENGTH_BY_TYPE_KEY, JSON.stringify(strengthByType));
			localStorage.setItem(STRENGTH_TYPE_SEL_KEY, selectedStrengthType);
		} catch (e) { /* ignore */ }
	}

	function clampStrengthValue(v) {
		var max = readParamMax('strength');
		var p = SPATIAL_PARAMS.strength;
		if (!isFinite(v)) v = p.def;
		return roundTo(Math.max(p.min, Math.min(max, v)), p.step);
	}

	function readStrengthFor(type) {
		if (!type || STRENGTH_TYPES.indexOf(type) < 0) type = 'other';
		if (strengthByType[type] == null || !isFinite(strengthByType[type])) {
			strengthByType[type] = SPATIAL_PARAMS.strength.def;
		}
		return clampStrengthValue(strengthByType[type]);
	}

	function writeStrengthFor(type, v, persist) {
		if (!type || STRENGTH_TYPES.indexOf(type) < 0) type = selectedStrengthType;
		v = clampStrengthValue(v);
		strengthByType[type] = v;
		if (type === selectedStrengthType) {
			// Keep shared strength slider UI in sync for the selected type.
			var p = SPATIAL_PARAMS.strength;
			var el = document.getElementById(p.id);
			if (el) {
				el.max = String(readParamMax('strength'));
				el.value = String(v);
			}
			var lab = document.getElementById(p.valId);
			if (lab) lab.textContent = formatParam(p, v);
		}
		if (persist !== false) {
			persistStrengthByType();
			try { localStorage.setItem(STRENGTH_KEY, String(v)); } catch (e) { /* ignore */ }
		}
		return v;
	}

	function readSelectedStrengthType() {
		var el = document.getElementById('ocisStrengthType');
		if (el && el.value && STRENGTH_TYPES.indexOf(el.value) >= 0) {
			selectedStrengthType = el.value;
		}
		return selectedStrengthType;
	}

	function writeSelectedStrengthType(type, persist) {
		if (!type || STRENGTH_TYPES.indexOf(type) < 0) type = 'type-4';
		selectedStrengthType = type;
		var el = document.getElementById('ocisStrengthType');
		if (el) el.value = type;
		// Load that type's strength into the shared slider.
		writeStrengthFor(type, readStrengthFor(type), false);
		if (persist !== false) persistStrengthByType();
		return type;
	}

	function strengthKeyForNode(node) {
		if (!node) return 'other';
		if (isCanalNode(node)) return 'canal';
		var props = node.properties || {};
		var t = props.type;
		if (t == null || t === '') {
			var tag = String(node.tag || '');
			var m = tag.match(/type-?(\d+)/i);
			if (m) t = m[1];
		}
		if (t != null && String(t).trim() !== '' && isFinite(Number(t))) {
			var key = 'type-' + String(Number(t));
			if (key === 'type-0' || key === 'type-4') return key;
		}
		return 'other';
	}

	function readStubRadius() {
		return readParam('stubRadius');
	}
	function writeStubRadius(v, persist) {
		return writeParam('stubRadius', v, persist);
	}
	function readStubSnap() {
		return readParam('stubSnap');
	}
	function writeStubSnap(v, persist) {
		return writeParam('stubSnap', v, persist);
	}
	function readStubPull() {
		return readParam('stubPull');
	}
	function writeStubPull(v, persist) {
		return writeParam('stubPull', v, persist);
	}
	function readSpatialRepulse() {
		return readParam('spatialRepulse');
	}
	function writeSpatialRepulse(v, persist) {
		return writeParam('spatialRepulse', v, persist);
	}

	/**
	 * Tunable force params. Each has value + configurable slider ceiling (上限).
	 * Hard absoluteMax prevents absurd inputs; slider max is user-editable below that.
	 */
	var SPATIAL_PARAMS = {
		strength: {
			id: 'ocisSpatialStrength', valId: 'ocisSpatialStrengthVal', maxId: 'ocisSpatialStrengthMax',
			key: STRENGTH_KEY, maxKey: STRENGTH_KEY + 'Max',
			min: 0.05, def: 0.8, defMax: 5, absoluteMax: 100, step: 0.05, digits: 2
		},
		stubRadius: {
			id: 'ocisStubRadius', valId: 'ocisStubRadiusVal', maxId: 'ocisStubRadiusMax',
			key: STUB_RADIUS_KEY, maxKey: STUB_RADIUS_KEY + 'Max',
			min: 0, def: 2, defMax: 40, absoluteMax: 500, step: 0.5, digits: 1
		},
		stubSnap: {
			id: 'ocisStubSnap', valId: 'ocisStubSnapVal', maxId: 'ocisStubSnapMax',
			key: STUB_SNAP_KEY, maxKey: STUB_SNAP_KEY + 'Max',
			min: 0, def: 0.75, defMax: 1, absoluteMax: 1, step: 0.01, digits: 2
		},
		stubPull: {
			id: 'ocisStubPull', valId: 'ocisStubPullVal', maxId: 'ocisStubPullMax',
			key: STUB_PULL_KEY, maxKey: STUB_PULL_KEY + 'Max',
			min: 1, def: 6, defMax: 20, absoluteMax: 500, step: 0.5, digits: 1
		},
		spatialRepulse: {
			id: 'ocisSpatialRepulse', valId: 'ocisSpatialRepulseVal', maxId: 'ocisSpatialRepulseMax',
			key: SPATIAL_REPULSE_KEY, maxKey: SPATIAL_REPULSE_KEY + 'Max',
			min: 0, def: 0.004, defMax: 0.08, absoluteMax: 5, step: 0.001, digits: 3
		}
	};

	function roundTo(v, step) {
		if (!step || step <= 0) return v;
		return Math.round(v / step) * step;
	}

	function formatParam(p, v) {
		if (p.digits === 0) return String(Math.round(v));
		return Number(v).toFixed(p.digits);
	}

	function readParamMax(name) {
		var p = SPATIAL_PARAMS[name];
		if (!p) return 1;
		var el = document.getElementById(p.maxId);
		var v = el ? Number(el.value) : Number(localStorage.getItem(p.maxKey));
		if (!isFinite(v) || v <= 0) v = p.defMax;
		v = Math.max(p.min + p.step, Math.min(p.absoluteMax, v));
		return v;
	}

	function writeParamMax(name, v, persist) {
		var p = SPATIAL_PARAMS[name];
		if (!p) return 1;
		if (!isFinite(v)) v = readParamMax(name);
		v = Math.max(p.min + p.step, Math.min(p.absoluteMax, v));
		v = roundTo(v, p.step);
		var maxEl = document.getElementById(p.maxId);
		if (maxEl) maxEl.value = String(v);
		var range = document.getElementById(p.id);
		if (range) {
			range.max = String(v);
			var cur = Number(range.value);
			if (isFinite(cur) && cur > v) {
				range.value = String(v);
				writeParam(name, v, persist !== false);
			}
		}
		if (persist !== false) {
			try { localStorage.setItem(p.maxKey, String(v)); } catch (e) { /* ignore */ }
		}
		return v;
	}

	function readParam(name) {
		if (name === 'strength') return readStrength();
		var p = SPATIAL_PARAMS[name];
		if (!p) return 0;
		var max = readParamMax(name);
		var el = document.getElementById(p.id);
		var v = el ? Number(el.value) : Number(localStorage.getItem(p.key));
		if (!isFinite(v)) v = p.def;
		return Math.max(p.min, Math.min(max, v));
	}

	function writeParam(name, v, persist) {
		if (name === 'strength') return writeStrength(v, persist);
		var p = SPATIAL_PARAMS[name];
		if (!p) return 0;
		var max = readParamMax(name);
		if (!isFinite(v)) v = readParam(name);
		v = roundTo(Math.max(p.min, Math.min(max, v)), p.step);
		var el = document.getElementById(p.id);
		if (el) {
			el.max = String(max);
			el.value = String(v);
		}
		var lab = document.getElementById(p.valId);
		if (lab) lab.textContent = formatParam(p, v);
		if (persist !== false) {
			try { localStorage.setItem(p.key, String(v)); } catch (e) { /* ignore */ }
		}
		return v;
	}

	function syncSpatialForceUi() {
		Object.keys(SPATIAL_PARAMS).forEach(function (name) {
			writeParamMax(name, readParamMax(name), false);
		});
		writeSelectedStrengthType(selectedStrengthType, false);
		writeParam('stubRadius', readParam('stubRadius'), false);
		writeParam('stubSnap', readParam('stubSnap'), false);
		writeParam('stubPull', readParam('stubPull'), false);
		writeParam('spatialRepulse', readParam('spatialRepulse'), false);
	}

	function setBusy(on, text) {
		busy = !!on;
		var btn = document.getElementById('ocisSpatialLayout');
		if (!btn) return;
		btn.disabled = busy;
		btn.classList.toggle('active', busy || spatialActive);
		var label = btn.querySelector('.ocis-spatial-label');
		if (label) {
			if (busy) label.textContent = text || '布局中…';
			else label.textContent = spatialActive ? '空间分布中' : '空间分布';
		}
	}

	function persistFlags() {
		try {
			localStorage.setItem(SHOW_CENTER_KEY, showScaleCenter ? '1' : '0');
			localStorage.setItem(SHOW_SHP_KEY, showShpLayer ? '1' : '0');
			localStorage.setItem(SHOW_ATTRACT_KEY, showAttractLayer ? '1' : '0');
		} catch (e) { /* ignore */ }
		syncToggleUi();
	}

	function overlayWanted() {
		return showShpLayer || showScaleCenter || showAttractLayer;
	}

	function forceKindOn(kind) {
		return forceKinds.has(kind);
	}

	function persistForceKinds() {
		try {
			localStorage.setItem(FORCE_KIND_KEY, JSON.stringify(Array.from(forceKinds)));
		} catch (e) { /* ignore */ }
		syncForceKindUi();
	}

	function loadForceKinds() {
		forceKinds = new Set(FORCE_KINDS);
		try {
			var raw = localStorage.getItem(FORCE_KIND_KEY);
			if (raw) {
				var arr = JSON.parse(raw);
				if (Array.isArray(arr)) {
					forceKinds = new Set();
					arr.forEach(function (k) {
						if (FORCE_KINDS.indexOf(k) >= 0) forceKinds.add(k);
					});
				}
			}
		} catch (e) { /* ignore */ }
		syncForceKindUi();
	}

	function syncForceKindUi() {
		var menu = document.getElementById('ocisForceKindMenu');
		if (menu) {
			menu.querySelectorAll('input[data-force-kind]').forEach(function (inp) {
				inp.checked = forceKinds.has(inp.getAttribute('data-force-kind'));
			});
		}
		var sum = document.getElementById('ocisForceKindSummary');
		if (sum) {
			var n = forceKinds.size;
			sum.classList.toggle('active', n > 0 && n < FORCE_KINDS.length);
			sum.innerHTML = n === FORCE_KINDS.length
				? '<i class="ph-graph-bold"></i> 力导类型'
				: ('<i class="ph-graph-bold"></i> 力导类型·' + n);
		}
	}

	function syncToggleUi() {
		var c = document.getElementById('ocisToggleScaleCenter');
		if (c) {
			c.classList.toggle('active', showScaleCenter);
			c.textContent = showScaleCenter ? 'On' : 'Off';
		}
		var s = document.getElementById('ocisToggleShpLayer');
		if (s) {
			s.classList.toggle('active', showShpLayer);
			s.textContent = showShpLayer ? 'On' : 'Off';
		}
		var tb = document.getElementById('ocisShpLayerBtn');
		if (tb) {
			tb.classList.toggle('active', showShpLayer);
			tb.title = showShpLayer
				? ('SHP 图层开 · ' + (mappedShp.length || 0) + ' 点')
				: '显示/隐藏 SHP 映射位置图层';
		}
		var a = document.getElementById('ocisToggleAttractLayer');
		if (a) {
			a.classList.toggle('active', showAttractLayer);
			a.textContent = showAttractLayer ? 'On' : 'Off';
		}
		var ab = document.getElementById('ocisAttractLayerBtn');
		if (ab) {
			ab.classList.toggle('active', showAttractLayer);
			ab.title = showAttractLayer
				? '吸引虚线开 · 再点关闭'
				: '用虚线显示吸引关系（SHP / 渠段 / 内边界）';
		}
		if (overlay) {
			overlay.style.pointerEvents = 'none'; // 覆盖层永不吃鼠标：否则会挡住画布拖动与节点悬浮卡片
			overlay.style.display = overlayWanted() ? 'block' : 'none';
		}
	}

	/**
	 * Load shp points from API if needed, map into initial topo bbox.
	 * SHP layer can be shown independently of「空间分布」attractors.
	 */
	var shpLoadPromise = null;
	function ensureShpData() {
		if (mappedShp.length) return Promise.resolve(true);
		if (rawShpAll.length && initialBBox) {
			rebuildMapped();
			return Promise.resolve(mappedShp.length > 0);
		}
		if (shpLoadPromise) return shpLoadPromise;
		var name = caseName();
		if (!name) return Promise.resolve(false);
		shpLoadPromise = (async function () {
			try {
				if (!captureInitialBBox(false)) {
					// Wait briefly for graph positions
					await new Promise(function (r) { setTimeout(r, 300); });
					if (!captureInitialBBox(false)) return false;
				}
				if (!scaleCenter && initialBBox) {
					scaleCenter = { x: initialBBox.cx, y: initialBBox.cy };
				}
				var resp = await fetch(
					'/api/graph-spatial-layout?case=' + encodeURIComponent(name) + '&_=' + Date.now(),
					{ cache: 'no-store' }
				);
				lastShpUrl = '/api/graph-spatial-layout?case=' + name;
				var data = await resp.json();
				if (!resp.ok || !data || data.error) {
					lastShpError = 'HTTP ' + resp.status + (data && data.error ? ' · ' + data.error : '');
					console.warn('SHP layer load failed', resp.status, data && data.error, lastShpUrl);
					spatialToast('空间分布：取 SHP 底图失败（' + lastShpError + '），再点按钮会重试', true);
					return false;
				}
				rawShpAll = [];
				var layer = data.shpLayer || data.shpPoints || [];
				if (Array.isArray(layer) && layer.length) {
					layer.forEach(function (p) {
						if (!p) return;
						var x = Number(p.x), y = Number(p.y);
						if (!isFinite(x) || !isFinite(y)) return;
						rawShpAll.push({ name: String(p.name || ''), x: x, y: y });
					});
				}
				// Fallback: matched gate targets
				if (!rawShpAll.length && data.targets) {
					Object.keys(data.targets).forEach(function (nm) {
						var p = data.targets[nm];
						if (!p) return;
						var x = Number(p.x), y = Number(p.y);
						if (!isFinite(x) || !isFinite(y)) return;
						rawShpAll.push({ name: nm, x: x, y: y });
					});
				}
				if (!rawGateGis && data.targets) {
					rawGateGis = {};
					Object.keys(data.targets).forEach(function (nm) {
						var p = data.targets[nm];
						if (!p) return;
						var x = Number(p.x), y = Number(p.y);
						if (!isFinite(x) || !isFinite(y)) return;
						rawGateGis[nm] = {
							x: x,
							y: y,
							shpName: String(p.shpName || nm).trim()
						};
					});
				}
				rebuildMapped();
				console.log('SHP layer ready', mappedShp.length, 'pts', initialBBox);
				return mappedShp.length > 0;
			} catch (err) {
				lastShpError = (err && err.message) ? err.message : String(err);
				console.warn('SHP layer load error', err, lastShpUrl);
				spatialToast('空间分布：SHP 底图加载出错（' + lastShpError + '）', true);
				return false;
			} finally {
				shpLoadPromise = null;
			}
		})();
		return shpLoadPromise;
	}

	function setShpVisible(on) {
		showShpLayer = !!on;
		persistFlags();
		if (showShpLayer) {
			startPaintLoop();
			ensureShpData().then(function (ok) {
				syncToggleUi();
				if (!ok) console.warn('SHP layer: no points to show');
			});
		} else {
			syncToggleUi();
		}
	}

	function setAttractVisible(on) {
		showAttractLayer = !!on;
		persistFlags();
		if (showAttractLayer) {
			startPaintLoop();
			if (forceKindOn('shp')) ensureShpData();
		} else {
			syncToggleUi();
		}
	}

	function collectAttractLinks() {
		var links = [];
		var g = gObj();
		var graph = graphOf(g);
		if (!g || !graph) return links;
		if (forceKindOn('shp') && !forceTargets && (rawShpAll.length || rawGateGis) && initialBBox) {
			rebuildMapped();
		}
		var byName = Object.create(null);
		graph.activeNodeIds().forEach(function (id) {
			var node = graph.getNode(id);
			if (!node) return;
			var name = nodeDisplayName(node);
			if (name) byName[name] = node;
		});
		function posOf(id) {
			var x = graph.positions[id * 2];
			var y = graph.positions[id * 2 + 1];
			if (!isFinite(x) || !isFinite(y)) return null;
			return { x: x, y: y };
		}
		if (forceKindOn('shp')) {
			var shpSrc = shpTargetMap();
			if (!Object.keys(shpSrc).length) shpSrc = null;
			if (shpSrc) {
				Object.keys(shpSrc).forEach(function (name) {
					var node = byName[name];
					var tgt = shpSrc[name];
					if (!node || !tgt || isCanalNode(node) || !layerShowsNode(node.id)) return;
					var p = posOf(node.id);
					if (!p) return;
					links.push({ kind: 'shp', x0: p.x, y0: p.y, x1: tgt.x, y1: tgt.y });
				});
			}
		}
		if (forceKindOn('canal')) {
			graph.activeNodeIds().forEach(function (id) {
				var node = graph.getNode(id);
				if (!isCanalNode(node)) return;
				var props = node.properties || {};
				var sNode = byName[String(props.source || '').trim()];
				var tNode = byName[String(props.target || '').trim()];
				var p = posOf(id);
				if (!p) return;
				if (!layerShowsNode(id)) return;
				if (sNode && layerShowsNode(sNode.id)) {
					var sp = posOf(sNode.id);
					if (sp) links.push({ kind: 'canal', x0: p.x, y0: p.y, x1: sp.x, y1: sp.y });
				}
				if (tNode && layerShowsNode(tNode.id)) {
					var tp = posOf(tNode.id);
					if (tp) links.push({ kind: 'canal', x0: p.x, y0: p.y, x1: tp.x, y1: tp.y });
				}
			});
		}
		if (forceKindOn('stub')) {
			var parentOf = buildStubParents(graph);
			Object.keys(parentOf).forEach(function (stubIdStr) {
				var stubId = Number(stubIdStr);
				var parentId = parentOf[stubId];
				var stub = graph.getNode(stubId);
				if (!stub || isCanalNode(stub)) return;
				if (forceTargets && forceTargets[nodeDisplayName(stub)]) return;
				var attractId = resolveStubAttractId(g, graph, stubId, parentId);
				var a = posOf(attractId);
				var s = posOf(stubId);
				if (!a || !s) return;
				if (!layerShowsNode(stubId) || !layerShowsNode(attractId)) return;
				links.push({ kind: 'stub', x0: s.x, y0: s.y, x1: a.x, y1: a.y });
			});
		}
		return links;
	}

	function makeBox(minX, maxX, minY, maxY, padFrac) {
		var w = Math.max(maxX - minX, 1);
		var h = Math.max(maxY - minY, 1);
		var pad = padFrac == null ? 0.05 : padFrac;
		return {
			minX: minX + w * pad,
			maxX: maxX - w * pad,
			minY: minY + h * pad,
			maxY: maxY - h * pad,
			cx: (minX + maxX) / 2,
			cy: (minY + maxY) / 2,
			w: w * (1 - 2 * pad),
			h: h * (1 - 2 * pad)
		};
	}

	/** Capture force-layout AABB once = 初始框. SHP always maps into this box. */
	function captureInitialBBox(force) {
		if (layoutBBox && !force) {
			initialBBox = layoutBBox;
			window.__ocisInitialBBox = initialBBox;
			return layoutBBox;
		}
		var g = gObj();
		var graph = graphOf(g);
		if (!graph) return null;
		var minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
		var n = 0;
		graph.activeNodeIds().forEach(function (id) {
			var x = graph.positions[id * 2];
			var y = graph.positions[id * 2 + 1];
			if (!isFinite(x) || !isFinite(y)) return;
			if (x < minX) minX = x;
			if (x > maxX) maxX = x;
			if (y < minY) minY = y;
			if (y > maxY) maxY = y;
			n += 1;
		});
		if (!n || !isFinite(minX)) return null;
		layoutBBox = makeBox(minX, maxX, minY, maxY, 0.05);
		initialBBox = layoutBBox;
		spatialFrame = null;
		if (!scaleCenter) {
			scaleCenter = { x: layoutBBox.cx, y: layoutBBox.cy };
		}
		window.__ocisInitialBBox = initialBBox;
		return layoutBBox;
	}

	function resetScaleCenter() {
		if (!layoutBBox) captureInitialBBox(false);
		if (!layoutBBox) return;
		scaleCenter = { x: layoutBBox.cx, y: layoutBBox.cy };
		rebuildMapped();
	}

	/**
	 * GIS → 初始框: uniform shrink into layoutBBox about scaleCenter.
	 * 缩放=1 → every SHP marker inside the dashed 初始框.
	 * 缩放 multiplies about center (may leave box if >1).
	 * Attract targets = these displayed marker positions.
	 */
	function buildMapper() {
		var box = layoutBBox || initialBBox;
		var center = scaleCenter;
		if (!center && box) center = { x: box.cx, y: box.cy };
		if (!box || !center) return null;
		var pts = [];
		if (rawGateGis) {
			Object.keys(rawGateGis).forEach(function (nm) {
				var p = rawGateGis[nm];
				if (!p) return;
				var x = Number(p.x), y = Number(p.y);
				if (!isFinite(x) || !isFinite(y)) return;
				pts.push({ x: x, y: y });
			});
		}
		rawShpAll.forEach(function (p) {
			var x = Number(p.x), y = Number(p.y);
			if (!isFinite(x) || !isFinite(y)) return;
			pts.push({ x: x, y: y });
		});
		if (!pts.length) return null;

		var gMinX = Infinity, gMaxX = -Infinity, gMinY = Infinity, gMaxY = -Infinity;
		pts.forEach(function (p) {
			if (p.x < gMinX) gMinX = p.x;
			if (p.x > gMaxX) gMaxX = p.x;
			if (p.y < gMinY) gMinY = p.y;
			if (p.y > gMaxY) gMaxY = p.y;
		});
		var gdx = Math.max(gMaxX - gMinX, 1e-9);
		var gdy = Math.max(gMaxY - gMinY, 1e-9);
		var gcx = (gMinX + gMaxX) / 2;
		var gcy = (gMinY + gMaxY) / 2;
		var sUni = Math.min(box.w / gdx, box.h / gdy);
		var s = sUni * readScale();
		return {
			map: function (gx, gy) {
				return {
					x: center.x + (gx - gcx) * s,
					y: center.y + (gy - gcy) * s
				};
			},
			sUni: sUni,
			s: s,
			gcx: gcx,
			gcy: gcy
		};
	}

	function rebuildMapped() {
		var mapper = buildMapper();
		forceTargets = null;
		mappedShp = [];
		if (!mapper) return;
		// 缩放后图层上画出来的点 = 吸引目标
		var byShpName = Object.create(null);
		rawShpAll.forEach(function (p) {
			var m = mapper.map(Number(p.x), Number(p.y));
			var entry = { name: p.name, x: m.x, y: m.y };
			mappedShp.push(entry);
			if (p.name) byShpName[p.name] = entry;
		});
		if (rawGateGis) {
			forceTargets = {};
			Object.keys(rawGateGis).forEach(function (nm) {
				var p = rawGateGis[nm];
				if (!p) return;
				var shpNm = String(p.shpName || nm).trim();
				var shown = (shpNm && byShpName[shpNm]) || byShpName[nm];
				if (shown) {
					forceTargets[nm] = { x: shown.x, y: shown.y, shpName: shown.name };
					return;
				}
				var m = mapper.map(Number(p.x), Number(p.y));
				forceTargets[nm] = { x: m.x, y: m.y, shpName: shpNm || nm };
			});
		}
		// 初始框 never replaced by SHP extent
		if (layoutBBox) {
			initialBBox = layoutBBox;
			window.__ocisInitialBBox = initialBBox;
		}
		spatialFrame = null;
		window.__ocisSpatialTargets = forceTargets;
		window.__ocisMappedShp = mappedShp;
	}

	/** Stamp type=4 onto node.properties from edge CSV type (GraphGPU nodes lack type by default). */
	function stampType4FromEdges() {
		var g = gObj();
		var graph = graphOf(g);
		if (!graph || typeof graph.activeEdgeIds !== 'function') return 0;
		var byName = Object.create(null);
		graph.activeNodeIds().forEach(function (id) {
			var node = graph.getNode(id);
			if (!node) return;
			var props = node.properties || (node.properties = {});
			var name = String(props.name || props.title || '').trim();
			if (name) byName[name] = node;
		});
		var marked = Object.create(null);
		function mark(name) {
			if (!name || marked[name]) return;
			var node = byName[name];
			if (!node) return;
			if (!node.properties) node.properties = {};
			node.properties.type = 4;
			marked[name] = true;
		}
		graph.activeEdgeIds().forEach(function (eid) {
			var e = graph.getEdge(eid);
			if (!e) return;
			var p = e.properties || {};
			var typ = Number(p.type != null ? p.type : e.tag);
			if (typ !== 4) return;
			var ctype = String(p.ConnectionType || e.tag || '').trim().toLowerCase();
			var s = String(p.source || '').trim();
			var t = String(p.target || '').trim();
			if (ctype === 'indirect') {
				mark(s);
				if (t && /节制/.test(t)) mark(t);
			} else {
				mark(t || s);
			}
		});
		return Object.keys(marked).length;
	}

	function nodeIsType4(node) {
		if (!node) return false;
		var props = node.properties || {};
		var t = props.type != null ? props.type : null;
		if (t != null && t !== '') {
			if (String(t).trim() === '4' || Number(t) === 4) return true;
		}
		var tag = String(node.tag || '').trim();
		if (tag === '4' || tag === 'type-4' || /type-?4$/i.test(tag)) return true;
		return false;
	}

	var spatialActive = false;
	var savedPhysics = null;
	var FREE_FORCE_KEY = 'ocisSpatialFreeForceTypes';
	/** @type {Record<number,{x:number,y:number}>} frozen positions for non-free unmatched nodes */
	var frozenPos = Object.create(null);
	/** @type {Set<string>} */
	var freeForceTypes = new Set();
	/** Rest length frozen when free-force turns on. Chasing the live spacing removes the spring pull. */
	var freeSpringLength = 0;
	/** Original GraphGPU stops at 1000 steps. The keep-alive otherwise ticks forever. */
	var freeForceSteps = 0;
	var FREE_FORCE_MAX_STEPS = 1000;
	/** 设了「运动时长」时，自由力导按时间停（不再受 1000 步 / 收敛即停限制）。 */
	var freeForceEndsAt = 0;
	var freeForceNotified = false;
	var PACE_KEY = 'ocisTopoPace';
	var pacePrefs = { mode: 'auto', targetFps: 60, theta: 0.3, extraSpring: true };

	function loadPacePrefs() {
		try {
			var raw = JSON.parse(localStorage.getItem(PACE_KEY) || 'null');
			if (!raw || typeof raw !== 'object') return;
			if (raw.mode === 'auto' || raw.mode === '1' || raw.mode === '2' || raw.mode === '3') pacePrefs.mode = raw.mode;
			if (isFinite(Number(raw.targetFps))) pacePrefs.targetFps = Math.max(30, Math.min(120, Number(raw.targetFps)));
			if (isFinite(Number(raw.theta))) pacePrefs.theta = Math.max(0.1, Math.min(1.5, Number(raw.theta)));
			if (typeof raw.extraSpring === 'boolean') pacePrefs.extraSpring = raw.extraSpring;
		} catch (e) { /* ignore */ }
	}

	function persistPacePrefs() {
		try { localStorage.setItem(PACE_KEY, JSON.stringify(pacePrefs)); } catch (e) { /* ignore */ }
	}

	function syncPaceUi() {
		var mode = document.getElementById('ocisPacePasses');
		if (mode) mode.value = pacePrefs.mode;
		var fps = document.getElementById('ocisPaceFps');
		var fpsVal = document.getElementById('ocisPaceFpsVal');
		if (fps) fps.value = String(pacePrefs.targetFps);
		if (fpsVal) fpsVal.textContent = String(pacePrefs.targetFps);
		var theta = document.getElementById('ocisPaceTheta');
		var thetaVal = document.getElementById('ocisPaceThetaVal');
		if (theta) theta.value = String(pacePrefs.theta);
		if (thetaVal) thetaVal.textContent = pacePrefs.theta.toFixed(2);
		var extra = document.getElementById('ocisPaceExtra');
		if (extra) extra.checked = pacePrefs.extraSpring !== false;
	}

	function applyPaceTheta(layout) {
		if (!layout || !layout.config || !isFinite(pacePrefs.theta)) return;
		layout.config.barnesHutTheta = pacePrefs.theta;
	}
	/** vis.js / GraphGPU defaults (CPU Sr and GPU compute shader share these). */
	var GRAPH_FORCE = {
		gravitationalConstant: -0.25,
		springConstant: 0.06,
		centralGravity: 0.012,
		damping: 0.18,
		timestep: 0.35,
		maxVelocity: 0.06
	};

	function applyGraphForce() {
		var g = gObj();
		if (!g || !g.layout || !g.layout.config) return;
		var c = g.layout.config;
		c.gravitationalConstant = GRAPH_FORCE.gravitationalConstant;
		c.springConstant = GRAPH_FORCE.springConstant;
		c.centralGravity = GRAPH_FORCE.centralGravity;
		c.damping = GRAPH_FORCE.damping;
		c.timestep = GRAPH_FORCE.timestep;
		c.maxVelocity = GRAPH_FORCE.maxVelocity;
		c.centralGravity = GRAPH_FORCE.centralGravity;
		// 原默认 0.2 是单位坐标。这张图边长大约是它的几十倍，直接用 0.2 会把节点叠在一起。
		// 打开时按当前边长固定一次，之后不再跟着变长。
		if (!(freeSpringLength > 0)) {
			var L0 = springLengthFromPositions();
			freeSpringLength = L0 > 1 ? L0 : 8;
		}
		c.springLength = freeSpringLength;
		c.maxIterations = 1000;
	}

	function loadFreeForceTypes() {
		freeForceTypes = new Set();
		try {
			var raw = localStorage.getItem(FREE_FORCE_KEY);
			if (raw) {
				JSON.parse(raw).forEach(function (k) {
					if (k) freeForceTypes.add(String(k));
				});
			}
		} catch (e) { /* ignore */ }
		syncFreeForceUi();
	}

	function persistFreeForceTypes() {
		try {
			localStorage.setItem(FREE_FORCE_KEY, JSON.stringify(Array.from(freeForceTypes)));
		} catch (e) { /* ignore */ }
		syncFreeForceUi();
	}

	function syncFreeForceUi() {
		var menu = document.getElementById('ocisFreeForceMenu');
		if (!menu) return;
		menu.querySelectorAll('input[data-free]').forEach(function (inp) {
			var key = inp.getAttribute('data-free');
			inp.checked = freeForceTypes.has(key);
		});
		var sum = document.querySelector('#ocisFreeForceWrap > summary');
		if (sum) {
			var n = freeForceTypes.size;
			sum.innerHTML = n
				? ('<i class="ph-faders-bold"></i> 自由力导·' + n)
				: '<i class="ph-faders-bold"></i> 自由力导';
		}
	}

	function nodeTypeKey(node) {
		if (!node) return 'other';
		if (isCanalNode(node)) return 'canal';
		var props = node.properties || {};
		var t = props.type;
		if (t == null || t === '') {
			var tag = String(node.tag || '');
			var m = tag.match(/type-?(\d+)/i);
			if (m) t = m[1];
		}
		if (t != null && String(t).trim() !== '' && isFinite(Number(t))) {
			return 'type-' + String(Number(t));
		}
		return 'other';
	}

	function isShpAnchorName(name) {
		return !!(forceTargets && name && forceTargets[name]);
	}

	function allowFreeForce(category) {
		return freeForceTypes.has(category);
	}

	/** Rebuild freeze set: unmatched + not in free-force allowlist stay put. */
	function rebuildFrozenNodes() {
		frozenPos = Object.create(null);
		var g = gObj();
		var graph = graphOf(g);
		if (!g || !graph) return;
		var stubParents = buildStubParents(graph);
		var namedFree = { canal: 1, stub: 1, 'type-0': 1, 'type-2': 1, 'type-4': 1, 'type-6': 1 };
		graph.activeNodeIds().forEach(function (id) {
			var node = graph.getNode(id);
			if (!node) return;
			var name = nodeDisplayName(node);
			// SHP-matched anchors always move toward shp (unless that type is free-force)
			if (isShpAnchorName(name)) {
				var shpCat = nodeTypeKey(node);
				if (allowFreeForce(shpCat) || allowFreeForce('other')) {
					if (typeof g.unpinNode === 'function') g.unpinNode(id);
					else if (g.layout && g.layout.pinned) g.layout.pinned.delete(id);
					return;
				}
				if (typeof g.unpinNode === 'function') g.unpinNode(id);
				return;
			}
			var isStub = stubParents[id] != null && !isCanalNode(node);
			var cat = isStub ? 'stub' : nodeTypeKey(node);

			// Hierarchy followers (when not marked free): move via attractors, not frozen
			if (cat === 'canal' && !allowFreeForce('canal')) {
				if (typeof g.unpinNode === 'function') g.unpinNode(id);
				else if (g.layout && g.layout.pinned) g.layout.pinned.delete(id);
				return;
			}
			if (cat === 'stub' && !allowFreeForce('stub')) {
				if (typeof g.unpinNode === 'function') g.unpinNode(id);
				else if (g.layout && g.layout.pinned) g.layout.pinned.delete(id);
				return;
			}

			// User-allowed free force
			if (allowFreeForce(cat)) {
				if (typeof g.unpinNode === 'function') g.unpinNode(id);
				else if (g.layout && g.layout.pinned) g.layout.pinned.delete(id);
				return;
			}
			if (allowFreeForce('other') && !namedFree[cat]) {
				if (typeof g.unpinNode === 'function') g.unpinNode(id);
				else if (g.layout && g.layout.pinned) g.layout.pinned.delete(id);
				return;
			}

			// Default: freeze unmatched (一干渠尾 / 出口节制闸 without shp, etc.)
			var x = graph.positions[id * 2];
			var y = graph.positions[id * 2 + 1];
			if (!isFinite(x) || !isFinite(y)) return;
			frozenPos[id] = { x: x, y: y };
			if (typeof g.pinNode === 'function') g.pinNode(id);
			else if (g.layout && g.layout.pinned) g.layout.pinned.add(id);
		});
	}

	function applyFrozenNodes() {
		var g = gObj();
		var graph = graphOf(g);
		if (!g || !graph || !g.layout) return;
		var vel = g.layout.velocities;
		Object.keys(frozenPos).forEach(function (idStr) {
			var id = Number(idStr);
			var p = frozenPos[id];
			if (!p) return;
			graph.positions[id * 2] = p.x;
			graph.positions[id * 2 + 1] = p.y;
			if (vel) {
				vel[id * 2] = 0;
				vel[id * 2 + 1] = 0;
			}
			if (g.layout.pinned) g.layout.pinned.add(id);
		});
		graph.dirtyNodes = true;
		graph.dirtyEdges = true;
	}

	function clearFrozenNodes() {
		var g = gObj();
		Object.keys(frozenPos).forEach(function (idStr) {
			var id = Number(idStr);
			if (g && typeof g.unpinNode === 'function') g.unpinNode(id);
		});
		frozenPos = Object.create(null);
	}

	function setSpatialButtonActive(on) {
		var btn = document.getElementById('ocisSpatialLayout');
		if (!btn) return;
		btn.classList.toggle('active', !!on);
		btn.setAttribute('aria-pressed', on ? 'true' : 'false');
		var label = btn.querySelector('.ocis-spatial-label');
		if (label && !busy) label.textContent = on ? '空间分布中' : '空间分布';
	}

	function softenPhysicsForSpatial() {
		var g = gObj();
		if (!g || !g.layout || !g.layout.config) return;
		var c = g.layout.config;
		if (!savedPhysics) {
			savedPhysics = {
				gravitationalConstant: c.gravitationalConstant,
				springLength: c.springLength,
				springConstant: c.springConstant,
				centralGravity: c.centralGravity,
				damping: c.damping,
				maxVelocity: c.maxVelocity,
				timestep: c.timestep
			};
		}
		var stubR = readStubRadius();
		var sizeF = 1;
		if (window.__ocisNodeSizeByTag && typeof window.__ocisNodeSizeByTag.sizeScaleFactor === 'function') {
			sizeF = window.__ocisNodeSizeByTag.sizeScaleFactor() || 1;
		}
		var posL = springLengthFromPositions();
		var freeOn = freeForceTypes && freeForceTypes.size > 0;
		if (freeOn) {
			applyGraphForce();
		} else {
			freeSpringLength = 0;
			c.gravitationalConstant = 0;
			c.springLength = posL > 0 ? posL : Math.max(1, stubR * 1.02 + 0.5) * sizeF;
			c.springConstant = 0;
			c.centralGravity = 0;
			c.damping = 0.85;
			c.maxVelocity = 28;
			c.timestep = 0.5;
		}
	}

	function restorePhysics() {
		var g = gObj();
		if (!g || !g.layout || !g.layout.config || !savedPhysics) return;
		Object.keys(savedPhysics).forEach(function (k) {
			g.layout.config[k] = savedPhysics[k];
		});
		syncGpuSpringFromPositions();
		disableGlobalSprings();
		if (window.__ocisNodeSizeByTag && typeof window.__ocisNodeSizeByTag.syncSpacing === 'function') {
			window.__ocisNodeSizeByTag.syncSpacing();
		}
	}

	function isCanalNode(node) {
		if (!node) return false;
		var props = node.properties || {};
		var kind = String(props.kind || node.tag || '').trim();
		var name = String(props.name || props.title || '').trim();
		return kind === '渠段' || node.tag === '渠段' || /^渠段-/.test(name);
	}

	function nodeDisplayName(node) {
		if (!node) return '';
		var props = node.properties || {};
		return String(props.name || props.title || '').trim();
	}

	function nodePosOf(graph, id) {
		var x = graph.positions[id * 2];
		var y = graph.positions[id * 2 + 1];
		if (!isFinite(x) || !isFinite(y)) return null;
		return { x: x, y: y };
	}

	function writePos(graph, id, x, y) {
		if (!graph || !isFinite(x) || !isFinite(y)) return;
		if (typeof graph.setNodePosition === 'function') graph.setNodePosition(id, x, y);
		else {
			graph.positions[id * 2] = x;
			graph.positions[id * 2 + 1] = y;
			graph.dirtyNodes = true;
			graph.dirtyEdges = true;
		}
	}

	var savedZoomMin = null;

	function allowCameraForShp() {
		var g = gObj();
		if (!g || !g.camera || !forceTargets) return;
		var names = Object.keys(forceTargets);
		if (names.length < 2) return;
		var minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
		names.forEach(function (nm) {
			var p = forceTargets[nm];
			if (!p) return;
			if (p.x < minX) minX = p.x;
			if (p.x > maxX) maxX = p.x;
			if (p.y < minY) minY = p.y;
			if (p.y > maxY) maxY = p.y;
		});
		var w = Math.max(maxX - minX, 1) * 1.3;
		var h = Math.max(maxY - minY, 1) * 1.3;
		var cam = g.camera;
		var need = Math.min(
			2 * 0.85 * (cam.aspectRatio || 1) / w,
			2 * 0.85 / h
		);
		if (!(need > 0) || !isFinite(need)) return;
		if (savedZoomMin == null) savedZoomMin = cam.zoomMin;
		cam.zoomMin = Math.min(cam.zoomMin, need * 0.45);
	}

	function restoreCameraZoomMin() {
		var g = gObj();
		if (g && g.camera && savedZoomMin != null) g.camera.zoomMin = savedZoomMin;
		savedZoomMin = null;
	}

	function fitGraphView() {
		var g = gObj();
		if (!g) return;
		// 初始框尺度下默认相机足够；缩放>1 才放宽 zoomMin
		if (readScale() > 1.05) allowCameraForShp();
		if (typeof g.fitView === 'function') g.fitView(0.15);
	}

	function gisMinPair(pts) {
		var minD = Infinity;
		var i, j, d;
		for (i = 0; i < pts.length; i++) {
			for (j = i + 1; j < pts.length; j++) {
				d = Math.hypot(pts[i].x - pts[j].x, pts[i].y - pts[j].y);
				if (d > 1e-6 && d < minD) minD = d;
			}
		}
		return minD;
	}

	function distPts(a, b) {
		var dx = a.x - b.x;
		var dy = a.y - b.y;
		return Math.sqrt(dx * dx + dy * dy);
	}

	function edgeIsIndirect(e) {
		if (!e) return false;
		var tag = String(e.tag || '').toLowerCase();
		var ctype = String((e.properties && e.properties.ConnectionType) || tag || '').toLowerCase();
		return ctype === 'indirect' || tag === 'indirect';
	}

	function nameIndex(graph) {
		var byName = Object.create(null);
		graph.activeNodeIds().forEach(function (id) {
			var node = graph.getNode(id);
			var name = nodeDisplayName(node);
			if (name) byName[name] = node;
		});
		return byName;
	}

	/**
	 * 软键：全角/半角、空格、括号、大小写、结尾「闸」差异都不再影响匹配。
	 * edges.csv 与 SHP 的闸名常差一个全角括号或空格，精确匹配会整批漏掉（看起来像编码问题）。
	 */
	function softNameKey(v) {
		var s = String(v == null ? '' : v);
		if (typeof s.normalize === 'function') {
			try { s = s.normalize('NFKC'); } catch (e) { /* ignore */ }
		}
		s = s.replace(/[\s\u3000]+/g, '')
			.replace(/[（）]/g, function (m) { return m === '（' ? '(' : ')'; })
			.replace(/[·・]/g, '')
			.toLowerCase();
		return s;
	}

	/** targets 里有多少能对上图节点（精确或软键）。 */
	function countMatchedNodes() {
		var g = gObj();
		var graph = graphOf(g);
		if (!graph) return 0;
		var byName = nameIndex(graph);
		var bySoft = softIndex(graph);
		var n = 0;
		Object.keys(forceTargets || {}).forEach(function (name) {
			if (byName[name] || bySoft[softNameKey(name)]) n += 1;
		});
		return n;
	}

	/** 软键索引；同名冲突（歧义）置空，宁可不匹配也不乱配。 */	function softIndex(graph) {
		var map = Object.create(null);
		graph.activeNodeIds().forEach(function (id) {
			var node = graph.getNode(id);
			var name = nodeDisplayName(node);
			if (!name) return;
			var k = softNameKey(name);
			if (!k) return;
			if (map[k] && map[k].id !== node.id) { map[k] = null; return; }
			map[k] = node;
		});
		return map;
	}

	/** Attract targets = currently displayed SHP markers (after 缩放/scaleCenter). */
	function shpTargetMap() {
		var map = Object.create(null);
		if (forceTargets) {
			Object.keys(forceTargets).forEach(function (name) {
				var p = forceTargets[name];
				if (p && isFinite(p.x) && isFinite(p.y)) map[name] = p;
			});
		}
		return map;
	}

	function isShpAnchorNode(node) {
		if (!node || isCanalNode(node)) return false;
		var name = nodeDisplayName(node);
		if (!name) return false;
		if (forceTargets && forceTargets[name]) return true;
		if (!mappedShp || !mappedShp.length) return false;
		for (var i = 0; i < mappedShp.length; i++) {
			if (mappedShp[i] && mappedShp[i].name === name) return true;
		}
		return false;
	}

	function unpinNodeId(g, id) {
		if (!g) return;
		if (typeof g.unpinNode === 'function') g.unpinNode(id);
		else if (g.layout && g.layout.pinned && g.layout.pinned.delete) g.layout.pinned.delete(id);
	}

	function pinNodeId(g, id) {
		if (!g) return;
		if (typeof g.pinNode === 'function') g.pinNode(id);
		else if (g.layout && g.layout.pinned && g.layout.pinned.add) g.layout.pinned.add(id);
	}

	function unpinAllNodes() {
		var g = gObj();
		var graph = graphOf(g);
		if (!g || !graph) return;
		graph.activeNodeIds().forEach(function (id) { unpinNodeId(g, id); });
		frozenPos = Object.create(null);
	}

	/** Mean SHP displacement this frame — followers use this so the graph moves with GIS. */
	var lastShpDelta = { x: 0, y: 0 };

	/**
	 * SHP is the root constraint. Write matched 节制/水源 onto mapped GIS after (and
	 * before) GPU tick — otherwise origTick restores force-layout positions.
	 */
	/**
	 * 把坐标完全重合的节点错开一点。
	 * 空间分布会把多个闸吸到同一个 SHP 点，GraphGPU 的 quadtree 遇到重合点会无限递归
	 * （RangeError: Maximum call stack size exceeded），tick 抛错后自由力导直接“停”。
	 */
	function separateCoincidentNodes(graph) {
		if (!graph || typeof graph.activeNodeIds !== 'function' || !graph.positions) return 0;
		var seen = Object.create(null);
		var moved = 0;
		graph.activeNodeIds().forEach(function (id) {
			var x = Number(graph.positions[id * 2]);
			var y = Number(graph.positions[id * 2 + 1]);
			if (!isFinite(x) || !isFinite(y)) {
				writePos(graph, id, isFinite(x) ? x : 0, isFinite(y) ? y : 0);
				moved += 1;
				return;
			}
			var key = Math.round(x * 1000) + ':' + Math.round(y * 1000);
			var seenCount = seen[key] || 0;
			seen[key] = seenCount + 1;
			if (!seenCount) return;
			var eps = 0.0015 * seenCount;
			writePos(graph, id, x + (Math.random() - 0.5) * eps, y + (Math.random() - 0.5) * eps);
			moved += 1;
		});
		if (moved) {
			graph.dirtyNodes = true;
			graph.dirtyEdges = true;
		}
		return moved;
	}

	function placeShpAnchors() {
		if (!spatialActive || !forceKindOn('shp')) {
			lastShpDelta = { x: 0, y: 0 };
			return 0;
		}
		if (spatialEndsAt && Date.now() > spatialEndsAt) {
			// 只暂停运动，不取消空间分布：手动激活后它必须一直保持开启（按钮仍是高亮），
			// 否则用户会以为被系统「自动取消了」。
			spatialEndsAt = 0;
			spatialPaused = true;
			freezeSettledNodes(true); // 到点必须彻底钉住，任何情况下都不许再炸开
			var pauseG = gObj();
			if (pauseG && pauseG.layout) {
				pauseG.layout.animated = false;
				if (typeof pauseG.layout.stop === 'function') { try { pauseG.layout.stop(); } catch (eStop) { /* ignore */ } }
			}
			spatialToast('空间分布：已到设置的 ' + readDuration() + ' s，运动暂停（仍是开启状态，再点按钮才会关闭）', false);
			return 0;
		}
		var g = gObj();
		var graph = graphOf(g);
		if (!g || !graph) {
			lastShpDelta = { x: 0, y: 0 };
			return 0;
		}
		var vel = g.layout && g.layout.velocities;
		var anchors = shpTargetMap();
		var byName = nameIndex(graph);
		var bySoft = softIndex(graph);
		var gain = readAttractK();
		// 吸引线有力：每帧按剩余距离拉近（力度越大越快），贴到 0.05 内直接吸附到显示点。
		var alpha = Math.min(0.6, 0.02 + gain * 0.08);
		var n = 0;
		var sx = 0, sy = 0;
		Object.keys(anchors).forEach(function (name) {
			var node = byName[name] || bySoft[softNameKey(name)];
			if (!node || isCanalNode(node)) return;
			var sk = strengthKeyForNode(node);
			if (allowFreeForce(sk) || allowFreeForce('other')) return;
			var tgt = anchors[name];
			var x = graph.positions[node.id * 2];
			var y = graph.positions[node.id * 2 + 1];
			if (!isFinite(x) || !isFinite(y) || !tgt || !isFinite(tgt.x) || !isFinite(tgt.y)) return;
			var dx = tgt.x - x;
			var dy = tgt.y - y;
			var dist = Math.sqrt(dx * dx + dy * dy);
			var nx, ny;
			var i2 = node.id * 2;
			if (dist < 0.05) {
				nx = tgt.x;
				ny = tgt.y;
			} else {
				nx = x + dx * alpha;
				ny = y + dy * alpha;
			}
			if (vel && !keepsOwnInertia(node)) {
				vel[i2] = 0;
				vel[i2 + 1] = 0;
			}
			sx += nx - x;
			sy += ny - y;
			writePos(graph, node.id, nx, ny);
			pinNodeId(g, node.id);
			n += 1;
		});
		lastShpDelta = n ? { x: sx / n, y: sy / n } : { x: 0, y: 0 };
		if (n) {
			graph.dirtyNodes = true;
			graph.dirtyEdges = true;
			if (typeof g.markDirty === 'function') g.markDirty();
		}
		return n;
	}

	/** Everyone except SHP anchors follows the mean SHP move, then canals snap to ends. */
	function applyFollowShp() {
		if (!spatialActive) return 0;
		// 默认关闭：原来这里每帧把「所有非锚点节点」按 SHP 平均位移整体平移，
		// 闸门往外走时整张图跟着外移，闸门到位又一起停住——就是「没开自由力导却向中心外跑、几秒就停」。
		// 打开后才恢复整体跟随（老行为）。
		if (!readFollowAll()) return 0;
		var dx = lastShpDelta.x;
		var dy = lastShpDelta.y;
		if (!isFinite(dx) || !isFinite(dy)) return 0;
		if (Math.abs(dx) < 1e-8 && Math.abs(dy) < 1e-8) return 0;
		var g = gObj();
		var graph = graphOf(g);
		if (!g || !graph) return 0;
		var vel = g.layout && g.layout.velocities;
		var stubParents = forceKindOn('stub') && !allowFreeForce('stub') ? buildStubParents(graph) : Object.create(null);
		var n = 0;
		graph.activeNodeIds().forEach(function (id) {
			var node = graph.getNode(id);
			if (!node) return;
			if (isShpAnchorNode(node)) return;
			if (!nodeMayBeDriven(node)) return;
			if (stubParents[id] != null && !isCanalNode(node)) return;
			writePos(graph, id, graph.positions[id * 2] + dx, graph.positions[id * 2 + 1] + dy);
			if (vel) {
				vel[id * 2] = 0;
				vel[id * 2 + 1] = 0;
			}
			unpinNodeId(g, id);
			n += 1;
		});
		if (n) {
			graph.dirtyNodes = true;
			graph.dirtyEdges = true;
		}
		return n;
	}

	function placeCanalFollowers() {
		if (!spatialActive || !forceKindOn('canal') || allowFreeForce('canal')) return 0;
		var g = gObj();
		var graph = graphOf(g);
		if (!g || !graph) return 0;
		var vel = g.layout && g.layout.velocities;
		var byName = nameIndex(graph);
		var n = 0;
		graph.activeNodeIds().forEach(function (id) {
			var node = graph.getNode(id);
			if (!isCanalNode(node)) return;
			var props = node.properties || {};
			var sNode = byName[String(props.source || '').trim()];
			var tNode = byName[String(props.target || '').trim()];
			if (!sNode || !tNode) return;
			var sx = graph.positions[sNode.id * 2];
			var sy = graph.positions[sNode.id * 2 + 1];
			var tx = graph.positions[tNode.id * 2];
			var ty = graph.positions[tNode.id * 2 + 1];
			if (![sx, sy, tx, ty].every(isFinite)) return;
			writePos(graph, id, (sx + tx) * 0.5, (sy + ty) * 0.5);
			if (vel) {
				vel[id * 2] = 0;
				vel[id * 2 + 1] = 0;
			}
			unpinNodeId(g, id);
			n += 1;
		});
		if (n) {
			graph.dirtyNodes = true;
			graph.dirtyEdges = true;
		}
		return n;
	}

	function canalEndSpan(graph, canalNode, byName) {
		if (!canalNode) return 0;
		var props = canalNode.properties || {};
		var a = byName[String(props.source || '').trim()];
		var b = byName[String(props.target || '').trim()];
		if (!a || !b) return 0;
		var pa = nodePosOf(graph, a.id);
		var pb = nodePosOf(graph, b.id);
		if (!pa || !pb) return 0;
		return distPts(pa, pb);
	}

	/**
	 * Per-edge rest length from current node positions.
	 * 渠段: half the distance between its two end nodes (updates as gates move).
	 * direct: stub ring when 内边界吸引 is on, else current length.
	 */
	function restLengthForEdge(graph, e, byName) {
		var sNode = graph.getNode(e.source);
		var tNode = graph.getNode(e.target);
		var ps = nodePosOf(graph, e.source);
		var pt = nodePosOf(graph, e.target);
		var cur = ps && pt ? distPts(ps, pt) : 0;
		if (edgeIsIndirect(e) || isCanalNode(sNode) || isCanalNode(tNode)) {
			var canal = isCanalNode(sNode) ? sNode : (isCanalNode(tNode) ? tNode : null);
			if (canal) {
				var span = canalEndSpan(graph, canal, byName);
				if (span > 1) return span * 0.5;
			}
			return cur > 0 ? cur : 0;
		}
		if (forceKindOn('stub') && !allowFreeForce('stub')) {
			return Math.max(readStubRadius(), 1.5);
		}
		return cur > 0 ? cur : 0;
	}

	function medianOf(values) {
		if (!values.length) return 0;
		values.sort(function (a, b) { return a - b; });
		var m = Math.floor(values.length / 2);
		if (values.length % 2) return values[m];
		return (values[m - 1] + values[m]) * 0.5;
	}

	/** GPU has one springLength; drive it from current 渠段/indirect spacing (never a fixed 55). */
	function springLengthFromPositions() {
		var g = gObj();
		var graph = graphOf(g);
		if (!graph || typeof graph.activeEdgeIds !== 'function') return 0;
		var byName = nameIndex(graph);
		var canalRests = [];
		var allRests = [];
		graph.activeEdgeIds().forEach(function (eid) {
			var e = graph.getEdge(eid);
			if (!e) return;
			var L = restLengthForEdge(graph, e, byName);
			if (!(L > 0) || !isFinite(L)) return;
			allRests.push(L);
			if (edgeIsIndirect(e) || isCanalNode(graph.getNode(e.source)) || isCanalNode(graph.getNode(e.target))) {
				canalRests.push(L);
			}
		});
		var med = medianOf(canalRests.length ? canalRests : allRests);
		if (!(med > 0) || !isFinite(med)) return 0;
		return Math.max(2, Math.min(800, med));
	}

	function syncGpuSpringFromPositions() {
		var g = gObj();
		if (!g || !g.layout || !g.layout.config) return 0;
		var L = springLengthFromPositions();
		if (!(L > 0)) return 0;
		g.layout.config.springLength = L;
		window.__ocisBaseSpringLength = L;
		return L;
	}

	/** CPU Hooke springs with per-edge rest from node positions (GPU cannot). */
	function applyPerEdgeSprings() {
		var g = gObj();
		var graph = graphOf(g);
		if (!g || !graph || !g.layout) return 0;
		var vel = g.layout.velocities;
		var byName = nameIndex(graph);
		var k = 0.07;
		var n = 0;
		graph.activeEdgeIds().forEach(function (eid) {
			var e = graph.getEdge(eid);
			if (!e) return;
			if (!edgeIsIndirect(e) && forceKindOn('stub') && !allowFreeForce('stub')) return;
			var rest = restLengthForEdge(graph, e, byName);
			if (!(rest > 0)) return;
			var ps = nodePosOf(graph, e.source);
			var pt = nodePosOf(graph, e.target);
			if (!ps || !pt) return;
			var d = distPts(ps, pt);
			if (!(d > 1e-4)) return;
			var stretch = d - rest;
			if (Math.abs(stretch) < 0.15) return;
			var ux = (pt.x - ps.x) / d;
			var uy = (pt.y - ps.y) / d;
			var mag = stretch * k;
			var sNode = graph.getNode(e.source);
			var tNode = graph.getNode(e.target);
			// 自由力导的边只交给 GraphGPU 原弹簧，静止长度不跟着两端距离变长。
			if (allowFreeForce(nodeTypeKey(sNode)) || allowFreeForce(nodeTypeKey(tNode))) return;
			var srcShp = spatialActive && isShpAnchorNode(sNode);
			var tgtShp = spatialActive && isShpAnchorNode(tNode);
			if (srcShp && tgtShp) return;
			var driveS = nodeMayBeDriven(sNode) && !keepsOwnInertia(sNode);
			var driveT = nodeMayBeDriven(tNode) && !keepsOwnInertia(tNode);
			if (!driveS && !driveT) return;
			var ws = 0.5;
			var wt = 0.5;
			if (srcShp) {
				ws = 0;
				wt = 1;
			} else if (tgtShp) {
				ws = 1;
				wt = 0;
			} else if (isCanalNode(sNode) && !isCanalNode(tNode)) {
				ws = 0.85;
				wt = 0.15;
			} else if (isCanalNode(tNode) && !isCanalNode(sNode)) {
				ws = 0.15;
				wt = 0.85;
			}
			if (!driveS) ws = 0;
			if (!driveT) wt = 0;
			if (!(ws > 0) && !(wt > 0)) return;
			graph.positions[e.source * 2] = ps.x + ux * mag * ws;
			graph.positions[e.source * 2 + 1] = ps.y + uy * mag * ws;
			graph.positions[e.target * 2] = pt.x - ux * mag * wt;
			graph.positions[e.target * 2 + 1] = pt.y - uy * mag * wt;
			if (vel) {
				if (!keepsOwnInertia(sNode)) {
					vel[e.source * 2] *= 0.7;
					vel[e.source * 2 + 1] *= 0.7;
				}
				if (!keepsOwnInertia(tNode)) {
					vel[e.target * 2] *= 0.7;
					vel[e.target * 2 + 1] *= 0.7;
				}
			}
			n += 1;
		});
		if (n) {
			graph.dirtyNodes = true;
			graph.dirtyEdges = true;
		}
		return n;
	}

	/**
	 * direct 边：渠段(或闸) → 内边界(分水/入流/…)。
	 * return Map stubId → parentId
	 */
	function buildStubParents(graph) {
		var parentOf = Object.create(null);
		if (!graph || typeof graph.activeEdgeIds !== 'function') return parentOf;
		graph.activeEdgeIds().forEach(function (eid) {
			var e = graph.getEdge(eid);
			if (!e) return;
			var tag = String(e.tag || '').toLowerCase();
			var ctype = String((e.properties && e.properties.ConnectionType) || tag || '').toLowerCase();
			if (ctype === 'indirect' || tag === 'indirect') return;
			var src = e.source;
			var tgt = e.target;
			if (src == null || tgt == null) return;
			// Prefer 渠段 as parent when present
			var sNode = graph.getNode(src);
			var tNode = graph.getNode(tgt);
			if (isCanalNode(sNode) && !isCanalNode(tNode) && !nodeIsType4(tNode)) {
				parentOf[tgt] = src;
			} else if (isCanalNode(tNode) && !isCanalNode(sNode) && !nodeIsType4(sNode)) {
				parentOf[src] = tgt;
			} else if (!nodeIsType4(tNode) && !isCanalNode(tNode)) {
				parentOf[tgt] = src;
			}
		});
		return parentOf;
	}

	function resolveStubAttractId(g, graph, stubId, parentId) {
		var attractId = parentId;
		if (!isCanalNode(graph.getNode(attractId))) {
			var related = typeof g.related === 'function' ? g.related(attractId) : [];
			for (var ri = 0; ri < (related || []).length; ri++) {
				if (isCanalNode(related[ri])) {
					attractId = related[ri].id;
					break;
				}
			}
		}
		if (!isCanalNode(graph.getNode(attractId))) {
			var stubRel = typeof g.related === 'function' ? g.related(stubId) : [];
			for (var rj = 0; rj < (stubRel || []).length; rj++) {
				if (isCanalNode(stubRel[rj])) {
					attractId = stubRel[rj].id;
					break;
				}
			}
		}
		return attractId;
	}

	/**
	 * After GPU springs (global rest-length ~55 on every edge, including direct),
	 * snap 内边界 back onto a short ring around their canal/gate. Runs even when
	 * 空间分布 is off — otherwise laterals starburst along direct edges forever.
	 */
	function applyStubAttraction() {
		if (!forceKindOn('stub') || allowFreeForce('stub')) return 0;
		var g = gObj();
		var graph = graphOf(g);
		if (!g || !graph || !g.layout) return 0;
		var vel = g.layout.velocities;
		var parentOf = buildStubParents(graph);
		var rad = Math.max(readStubRadius(), 1.5);
		var maxLen = Math.max(rad * 1.35, 3);
		var n = 0;
		Object.keys(parentOf).forEach(function (stubIdStr) {
			var stubId = Number(stubIdStr);
			var stub = graph.getNode(stubId);
			if (!stub || isCanalNode(stub)) return;
			if (!spatialActive && !nodeMayBeDriven(stub)) return;
			if (forceTargets && forceTargets[nodeDisplayName(stub)]) return;
			var attractId = resolveStubAttractId(g, graph, stubId, parentOf[stubId]);
			var ax = graph.positions[attractId * 2];
			var ay = graph.positions[attractId * 2 + 1];
			var sx0 = graph.positions[stubId * 2];
			var sy0 = graph.positions[stubId * 2 + 1];
			if (![ax, ay, sx0, sy0].every(isFinite)) return;
			var name = nodeDisplayName(stub) || String(stubId);
			var ang = ((name.length * 37 + stubId * 17) % 360) * Math.PI / 180;
			var tx = ax + Math.cos(ang) * rad;
			var ty = ay + Math.sin(ang) * rad;
			var dx = tx - sx0;
			var dy = ty - sy0;
			var dist = Math.sqrt(dx * dx + dy * dy);
			if (!isFinite(dist) || dist < 1e-6) return;
			writePos(graph, stubId, tx, ty);
			if (vel) {
				vel[stubId * 2] = 0;
				vel[stubId * 2 + 1] = 0;
			}
			n += 1;
		});
		if (n) {
			graph.dirtyNodes = true;
			graph.dirtyEdges = true;
			if (typeof g.markDirty === 'function') g.markDirty();
		}
		return n;
	}

	function pullToward(vel, pinned, g, node, tx, ty, k, softPos) {
		if (!node || !isFinite(tx) || !isFinite(ty)) return false;
		if (pinned && pinned.has(node.id)) {
			if (typeof g.unpinNode === 'function') g.unpinNode(node.id);
			else if (pinned.delete) pinned.delete(node.id);
		}
		var graph = g.getGraph();
		var x = graph.positions[node.id * 2];
		var y = graph.positions[node.id * 2 + 1];
		if (!isFinite(x) || !isFinite(y)) return false;
		var i2 = node.id * 2;
		var dx = tx - x;
		var dy = ty - y;
		vel[i2] += dx * k;
		vel[i2 + 1] += dy * k;
		// Soft position nudge so motion is visible even when damping fights velocity.
		if (softPos && softPos > 0) {
			graph.positions[i2] = x + dx * softPos;
			graph.positions[i2 + 1] = y + dy * softPos;
			graph.dirtyNodes = true;
			graph.dirtyEdges = true;
		}
		return true;
	}

	/**
	 * 吸引虚线对应的力：把 link 起点拉向终点（与 collectAttractLinks 同一套）。
	 * SHP 线：闸 → 缩放后显示的 SHP 点。
	 */
	function applyAttractLinkForces() {
		if (!spatialActive) return 0;
		var g = gObj();
		var graph = graphOf(g);
		if (!g || !graph || !g.layout || !g.layout.velocities) return 0;
		var vel = g.layout.velocities;
		var pinned = g.layout.pinned;
		var gain = readAttractK();
		var links = collectAttractLinks();
		var n = 0;
		links.forEach(function (link) {
			if (link.kind === 'shp') {
				// endpoint is displayed SHP marker; find node at x0,y0 by nearest name via forceTargets
				return;
			}
			if (link.kind === 'canal' && !allowFreeForce('canal')) {
				// canal node at (x0,y0) already handled by placeCanalFollowers
				return;
			}
			if (link.kind === 'stub' && !allowFreeForce('stub')) {
				return;
			}
		});
		// SHP: explicit strong pull (虚线有力)
		if (forceKindOn('shp')) {
			var anchors = shpTargetMap();
			var byName = nameIndex(graph);
			var k = Math.max(0.8, readStrengthFor('type-4') * gain);
			var soft = Math.min(0.6, 0.02 + gain * 0.08);
			Object.keys(anchors).forEach(function (name) {
				var node = byName[name];
				var tgt = anchors[name];
				if (!node || !tgt || isCanalNode(node)) return;
				var sk = strengthKeyForNode(node);
				if (allowFreeForce(sk) || allowFreeForce('other')) return;
				if (pullToward(vel, pinned, g, node, tgt.x, tgt.y, k, soft)) n += 1;
			});
		}
		return n;
	}

	/**
	 * Hierarchy after GPU tick (SHP first; everyone follows):
	 *   1. 闸 → 缩放后显示的 SHP 点（吸引线有力）
	 *   2. 其余随 SHP 平移
	 *   3. 渠段 → 两端中点
	 *   4. 内边界 → 渠段短环
	 */
	function applyHierarchicalAttractors() {
		if (!spatialActive || spatialPaused) return 0;
		var g = gObj();
		var graph = graphOf(g);
		if (!g || !graph) return 0;
		disableGlobalSprings();
		softenPhysicsForSpatial();
		var n = applyAttractLinkForces();
		n += placeShpAnchors();
		n += applyFollowShp();
		n += placeCanalFollowers();
		applyPerEdgeSprings();
		n += placeCanalFollowers();
		n += applyStubAttraction();
		if (forceKindOn('shp') && n === 0) {
			var anchors = shpTargetMap();
			if (anchors && Object.keys(anchors).length && !applyHierarchicalAttractors._warned) {
				console.warn('spatial attract: no SHP hits', {
					targets: Object.keys(anchors).slice(0, 8),
					sampleNodeNames: Object.keys(nameIndex(graph)).slice(0, 8)
				});
				spatialToast('空间分布已开，但没有任何节点对上 SHP 目标（目标 ' +
					Object.keys(anchors).length + ' 个）——多半是闸名对不上，见控制台', true);
				applyHierarchicalAttractors._warned = true;
			}
		}
		return n;
	}

	/**
	 * GraphGPU 的 start() 每帧固定 tick 3 次。这里换成按帧间隔收放：
	 * 平滑帧时间超过 16.7ms（不到 60 帧）就少算一遍，预测加一遍仍低于约 14ms 再加回。
	 */
	function installFramePace(layout) {
		if (!layout || layout.__ocisFramePace) return;
		var passes = 3;
		var ema = 16.7;
		var seen = 0;
		var cooldown = 0;
		var last = 0;
		function passCap() {
			if (pacePrefs.mode === '1' || pacePrefs.mode === '2' || pacePrefs.mode === '3') return Number(pacePrefs.mode);
			return 3;
		}
		function consider(dt) {
			if (pacePrefs.mode !== 'auto') {
				passes = passCap();
				return;
			}
			if (!(dt > 0) || dt >= 100) return;
			ema = ema * 0.8 + dt * 0.2;
			seen += 1;
			if (cooldown > 0) {
				cooldown -= 1;
				return;
			}
			if (seen <= 6) return;
			var limit = 1000 / Math.max(30, pacePrefs.targetFps || 60);
			var per = ema / Math.max(1, passes);
			if (ema > limit && passes > 1) {
				passes -= 1;
				cooldown = 10;
			} else if (passes < passCap() && per * (passes + 1) < limit * 0.84) {
				passes += 1;
				cooldown = 10;
			}
		}
		layout.__ocisFramePace = function () {
			return {
				passes: passes,
				ema: ema,
				fps: ema > 0 ? 1000 / ema : 0
			};
		};
		layout.start = function () {
			if (layout.running) return;
			layout.running = true;
			if (!layout.animated) layout.iteration = 0;
			if (typeof layout.ensureBuffers === 'function') layout.ensureBuffers();
			var loop = function (now) {
				if (!layout.running) return;
				if (last) consider(now - last);
				else if (pacePrefs.mode !== 'auto') passes = passCap();
				last = now;
				applyPaceTheta(layout);
				var speed = 0;
				var n;
				for (n = 0; n < passes; n++) {
					speed = layout.tick();
					layout.iteration += 1;
				}
				if (typeof layout.onTick === 'function') {
					try { layout.onTick.call(layout, layout.iteration, speed); } catch (eTick) { /* ignore */ }
				}
				var cfg = layout.config || {};
				if (!layout.animated && (speed < cfg.minVelocity || layout.iteration >= cfg.maxIterations)) {
					layout.stop();
					return;
				}
				requestAnimationFrame(loop);
			};
			requestAnimationFrame(loop);
		};
		if (layout.running) {
			layout.running = false;
			requestAnimationFrame(function () {
				if (!layout.running && window.g && window.g.layout === layout) layout.start();
			});
		}
	}

	function hookAttractorTick() {
		var g = gObj();
		if (!g || !g.layout || typeof g.layout.tick !== 'function') return;
		var layout = g.layout;
		installFramePace(layout);
		if (!layout.__ocisAttractorWrapped) {
			var origTick = layout.tick.bind(layout);
			layout.tick = function () {
				tickStats.count += 1;
				tickStats.lastTickAt = Date.now();
				var freeOn = freeForceTypes && freeForceTypes.size > 0;
				if (freeOn) {
					// 有「运动时长」就按时间停；没设才用原来的 1000 步上限
					var freeExpired = freeForceEndsAt
						? Date.now() > freeForceEndsAt
						: freeForceSteps >= FREE_FORCE_MAX_STEPS;
					if (freeExpired) {
						if (!freeForceNotified) {
							freeForceNotified = true;
							spatialToast(freeForceEndsAt
								? ('自由力导：已到设置的 ' + readDuration() + ' s，停止运动')
								: '自由力导：已收敛（1000 步），停止运动', false);
						}
						if (spatialActive) {
							placeShpAnchors();
							applyHierarchicalAttractors();
						}
						return 0;
					}
					// 时间模式：保证布局循环一直在跑（力导暂停或被节流时，自由力导看着像“停了”）
					if (layout.animated !== true) layout.animated = true;
					if (!layout.running && typeof layout.start === 'function') layout.start();
				}
				disableGlobalSprings();
				if (!freeOn) syncGpuSpringFromPositions();
				if (!spatialActive) {
					var pullCfg = layout.config;
					if (pullCfg && Number(pullCfg.centralGravity) > 0) pullCfg.__ocisCenterPull = Number(pullCfg.centralGravity);
					if (pullCfg) {
						pullCfg.centralGravity = 0;
						if (!freeOn) {
							pullCfg.__ocisSavedG = pullCfg.gravitationalConstant;
							pullCfg.gravitationalConstant = 0;
						}
					}
				}
				if (spatialActive) placeShpAnchors();
				else retargetGravityToScaleCenter('force');
				// 重合坐标会让 GraphGPU quadtree 递归爆栈，先错开再积分。每 10 帧一次且必须 try。
				if (spatialActive && (tickStats.count % 10) === 0) {
					try {
						var tickGraph = graphOf(gObj());
						if (tickGraph) separateCoincidentNodes(tickGraph);
					} catch (eSep) {
						if (!layout.__ocisSepErr) {
							layout.__ocisSepErr = true;
							console.warn('[topo-spatial] separateCoincidentNodes 失败（已忽略）：', eSep);
						}
					}
				}
				var ret = 0;
				try {
					ret = origTick();
				} catch (err) {
					if (!layout.__ocisTickErrLogged) {
						layout.__ocisTickErrLogged = true;
						console.error('[topo-spatial] layout.tick 抛错，自由力导/吸引会停：', err);
					}
					if (!spatialActive) retargetGravityToScaleCenter('integrate');
					restoreNonSpatialForce(layout);
					freeForceSteps = FREE_FORCE_MAX_STEPS;
					return 0;
				}
				if (freeOn) {
					freeForceSteps += 1;
					// 时间模式不因为「这帧没怎么动」提前停，否则大图一稳定就停、设的时长白设
					if (!freeForceEndsAt && !(ret > 0.0005)) freeForceSteps = FREE_FORCE_MAX_STEPS;
				}
				disableGlobalSprings();
				if (spatialActive) {
					applyHierarchicalAttractors();
					freezeSettledNodes();
				}
				else {
					applyPerEdgeSprings();
					applyStubAttraction();
					restoreNonSpatialForce(layout);
				}
				return ret;
			};
			layout.__ocisAttractorWrapped = true;
		}
		// RAF backup: startLayout may replace Sr; keep wrapping + stub clamp.
		if (!window.__ocisSpatialAttractRaf) {
			var loop = function () {
				window.__ocisSpatialAttractRaf = 0;
				var gg = gObj();
				if (gg && gg.layout && !gg.layout.__ocisAttractorWrapped) {
					hookAttractorTick();
				}
				if (pacePrefs.extraSpring !== false) {
					disableGlobalSprings();
					if (!(freeForceTypes && freeForceTypes.size > 0)) syncGpuSpringFromPositions();
					if (spatialActive) {
					applyHierarchicalAttractors();
					freezeSettledNodes();
				}
					else {
						applyPerEdgeSprings();
						applyStubAttraction();
					}
				}
				if (gg && gg.markDirty) gg.markDirty();
				window.__ocisSpatialAttractRaf = requestAnimationFrame(loop);
			};
			window.__ocisSpatialAttractRaf = requestAnimationFrame(loop);
		}
	}

	/**
	 * 按钮状态看门狗：Vue 重绘工具栏 / 换案例后按钮 DOM 会被重建，active 类与「空间分布中」
	 * 文案会丢，看起来像被自动解除；只要 spatialActive 还成立就持续补回。
	 */
	var spatialButtonWatch = 0;
	function startSpatialButtonWatch() {
		if (spatialButtonWatch) return;
		spatialButtonWatch = setInterval(function () {
			if (!spatialActive) return;
			var btn = document.getElementById('ocisSpatialLayout');
			if (!btn) return;
			btn.disabled = false;
			if (!btn.classList.contains('active')) btn.classList.add('active');
			var label = btn.querySelector('.ocis-spatial-label');
			if (label && label.textContent !== '空间分布中') label.textContent = '空间分布中';
		}, 800);
	}
	function stopSpatialButtonWatch() {
		if (spatialButtonWatch) {
			clearInterval(spatialButtonWatch);
			spatialButtonWatch = 0;
		}
	}

	/** keepSticky=true 只用于「自动恢复失败」：保留用户点开过的意图，下次加载继续尝试。 */
	function stopSpatialAttract(keepSticky) {
		spatialActive = false;
		spatialPaused = false;
		stopSpatialWatchdog();
		stopSpatialButtonWatch();
		restorePhysics();
		unpinAllNodes();
		clearFrozenNodes();
		setSpatialButtonActive(false);
		applyHierarchicalAttractors._warned = false;
		lastShpDelta = { x: 0, y: 0 };
		restoreCameraZoomMin();
		if (!keepSticky) setSticky(false);
		// Keep tick wrap + stub clamp; only GIS hierarchy stops.
	}

	/** 远端排障上报（落到 server/logs/client-log.jsonl）。 */
	function report(kind, extra) {
		try {
			if (typeof window.__ocisReport !== 'function') return;
			var d = null;
			try { d = window.__ocisSpatial && window.__ocisSpatial.diag ? window.__ocisSpatial.diag() : null; } catch (e) { d = null; }
			var payload = {
				kind: kind,
				page: location.href,
				build: (document.getElementById('ocisBuildStamp') || {}).textContent || '',
				ua: navigator.userAgent,
				diag: d
			};
			if (extra) Object.keys(extra).forEach(function (k) { payload[k] = extra[k]; });
			window.__ocisReport(payload);
		} catch (e) { /* ignore */ }
	}

	/**
	 * 分布稳定后把节点钉死，避免 GPU 斥力继续把它们推开（「固定一会儿又炸开」）。
	 * 例外：没有 SHP 目标的 type-0/4（水源/节制）允许自由跑，会靠近渠段另一端；
	 * 用户显式勾了自由力导的类型也放行。
	 */
	function freezeSettledNodes() {
		if (!spatialActive || spatialPaused) return 0;
		if (!spatialStartedAt || Date.now() - spatialStartedAt < 1200) return 0;
		var g = gObj();
		var graph = graphOf(g);
		if (!g || !graph) return 0;
		var vel = g.layout && g.layout.velocities;
		var n = 0;
		graph.activeNodeIds().forEach(function (id) {
			var node = graph.getNode(id);
			if (!node) return;
			var name = nodeDisplayName(node);
			if (forceTargets && name && forceTargets[name]) return; // 锚点由 placeShpAnchors 每帧写入并钉住
			var sk = strengthKeyForNode(node);
			if (sk === 'type-0' || sk === 'type-4') return; // 无 SHP 的水源/节制允许自由跑
			if (allowFreeForce(sk)) return;
			if (vel) {
				vel[id * 2] = 0;
				vel[id * 2 + 1] = 0;
			}
			pinNodeId(g, id);
			n += 1;
		});
		return n;
	}
	function startSpatialAttract() {
		spatialActive = true;
		spatialPaused = false;
		spatialStartedAt = Date.now();
		// 自由力导会把勾选类型的节点从 SHP 吸引里排除（allowFreeForce 直接跳过），
		// 它又是持久化的——用户上次开过就会让「空间分布」看起来完全无效。开空间分布时先关掉。
		if (freeForceTypes && freeForceTypes.size > 0) {
			freeForceTypes.clear();
			persistFreeForceTypes();
			syncFreeForceUi();
			freeForceSteps = 0;
			freeForceEndsAt = 0;
			freeForceNotified = false;
			spatialToast('空间分布：已自动关闭「自由力导」（它会阻止节点被 SHP 吸引）', false);
		}
		var dur = readDuration();
		spatialEndsAt = dur > 0 ? (Date.now() + dur * 1000) : 0;
		applyHierarchicalAttractors._warned = false;
		disableGlobalSprings();
		softenPhysicsForSpatial();
		unpinAllNodes();
		setSpatialButtonActive(true);
		setSticky(true);
		startSpatialButtonWatch();
		showAttractLayer = true;
		persistFlags();
		startPaintLoop();
		hookAttractorTick();
		applyHierarchicalAttractors();
		startSpatialWatchdog();
		setTimeout(fitGraphView, 80);
		setTimeout(fitGraphView, 280);
	}

	/**
	 * 看门狗：布局 tick 停了（力导暂停、tab 节流、Mac 上 GPU 循环异常）就自己驱动吸引。
	 * 否则 placeShpAnchors 挂在 tick 上，名字全对上也一动不动——这正是「空间分布开了没反应」的主因之一。
	 */
	function startSpatialWatchdog() {
		if (spatialDriveRaf) return;
		function loop() {
			spatialDriveRaf = 0;
			if (!spatialActive) return;
			if (Date.now() - (tickStats.lastTickAt || 0) > 400) {
				var gg = gObj();
				if (freeForceTypes && freeForceTypes.size > 0 && gg && gg.layout && typeof gg.layout.tick === 'function') {
					// 布局循环没在跑时自由力导也没有积分；这里手动推一拍（tick 恢复后本分支自动失效）
					try { gg.layout.tick(); } catch (e) { /* 下一帧再看 */ }
				} else {
					placeShpAnchors();
					applyHierarchicalAttractors();
					freezeSettledNodes();
				}
				var graph = graphOf(gg);
				if (graph) {
					graph.dirtyNodes = true;
					graph.dirtyEdges = true;
				}
				if (gg && typeof gg.markDirty === 'function') gg.markDirty();
				tickStats.selfDriven += 1;
			}
			spatialDriveRaf = requestAnimationFrame(loop);
		}
		spatialDriveRaf = requestAnimationFrame(loop);
	}

	function stopSpatialWatchdog() {
		if (spatialDriveRaf) cancelAnimationFrame(spatialDriveRaf);
		spatialDriveRaf = 0;
	}

	function ensureOverlay() {
		var host = document.querySelector('.canvas-container') ||
			(document.getElementById('graph-canvas') && document.getElementById('graph-canvas').parentElement);
		if (!host) return null;
		overlay = document.getElementById(OVERLAY_ID);
		if (!overlay) {
			overlay = document.createElement('canvas');
			overlay.id = OVERLAY_ID;
			overlay.addEventListener('pointerdown', onOverlayPointerDown);
			overlay.addEventListener('pointermove', onOverlayPointerMove);
			overlay.addEventListener('pointerup', onOverlayPointerUp);
			overlay.addEventListener('pointercancel', onOverlayPointerUp);
		}
		// Keep above topo-live-overlay (z=6) and graph canvas.
		overlay.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;z-index:12;display:' +
			(overlayWanted() ? 'block' : 'none');
		overlay.style.pointerEvents = 'none'; // 覆盖层永不吃鼠标：否则会挡住画布拖动与节点悬浮卡片
		if (overlay.parentElement !== host) host.appendChild(overlay);
		else if (host.lastElementChild !== overlay) host.appendChild(overlay); // restack on top
		octx = overlay.getContext('2d');
		return overlay;
	}

	function resizeOverlay() {
		if (!ensureOverlay()) return;
		var dpr = viewDpr();
		var w = overlay.clientWidth || overlay.parentElement.clientWidth || 800;
		var h = overlay.clientHeight || overlay.parentElement.clientHeight || 600;
		overlay.width = Math.max(1, Math.floor(w * dpr));
		overlay.height = Math.max(1, Math.floor(h * dpr));
		octx.setTransform(dpr, 0, 0, dpr, 0, 0);
	}

	function worldToCss(wx, wy) {
		var g = gObj();
		if (!g || !g.camera || typeof g.camera.worldToScreen !== 'function') return null;
		var s = g.camera.worldToScreen(wx, wy);
		var dpr = viewDpr();
		var sx = s && s.length >= 2 ? s[0] : s && s.x;
		var sy = s && s.length >= 2 ? s[1] : s && s.y;
		return [Number(sx) / dpr, Number(sy) / dpr];
	}

	function cssToWorld(cssX, cssY) {
		var g = gObj();
		var canvas = document.getElementById('graph-canvas');
		if (!g || !g.camera || !canvas || typeof g.camera.screenToWorld !== 'function') return null;
		var dpr = viewDpr();
		var rect = canvas.getBoundingClientRect();
		var overlayRect = overlay.getBoundingClientRect();
		var clientX = overlayRect.left + cssX;
		var clientY = overlayRect.top + cssY;
		var sx = (clientX - rect.left) * dpr;
		var sy = (clientY - rect.top) * dpr;
		var w = g.camera.screenToWorld(sx, sy);
		if (!w || w.length < 2) return null;
		return { x: w[0], y: w[1] };
	}

	function paintOverlay() {
		if (!overlayWanted()) {
			if (overlay) overlay.style.display = 'none';
			return;
		}
		if (!ensureOverlay()) return;
		resizeOverlay();
		var cssW = overlay.clientWidth || 1;
		var cssH = overlay.clientHeight || 1;
		octx.clearRect(0, 0, cssW, cssH);

		if (showShpLayer) {
			var drawn = 0;
			mappedShp.forEach(function (p) {
				if (p.name && !layerShowsNode(p.name)) return;
				var scr = worldToCss(p.x, p.y);
				if (!scr || !isFinite(scr[0]) || !isFinite(scr[1])) return;
				var x = scr[0], y = scr[1];
				if (x < -40 || y < -40 || x > cssW + 40 || y > cssH + 40) return;
				drawn += 1;
				octx.beginPath();
				octx.arc(x, y, 6, 0, Math.PI * 2);
				octx.fillStyle = 'rgba(245, 158, 11, 0.9)';
				octx.fill();
				octx.strokeStyle = 'rgba(120, 53, 15, 0.95)';
				octx.lineWidth = 1.5;
				octx.stroke();
				octx.beginPath();
				octx.moveTo(x - 9, y);
				octx.lineTo(x + 9, y);
				octx.moveTo(x, y - 9);
				octx.lineTo(x, y + 9);
				octx.strokeStyle = 'rgba(253, 224, 71, 0.95)';
				octx.lineWidth = 1.25;
				octx.stroke();
				if (p.name) {
					octx.fillStyle = 'rgba(254, 243, 199, 0.95)';
					octx.strokeStyle = 'rgba(0,0,0,0.35)';
					octx.lineWidth = 3;
					octx.font = '11px "Microsoft YaHei", sans-serif';
					octx.strokeText(p.name, x + 10, y - 8);
					octx.fillText(p.name, x + 10, y - 8);
				}
			});
			// HUD so user always knows the layer is on
			octx.fillStyle = 'rgba(15, 23, 42, 0.72)';
			octx.fillRect(8, 8, 168, 28);
			octx.fillStyle = '#fbbf24';
			octx.font = '12px "Microsoft YaHei", sans-serif';
			octx.fillText(
				mappedShp.length
					? ('SHP 图层 · ' + drawn + '/' + mappedShp.length)
					: 'SHP 加载中…',
				16,
				26
			);
		}

		if (showScaleCenter && scaleCenter) {
			var sc = worldToCss(scaleCenter.x, scaleCenter.y);
			if (sc) {
				var cx = sc[0], cy = sc[1];
				octx.save();
				octx.strokeStyle = 'rgba(59, 130, 246, 0.95)';
				octx.fillStyle = 'rgba(59, 130, 246, 0.35)';
				octx.lineWidth = 2;
				octx.beginPath();
				octx.arc(cx, cy, 10, 0, Math.PI * 2);
				octx.fill();
				octx.stroke();
				octx.beginPath();
				octx.moveTo(cx - 18, cy);
				octx.lineTo(cx + 18, cy);
				octx.moveTo(cx, cy - 18);
				octx.lineTo(cx, cy + 18);
				octx.stroke();
				octx.fillStyle = 'rgba(59, 130, 246, 0.95)';
				octx.font = '12px sans-serif';
				octx.fillText('缩放中心', cx + 14, cy - 10);
				octx.restore();
			}
		}

		if (showAttractLayer) {
			var links = collectAttractLinks();
			var drawnA = 0;
			var counts = { shp: 0, canal: 0, stub: 0 };
			octx.save();
			links.forEach(function (link) {
				var a0 = worldToCss(link.x0, link.y0);
				var a1 = worldToCss(link.x1, link.y1);
				if (!a0 || !a1) return;
				if (!isFinite(a0[0]) || !isFinite(a0[1]) || !isFinite(a1[0]) || !isFinite(a1[1])) return;
				var off =
					(a0[0] < -40 && a1[0] < -40) ||
					(a0[1] < -40 && a1[1] < -40) ||
					(a0[0] > cssW + 40 && a1[0] > cssW + 40) ||
					(a0[1] > cssH + 40 && a1[1] > cssH + 40);
				if (off) return;
				drawnA += 1;
				if (counts[link.kind] != null) counts[link.kind] += 1;
				octx.beginPath();
				octx.moveTo(a0[0], a0[1]);
				octx.lineTo(a1[0], a1[1]);
				octx.strokeStyle = FORCE_KIND_COLOR[link.kind] || 'rgba(255,255,255,0.7)';
				octx.lineWidth = link.kind === 'stub' ? 1.1 : 1.6;
				octx.setLineDash(link.kind === 'canal' ? [8, 5] : link.kind === 'shp' ? [5, 4] : [3, 4]);
				octx.stroke();
			});
			octx.setLineDash([]);
			octx.restore();
			var hudY = showShpLayer ? 40 : 8;
			octx.fillStyle = 'rgba(15, 23, 42, 0.72)';
			octx.fillRect(8, hudY, 220, 28);
			octx.fillStyle = '#a5b4fc';
			octx.font = '12px "Microsoft YaHei", sans-serif';
			octx.fillText(
				'吸引 · ' + drawnA + '  SHP ' + counts.shp + '  渠 ' + counts.canal + '  内 ' + counts.stub,
				16,
				hudY + 18
			);
		}

		var frameBox = layoutBBox || initialBBox;
		if (frameBox && (showShpLayer || showScaleCenter)) {
			var a = worldToCss(frameBox.minX, frameBox.minY);
			var b = worldToCss(frameBox.maxX, frameBox.maxY);
			if (a && b) {
				octx.strokeStyle = 'rgba(148, 163, 184, 0.55)';
				octx.setLineDash([6, 4]);
				octx.lineWidth = 1;
				octx.strokeRect(
					Math.min(a[0], b[0]),
					Math.min(a[1], b[1]),
					Math.abs(b[0] - a[0]),
					Math.abs(b[1] - a[1])
				);
				octx.setLineDash([]);
			}
		}
	}

	function layerShowsNode(nameOrId) {
		var api = window.OcisMinSupply;
		if (!api || typeof api.nodeVisible !== 'function') return true;
		return api.nodeVisible(nameOrId);
	}

	function loopPaint() {
		paintOverlay();
		syncCenterHandle();
		if (!overlayWanted()) {
			raf = 0;
			if (overlay) overlay.style.display = 'none';
			return;
		}
		raf = requestAnimationFrame(loopPaint);
	}

	function startPaintLoop() {
		if (raf) return;
		ensureOverlay();
		raf = requestAnimationFrame(loopPaint);
	}

	/**
	 * 缩放中心手柄：独立 DOM 元素，只有它接收指针事件。
	 * 覆盖层本身 pointer-events:none，否则整块画布拖不动、节点悬浮卡片也不出。
	 */
	var centerHandle = null;
	function ensureCenterHandle() {
		if (centerHandle) return centerHandle;
		var host = overlay && overlay.parentElement;
		if (!host) return null;
		centerHandle = document.getElementById('ocis-scale-center-handle');
		if (!centerHandle) {
			centerHandle = document.createElement('div');
			centerHandle.id = 'ocis-scale-center-handle';
			centerHandle.title = '拖动缩放中心';
			centerHandle.style.cssText = 'position:absolute;width:22px;height:22px;margin:-11px 0 0 -11px;' +
				'border-radius:50%;border:2px solid rgba(56,189,248,.95);background:rgba(56,189,248,.18);' +
				'cursor:move;z-index:13;display:none;touch-action:none;';
			host.appendChild(centerHandle);
			centerHandle.addEventListener('pointerdown', onOverlayPointerDown);
			window.addEventListener('pointermove', onOverlayPointerMove);
			window.addEventListener('pointerup', onOverlayPointerUp);
		}
		return centerHandle;
	}

	function syncCenterHandle() {
		if (!showScaleCenter || !scaleCenter) {
			if (centerHandle) centerHandle.style.display = 'none';
			return;
		}
		var h = ensureCenterHandle();
		if (!h || !overlay) return;
		var sc = worldToCss(scaleCenter.x, scaleCenter.y);
		if (!sc || !isFinite(sc[0]) || !isFinite(sc[1])) { h.style.display = 'none'; return; }
		h.style.display = 'block';
		h.style.left = Math.round(sc[0]) + 'px';
		h.style.top = Math.round(sc[1]) + 'px';
	}
	function onOverlayPointerDown(ev) {
		if (!showScaleCenter || !scaleCenter) return;
		var rect = overlay.getBoundingClientRect();
		var cssX = ev.clientX - rect.left;
		var cssY = ev.clientY - rect.top;
		var sc = worldToCss(scaleCenter.x, scaleCenter.y);
		if (!sc) return;
		var dx = cssX - sc[0], dy = cssY - sc[1];
		if (dx * dx + dy * dy > 20 * 20) return;
		dragCenter = { ox: cssX, oy: cssY };
		try { (ev.currentTarget || overlay).setPointerCapture(ev.pointerId); } catch (eCap) { /* ignore */ }
		ev.preventDefault();
		ev.stopPropagation();
	}

	function onOverlayPointerMove(ev) {
		if (!dragCenter || !scaleCenter) return;
		var rect = overlay.getBoundingClientRect();
		var cssX = ev.clientX - rect.left;
		var cssY = ev.clientY - rect.top;
		var w = cssToWorld(cssX, cssY);
		if (!w) return;
		scaleCenter = { x: w.x, y: w.y };
		rebuildMapped();
		ev.preventDefault();
	}

	function onOverlayPointerUp(ev) {
		if (!dragCenter) return;
		dragCenter = null;
		try { (ev.currentTarget || overlay).releasePointerCapture(ev.pointerId); } catch (e) { /* ignore */ }
	}

	async function runSpatial(opts) {
		opts = opts || {};
		var auto = !!opts.auto;
		if (busy) return;
		// Toggle off if already attracting（只允许用户手动点击解除；自动恢复不会把自己关掉）
		if (spatialActive) {
			if (auto) return;
			stopSpatialAttract();
			return;
		}
		var name = caseName();
		if (!name) {
			if (auto) return;
			alert('请先选择案例');
			return;
		}
		if (!gObj() || !graphOf(gObj())) {
			if (auto) return;
			alert('拓扑图尚未加载完成');
			return;
		}
		setBusy(true, '布局中…');
		try {
			// Freeze initial topo bbox once (第一次有效包围盒).
			if (!captureInitialBBox(false)) {
				throw new Error('当前拓扑图区域无效');
			}
			if (!scaleCenter) {
				scaleCenter = { x: initialBBox.cx, y: initialBBox.cy };
			}

			var typed = stampType4FromEdges();

			var resp = await fetch(
				'/api/graph-spatial-layout?case=' + encodeURIComponent(name) + '&_=' + Date.now(),
				{ cache: 'no-store' }
			);
			lastShpUrl = '/api/graph-spatial-layout?case=' + name;
			var data = await resp.json();
			if (!resp.ok || !data || data.error) {
				throw new Error('HTTP ' + resp.status + (data && data.error ? ' · ' + data.error : ''));
			}
			var raw = data.targets || data.positions;
			if (!raw || typeof raw !== 'object' || !Object.keys(raw).length) {
				throw new Error('未返回节制闸目标坐标');
			}

			rawGateGis = {};
			Object.keys(raw).forEach(function (nm) {
				var p = raw[nm];
				if (!p) return;
				var x = Number(p.x), y = Number(p.y);
				if (!isFinite(x) || !isFinite(y)) return;
				rawGateGis[nm] = {
					x: x,
					y: y,
					shpName: String(p.shpName || nm).trim()
				};
			});

			rawShpAll = [];
			var layer = data.shpLayer || data.shpPoints || [];
			if (Array.isArray(layer) && layer.length) {
				layer.forEach(function (p) {
					if (!p) return;
					var x = Number(p.x), y = Number(p.y);
					if (!isFinite(x) || !isFinite(y)) return;
					rawShpAll.push({ name: String(p.name || ''), x: x, y: y });
				});
			} else {
				Object.keys(rawGateGis).forEach(function (nm) {
					rawShpAll.push({ name: nm, x: rawGateGis[nm].x, y: rawGateGis[nm].y });
				});
			}

			var scale = writeScale(readScale(), true);
			rebuildMapped();

			if (!forceTargets || !Object.keys(forceTargets).length) {
				throw new Error('映射后无节制闸目标（请检查初始包围盒）');
			}

			if (typeof window.__ocisStartForceLayout === 'function') {
				window.__ocisStartForceLayout();
			}
			startSpatialAttract();
			// Ensure hook on the *current* layout instance after startLayout.
			setTimeout(function () {
				if (!spatialActive) return;
				softenPhysicsForSpatial();
				hookAttractorTick();
				applyHierarchicalAttractors();
			}, 0);
			setTimeout(function () {
				if (!spatialActive) return;
				hookAttractorTick();
				applyHierarchicalAttractors();
			}, 100);

			showShpLayer = true;
			persistFlags();
			startPaintLoop();
			rebuildMapped();
			syncToggleUi();

			var matched = countMatchedNodes();
			var targetCount = Object.keys(forceTargets || {}).length;
			if (!forceKindOn('shp')) {
				// 最隐蔽的「完全失效」：力导类型里 SHP 吸引被关掉了（勾选状态会存 localStorage）
				spatialToast('空间分布已开，但「力导类型 → SHP 吸引」未勾选：不会移动任何节点', true);
			} else {
				spatialToast(
					matched
						? ('空间分布已开：命中 ' + matched + '/' + targetCount + ' 个目标')
						: ('空间分布已开，但 0/' + targetCount + ' 命中：目标名与节点名对不上（见 __ocisSpatial.diag()）'),
					!matched
				);
			}
			var tip =
				'层级吸引中：SHP→节制→渠段→内边界 · 闸 ' + Object.keys(forceTargets || {}).length +
				' · type4=' + typed +
				' · 缩放 ' + scale.toFixed(2) + '×';
			console.log(tip, {
				bbox: initialBBox,
				center: scaleCenter,
				sampleTarget: forceTargets && forceTargets[Object.keys(forceTargets)[0]],
				data: data
			});
			var btn = document.getElementById('ocisSpatialLayout');
			if (btn) btn.title = tip + '（再点一次停止吸引）';
			report('spatial-start-ok', { tip: tip, targetCount: Object.keys(forceTargets || {}).length, matched: matched });
		} catch (err) {
			lastSpatialError = (err && err.message) ? err.message : String(err);
			console.warn('spatial layout failed', err, lastShpUrl);
			report('spatial-start-fail', { error: lastSpatialError, shpUrl: lastShpUrl });
			// 自动恢复失败保留 sticky（下次加载继续尝试），手动点开失败则正常清态。
			stopSpatialAttract(auto);
			spatialToast('空间分布布局失败：' + lastSpatialError, true);
			if (!auto) alert('空间分布布局失败：' + lastSpatialError);
		} finally {
			setBusy(false);
			if (spatialActive) setSpatialButtonActive(true);
		}
	}

	function onScaleUserChange() {
		writeScale(readScale(), true);
		rebuildMapped();
		applyHierarchicalAttractors();
		fitGraphView();
	}

	function onStrengthUserChange() {
		readSelectedStrengthType();
		writeStrengthFor(selectedStrengthType, readStrength(), true);
		applyHierarchicalAttractors();
	}

	function onStubRadiusUserChange() {
		writeStubRadius(readStubRadius(), true);
		applyHierarchicalAttractors();
	}

	function onStubSnapUserChange() {
		writeStubSnap(readStubSnap(), true);
		applyHierarchicalAttractors();
	}

	function onStubPullUserChange() {
		writeStubPull(readStubPull(), true);
		applyHierarchicalAttractors();
	}

	function onSpatialRepulseUserChange() {
		writeSpatialRepulse(readSpatialRepulse(), true);
		softenPhysicsForSpatial();
		applyHierarchicalAttractors();
	}

	function onParamUserChange(name) {
		if (name === 'strength') onStrengthUserChange();
		else if (name === 'stubRadius') onStubRadiusUserChange();
		else if (name === 'stubSnap') onStubSnapUserChange();
		else if (name === 'stubPull') onStubPullUserChange();
		else if (name === 'spatialRepulse') onSpatialRepulseUserChange();
	}

	function onParamMaxUserChange(name) {
		var p = SPATIAL_PARAMS[name];
		if (!p) return;
		var el = document.getElementById(p.maxId);
		var v = el ? Number(el.value) : readParamMax(name);
		writeParamMax(name, v, true);
		onParamUserChange(name);
	}

	/** 页面禁了文字选择，主线程一卡，原生勾选的按下和松开会落在不同地方。改为松手切换。挂在 document 上，避免 Vue 重绘工具栏后监听丢失。 */
	function bindStableChecks() {
		if (document.documentElement.__ocisStableMenus) return;
		document.documentElement.__ocisStableMenus = true;
		var down = null;
		document.addEventListener('pointerdown', function (ev) {
			if (ev.button !== 0) return;
			var menu = ev.target.closest && (ev.target.closest('#ocisFreeForceMenu') || ev.target.closest('#ocisForceKindMenu'));
			if (!menu) return;
			var attr = menu.id === 'ocisFreeForceMenu' ? 'data-free' : 'data-force-kind';
			var lab = ev.target.closest('label');
			var inp = lab && lab.querySelector('input[' + attr + ']');
			if (!inp) return;
			ev.preventDefault();
			ev.stopPropagation();
			down = { lab: lab, attr: attr, x: ev.clientX, y: ev.clientY, pid: ev.pointerId };
		}, true);
		document.addEventListener('pointerup', function (ev) {
			if (!down || ev.pointerId !== down.pid) return;
			var start = down;
			down = null;
			var dx = ev.clientX - start.x;
			var dy = ev.clientY - start.y;
			if (dx * dx + dy * dy > 64) return;
			if (!start.lab.isConnected) return;
			var inp = start.lab.querySelector('input[' + start.attr + ']');
			if (!inp) return;
			inp.checked = !inp.checked;
			inp.dispatchEvent(new Event('change', { bubbles: true }));
		}, true);
		document.addEventListener('click', function (ev) {
			var menu = ev.target.closest && (ev.target.closest('#ocisFreeForceMenu') || ev.target.closest('#ocisForceKindMenu'));
			if (menu && ev.target.closest('label')) ev.preventDefault();
		}, true);
	}

	function wireUi() {
		try {
			var saved = Number(localStorage.getItem(SCALE_KEY));
			writeScale(isFinite(saved) && saved > 0 ? saved : 1, false);
		} catch (eInit) {
			writeScale(1, false);
		}
		loadStrengthByType();
		syncSpatialForceUi();
		loadFreeForceTypes();
		loadForceKinds();
		loadPacePrefs();
		syncPaceUi();
		bindStableChecks();
		try {
			var savedK = Number(localStorage.getItem(ATTRACT_K_KEY));
			writeAttractK(isFinite(savedK) && savedK > 0 ? savedK : 1, false);
		} catch (eK) {
			writeAttractK(1, false);
		}
		syncToggleUi();

		document.addEventListener('click', function (ev) {
			var t = ev.target;
			if (!t || !t.closest) return;
			if (t.closest('#ocisSpatialLayout')) {
				ev.preventDefault();
				ev.stopPropagation();
				report('spatial-click', { beforeActive: spatialActive });
				var fb = document.getElementById('fallback');
				if (!gObj() && fb && fb.classList.contains('fallback-2d-on')) {
					// Canvas 2D 回退时没有 GraphGPU 实例，空间分布无从施力；说清楚，别让人以为按钮坏了。
					spatialToast('当前是 Canvas 2D 回退（没有 WebGPU），空间分布需要 WebGPU：请用 Chrome/Edge 打开 HTTPS 地址', true);
					return;
				}
				runSpatial();
				return;
			}
			if (t.closest('#ocisShpLayerBtn') || t.closest('#ocisToggleShpLayer')) {
				ev.preventDefault();
				ev.stopPropagation();
				setShpVisible(!showShpLayer);
				return;
			}
			if (t.closest('#ocisAttractLayerBtn') || t.closest('#ocisToggleAttractLayer')) {
				ev.preventDefault();
				ev.stopPropagation();
				setAttractVisible(!showAttractLayer);
				return;
			}
			if (t.closest('#ocisToggleScaleCenter')) {
				ev.preventDefault();
				showScaleCenter = !showScaleCenter;
				persistFlags();
				if (showScaleCenter) startPaintLoop();
				return;
			}
			if (t.closest('#ocisResetScaleCenter')) {
				ev.preventDefault();
				resetScaleCenter();
				return;
			}
			var freeWrap = document.getElementById('ocisFreeForceWrap');
			if (freeWrap && freeWrap.open && !t.closest('#ocisFreeForceWrap')) {
				freeWrap.open = false;
			}
			var kindWrap = document.getElementById('ocisForceKindWrap');
			if (kindWrap && kindWrap.open && !t.closest('#ocisForceKindWrap')) {
				kindWrap.open = false;
			}
			if (t.closest('.toolbar .btn') && /settings/i.test(t.closest('.toolbar .btn').textContent || '')) {
				setTimeout(function () {
					syncToggleUi();
					syncSpatialForceUi();
					syncPaceUi();
				}, 50);
			}
		});

		document.addEventListener('change', function (ev) {
			var inp = ev.target;
			if (!inp || !inp.getAttribute) return;
			if (inp.id === 'ocisSpatialScale') {
				onScaleUserChange();
				return;
			}
			if (inp.id === 'ocisAttractK') {
				writeAttractK(Number(inp.value), true);
				applyHierarchicalAttractors();
				return;
			}
			if (inp.id === 'ocisStrengthType') {
				writeSelectedStrengthType(inp.value, true);
				applyHierarchicalAttractors();
				return;
			}
			var maxName = inp.getAttribute('data-spatial-max');
			if (maxName && SPATIAL_PARAMS[maxName]) {
				onParamMaxUserChange(maxName);
				return;
			}
			var paramName = inp.getAttribute('data-spatial-param');
			if (paramName && SPATIAL_PARAMS[paramName]) {
				onParamUserChange(paramName);
				return;
			}
			var forceKind = inp.getAttribute('data-force-kind');
			if (forceKind && inp.closest('#ocisForceKindMenu')) {
				if (inp.checked) forceKinds.add(forceKind);
				else forceKinds.delete(forceKind);
				persistForceKinds();
				if (showAttractLayer) startPaintLoop();
				hookAttractorTick();
				applyStubAttraction();
				if (spatialActive) {
					applyHierarchicalAttractors();
					freezeSettledNodes();
				}
				return;
			}
			if (inp.id === 'ocisPacePasses') {
				pacePrefs.mode = inp.value === '1' || inp.value === '2' || inp.value === '3' ? inp.value : 'auto';
				persistPacePrefs();
				return;
			}
			if (inp.id === 'ocisPaceExtra') {
				pacePrefs.extraSpring = !!inp.checked;
				persistPacePrefs();
				return;
			}
			var key = inp.getAttribute('data-free');
			if (!key || !inp.closest('#ocisFreeForceMenu')) return;
			if (inp.checked) freeForceTypes.add(key);
			else freeForceTypes.delete(key);
			persistFreeForceTypes();
			freeForceSteps = 0;
			var durSec = readDuration();
			freeForceEndsAt = (freeForceTypes.size > 0 && durSec > 0) ? (Date.now() + durSec * 1000) : 0;
			freeForceNotified = false;
			if (!freeForceTypes.size) freeSpringLength = 0;
			if (spatialActive) {
				unpinAllNodes();
				softenPhysicsForSpatial();
				applyHierarchicalAttractors();
				// Ensure layout loop is running so free nodes can actually move.
				var gg = gObj();
				if (gg && gg.layout) {
					gg.layout.animated = true;
					if (!gg.layout.running && typeof gg.layout.start === 'function') gg.layout.start();
				}
			}
		});

		document.addEventListener('input', function (ev) {
			if (!ev.target || !ev.target.getAttribute) return;
			if (ev.target.id === 'ocisSpatialScale') {
				onScaleUserChange();
				return;
			}
			if (ev.target.id === 'ocisAttractK') {
				writeAttractK(Number(ev.target.value), true);
				applyHierarchicalAttractors();
				return;
			}
			var maxName = ev.target.getAttribute('data-spatial-max');
			if (maxName && SPATIAL_PARAMS[maxName]) {
				onParamMaxUserChange(maxName);
				return;
			}
			var paramName = ev.target.getAttribute('data-spatial-param');
			if (paramName && SPATIAL_PARAMS[paramName]) onParamUserChange(paramName);
			if (ev.target.id === 'ocisPaceFps') {
				pacePrefs.targetFps = Math.max(30, Math.min(120, Number(ev.target.value) || 60));
				var fpsVal = document.getElementById('ocisPaceFpsVal');
				if (fpsVal) fpsVal.textContent = String(pacePrefs.targetFps);
				persistPacePrefs();
			} else if (ev.target.id === 'ocisPaceTheta') {
				pacePrefs.theta = Math.max(0.1, Math.min(1.5, Number(ev.target.value) || 0.3));
				var thetaVal = document.getElementById('ocisPaceThetaVal');
				if (thetaVal) thetaVal.textContent = pacePrefs.theta.toFixed(2);
				persistPacePrefs();
				applyPaceTheta(gObj() && gObj().layout);
			}
		});
		document.addEventListener('wheel', function (ev) {
			var kWrap = ev.target && ev.target.closest && ev.target.closest('#ocisAttractKWrap');
			if (kWrap) {
				ev.preventDefault();
				ev.stopPropagation();
				var kStep = ev.shiftKey ? 0.2 : 0.05;
				writeAttractK(readAttractK() + (ev.deltaY < 0 ? kStep : -kStep), true);
				applyHierarchicalAttractors();
				return;
			}
			var wrap = ev.target && ev.target.closest && ev.target.closest('#ocisSpatialScaleWrap');
			if (!wrap) return;
			ev.preventDefault();
			ev.stopPropagation();
			var cur = readScale();
			var step = ev.shiftKey ? 0.2 : 0.05;
			writeScale(cur + (ev.deltaY < 0 ? step : -step), true);
			rebuildMapped();
			applyHierarchicalAttractors();
		}, { passive: false });

		var tries = 0;
		var timer = setInterval(function () {
			tries += 1;
			captureInitialBBox(false);
			hookAttractorTick();
			applyStubAttraction();
			watchDeviceLoss();
			if (tries > 80) clearInterval(timer);
		}, 250);

		var kindWrapEl = document.getElementById('ocisForceKindWrap');
		if (kindWrapEl) {
			kindWrapEl.addEventListener('toggle', function () {
				if (kindWrapEl.open) syncForceKindUi();
			});
		}
		bindSpatialSettings();
		[0, 200, 800].forEach(function (ms) {
			setTimeout(function () {
				syncForceKindUi();
				syncToggleUi();
				hookAttractorTick();
				applyStubAttraction();
			}, ms);
		});
	}

	/** 设置面板里的「运动时长」「整体跟随 SHP 位移」。面板是懒渲染的，用事件委托 + 出现时回填。 */
	function bindSpatialSettings() {
		document.addEventListener('change', function (ev) {
			var t = ev.target;
			if (!t || !t.id) return;
			if (t.id === 'ocisSpatialDuration') {
				var v = readDuration();
				t.value = String(v);
				try { localStorage.setItem(DURATION_KEY, String(v)); } catch (e) { /* ignore */ }
				// 运行中改时长：按新值重算剩余时间，否则本次运动仍按旧时长停
				if (v > 0) {
					if (spatialActive) spatialEndsAt = Date.now() + v * 1000;
					if (freeForceTypes && freeForceTypes.size > 0) {
						freeForceEndsAt = Date.now() + v * 1000;
						freeForceNotified = false;
					}
				} else {
					spatialEndsAt = 0;
					freeForceEndsAt = 0;
					freeForceNotified = false;
				}
			} else if (t.id === 'ocisSpatialFollowAll') {
				try { localStorage.setItem(FOLLOW_ALL_KEY, t.checked ? '1' : '0'); } catch (e) { /* ignore */ }
				if (spatialActive) {
					applyHierarchicalAttractors();
					freezeSettledNodes();
				}
			}
		});
		var tries = 0;
		var timer = setInterval(function () {
			tries += 1;
			var durEl = document.getElementById('ocisSpatialDuration');
			var folEl = document.getElementById('ocisSpatialFollowAll');
			if (durEl && !durEl.__ocisInit) {
				durEl.value = String(readDuration());
				durEl.__ocisInit = true;
			}
			if (folEl && !folEl.__ocisInit) {
				folEl.checked = readFollowAll();
				folEl.__ocisInit = true;
			}
			if ((durEl && folEl) || tries > 120) clearInterval(timer);
		}, 500);
	}

	/**
	 * 页面加载后若上次「空间分布」是开着的（sessionStorage sticky），图就绪后自动恢复。
	 * Canvas 2D 回退由 canvas2d-fallback 的 2D 版负责恢复，这里检测到回退就让位。
	 */
	function autoResumeSpatial() {
		if (!stickyOn()) return;
		var tries = 0;
		var timer = setInterval(function () {
			tries += 1;
			if (fallback2dOn()) { clearInterval(timer); return; }
			var g = gObj();
			if (!g || !graphOf(g)) {
				if (tries > 75) clearInterval(timer);
				return;
			}
			clearInterval(timer);
			if (!spatialActive) runSpatial({ auto: true });
		}, 400);
	}

	wireUi();
	autoResumeSpatial();
	if (overlayWanted()) {
		startPaintLoop();
		if (showShpLayer || (showAttractLayer && forceKindOn('shp'))) ensureShpData();
	}

	window.__ocisSpatial = {
		run: runSpatial,
		rebuild: rebuildMapped,
		rehook: function () {
			hookAttractorTick();
			disableGlobalSprings();
			syncGpuSpringFromPositions();
			if (spatialActive) {
				softenPhysicsForSpatial();
				applyHierarchicalAttractors();
			}
			applyPerEdgeSprings();
			applyStubAttraction();
		},
		springLengthFromPositions: springLengthFromPositions,
		syncGpuSpringFromPositions: syncGpuSpringFromPositions,
		stop: stopSpatialAttract,
		isActive: function () { return spatialActive; },
		/** 排障用：Mac/远端出问题时让用户跑 `copy(JSON.stringify(__ocisSpatial.diag()))`。 */
		diag: function () {
			var g = gObj();
			var graph = g && typeof g.getGraph === 'function' ? g.getGraph() : null;
			var matchedNodes = countMatchedNodes();
			return {
				active: spatialActive,
				sticky: stickyOn(),
				paused: spatialPaused,
				busy: busy,
				targets: Object.keys(forceTargets || {}).length,
				matchedNodes: matchedNodes,
				ticks: tickStats.count,
				tickAgeMs: tickStats.lastTickAt ? (Date.now() - tickStats.lastTickAt) : null,
				selfDriven: tickStats.selfDriven,
				durationSec: readDuration(),
				forceKinds: { shp: forceKindOn('shp'), canal: forceKindOn('canal'), stub: forceKindOn('stub') },
				spatialEndsInMs: spatialEndsAt ? Math.max(0, spatialEndsAt - Date.now()) : null,
				freeForceOn: !!(freeForceTypes && freeForceTypes.size > 0),
				freeForceSteps: freeForceSteps,
				freeForceEndsInMs: freeForceEndsAt ? Math.max(0, freeForceEndsAt - Date.now()) : null,
				mappedShp: mappedShp ? mappedShp.length : 0,
				rawShpAll: rawShpAll ? rawShpAll.length : 0,
				rawGateGis: rawGateGis ? Object.keys(rawGateGis).length : 0,
				nodes: graph && graph.positions ? Math.floor(graph.positions.length / 2) : 0,
				bbox: initialBBox,
				center: scaleCenter,
				dpr: window.devicePixelRatio,
				webgpu: !!navigator.gpu,
				canvasPx: g && g.renderer && g.renderer.canvas
					? { w: g.renderer.canvas.width, h: g.renderer.canvas.height, pr: g.renderer.pixelRatio }
					: null,
				lastShpUrl: lastShpUrl,
				lastShpError: lastShpError,
				lastSpatialError: lastSpatialError,
				deviceWatched: deviceWatch.attached,
				deviceLostAt: deviceWatch.lostAt,
				deviceLostReason: deviceWatch.reason
			};
		},
		resetScaleCenter: resetScaleCenter,
		captureInitialBBox: captureInitialBBox,
		getInitialBBox: function () { return initialBBox; },
		getScaleCenter: function () { return scaleCenter; },
		setShowShpLayer: function (on) {
			setShpVisible(!!on);
		},
		setShowAttractLayer: function (on) {
			setAttractVisible(!!on);
		},
		ensureShpData: ensureShpData,
		flags: function () {
			return {
				shp: showShpLayer,
				attract: showAttractLayer,
				center: showScaleCenter
			};
		},
		setShowScaleCenter: function (on) {
			showScaleCenter = !!on;
			persistFlags();
			syncToggleUi();
			if (showScaleCenter || overlayWanted()) startPaintLoop();
		}
	};
})();
