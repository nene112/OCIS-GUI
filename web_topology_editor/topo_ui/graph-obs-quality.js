/**
 * 拓扑页「实测质量」：把 /api/obs-quality 的结果按模型节点着色 + 列表分析。
 *
 * - 侧栏按钮 #ocisObsQualityBtn（与 约束核对 / 数据同化 同一挂点）
 * - overlay canvas #topo-obs-quality-overlay（z-index 5，低于 TopoLive 的 6）
 * - 等级：A 覆盖≥90% 无异常；B 覆盖≥60% 异常<1%；C 有数据但不达标；D 窗口内无实测
 * - 只画有实测的节点；勾「标出无实测」才画 D 级灰环
 */
(function ocisObsQuality() {
	'use strict';

	var GRADE_COLOR = {
		A: '#22c55e',
		B: '#eab308',
		C: '#ef4444',
		D: '#94a3b8'
	};
	var GRADE_LABEL = { A: '优', B: '良', C: '差', D: '无' };
	var FLOW_COLOR = '#5470c6';
	var LEVEL_COLOR = '#ee6666';
	var OVERLAY_ID = 'topo-obs-quality-overlay';
	var STYLE_KEY = 'ocisObsQualityStyle';
	var PAD = 2.2; // 环半径 = nodeScale * PAD * 0.5 * 用户倍率

	/** 着色样式（颜色 + 环大小），存在 localStorage 里。 */
	var style = loadStyle();

	function loadStyle() {
		var def = { scale: 1, colors: Object.assign({}, GRADE_COLOR) };
		try {
			var raw = localStorage.getItem(STYLE_KEY);
			if (!raw) return def;
			var saved = JSON.parse(raw);
			if (saved && isFinite(saved.scale)) def.scale = Math.max(0.4, Math.min(4, Number(saved.scale)));
			if (saved && saved.colors) {
				Object.keys(GRADE_COLOR).forEach(function (k) {
					if (typeof saved.colors[k] === 'string' && /^#[0-9a-f]{6}$/i.test(saved.colors[k])) {
						def.colors[k] = saved.colors[k];
					}
				});
			}
		} catch (e) { /* ignore */ }
		return def;
	}

	function saveStyle() {
		try { localStorage.setItem(STYLE_KEY, JSON.stringify(style)); } catch (e) { /* ignore */ }
	}

	function gradeColor(grade) {
		var hex = style.colors[grade] || style.colors.C || GRADE_COLOR.C;
		return hex;
	}

	function gradeColorAlpha(grade, alpha) {
		var hex = gradeColor(grade).replace('#', '');
		var r = parseInt(hex.slice(0, 2), 16);
		var g = parseInt(hex.slice(2, 4), 16);
		var b = parseInt(hex.slice(4, 6), 16);
		return 'rgba(' + r + ', ' + g + ', ' + b + ', ' + (alpha == null ? 0.95 : alpha) + ')';
	}

	var state = {
		items: [],
		nodes: 0,
		byName: Object.create(null),
		nameToId: Object.create(null),
		paint: true,
		showMissing: false,
		ready: false,
		frame: 0,
		// 最小供水网络高亮：由实测数据算出的节点集合（模拟量名 → true）
		minSupply: { on: false, nodes: Object.create(null) },
		// 边界重建结果：下拉选中的 result_opt 文件、已解析的方案、是否叠加到过程线
		recon: {
			rel: '',
			active: false,
			plan: null,
			planRel: '',
			pending: null,
			pendingRel: '',
			files: [],
			column: ''
		},
		selectedNode: '',
		lastObs: null,
		// 重建效果指标：按项目口径只在日尺度算 NSE / R² / KGE（逐时只作形态参考）
		metrics: {
			key: '',
			rows: null,
			busy: false,
			token: 0,
			cache: Object.create(null)
		},
		obsRows: Object.create(null)
	};

	var overlay = null;
	var ctx = null;
	var raf = 0;
	/** 最近一次渲染的等级计数，供着色设置窗口刷新图例。 */
	var lastGrades = null;

	function caseName() {
		try {
			return String(new URLSearchParams(window.location.search).get('data') || '').trim();
		} catch (e) {
			return '';
		}
	}

	function gObj() { return window.g || null; }

	function graphOf(g) {
		return g && typeof g.getGraph === 'function' ? g.getGraph() : null;
	}

	function isDark() { return document.body.classList.contains('dark'); }

	function dpr() {
		var g = gObj();
		if (g && g.renderer && g.renderer.pixelRatio > 0) return Number(g.renderer.pixelRatio);
		return window.devicePixelRatio || 1;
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

	/* ---------- overlay ---------- */

	function ensureOverlay() {
		var host = document.querySelector('.canvas-container') ||
			(document.getElementById('graph-canvas') && document.getElementById('graph-canvas').parentElement);
		if (!host) return null;
		overlay = document.getElementById(OVERLAY_ID);
		if (!overlay) {
			overlay = document.createElement('canvas');
			overlay.id = OVERLAY_ID;
			overlay.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:5;';
			var cs = window.getComputedStyle(host);
			if (cs.position === 'static') host.style.position = 'relative';
			host.appendChild(overlay);
		}
		ctx = overlay.getContext('2d');
		return overlay;
	}

	function resizeOverlay() {
		if (!ensureOverlay()) return;
		var r = dpr();
		var w = overlay.clientWidth || (overlay.parentElement && overlay.parentElement.clientWidth) || 800;
		var h = overlay.clientHeight || (overlay.parentElement && overlay.parentElement.clientHeight) || 600;
		overlay.width = Math.max(1, Math.floor(w * r));
		overlay.height = Math.max(1, Math.floor(h * r));
		ctx.setTransform(r, 0, 0, r, 0, 0);
	}

	function worldToCss(g, wx, wy) {
		var s = g.camera.worldToScreen(wx, wy);
		var r = dpr();
		var sx = s && s.length >= 2 ? s[0] : (s && s.x);
		var sy = s && s.length >= 2 ? s[1] : (s && s.y);
		return [Number(sx) / r, Number(sy) / r];
	}

	/** 名字 → 节点 id。节点集合会随「最小供水网络」变化，隔帧重建。 */
	function rebuildNameMap(graph) {
		var map = Object.create(null);
		if (!graph || typeof graph.activeNodeIds !== 'function') return map;
		graph.activeNodeIds().forEach(function (id) {
			var node = graph.getNode(id);
			var p = (node && node.properties) || {};
			var name = String(p.name || p.title || '').trim();
			if (name) map[name] = id;
		});
		return map;
	}

	function nodeRadius(g) {
		var base = (g && g.renderer && g.renderer.nodeScale > 0) ? Number(g.renderer.nodeScale) : 8;
		var k = (style && isFinite(style.scale)) ? Number(style.scale) : 1;
		return Math.max(4, base * PAD * 0.5 * k);
	}

	function paint() {
		var g = gObj();
		var graph = graphOf(g);
		if (!ensureOverlay() || !ctx || !g || !graph || !g.camera ||
			typeof g.camera.worldToScreen !== 'function') {
			raf = requestAnimationFrame(paint);
			return;
		}
		if (overlay.width < 2) resizeOverlay();
		ctx.clearRect(0, 0, overlay.clientWidth || 1, overlay.clientHeight || 1);

		if (state.paint && state.items.length) {
			if ((state.frame++ % 90) === 0) state.nameToId = rebuildNameMap(graph);
			var pos = graph.positions;
			var r = nodeRadius(g);
			var n = 0;
			state.items.forEach(function (item) {
				var id = state.nameToId[item.node];
				if (id == null || !pos) return;
				var p = worldToCss(g, pos[id * 2], pos[id * 2 + 1]);
				ctx.beginPath();
				ctx.arc(p[0], p[1], r, 0, Math.PI * 2);
				ctx.strokeStyle = gradeColor(item.grade);
				ctx.lineWidth = item.grade === 'C' ? 3 : 2.2;
				ctx.stroke();
				n += 1;
			});
			// 无实测：节点多，只在勾选时画，且细一点
			if (state.showMissing && graph.activeNodeIds) {
				var seen = Object.create(null);
				state.items.forEach(function (it) { seen[it.node] = true; });
				graph.activeNodeIds().forEach(function (id) {
					var node = graph.getNode(id);
					var p2 = (node && node.properties) || {};
					var nm = String(p2.name || p2.title || '').trim();
					if (!nm || seen[nm]) return;
					var p = worldToCss(g, pos[id * 2], pos[id * 2 + 1]);
					ctx.beginPath();
					ctx.arc(p[0], p[1], r * 0.7, 0, Math.PI * 2);
					ctx.strokeStyle = gradeColorAlpha('D', 0.55);
					ctx.lineWidth = 1;
					ctx.stroke();
				});
			}
			state.drawn = n;
		}
		// 最小供水网络高亮：青色虚线外圈，表示"本次按实测算出的供水范围"。
		// 与等级着色无关，关掉「图上着色」也保留。
		if (state.minSupply && state.minSupply.on && graph && graph.positions && !window.OcisMinSupply) {
			if (!state.nameToId || !Object.keys(state.nameToId).length) {
				state.nameToId = rebuildNameMap(graph);
			}
			var posM = graph.positions;
			var rM = nodeRadius(g);
			Object.keys(state.minSupply.nodes).forEach(function (nm) {
				var idM = state.nameToId[nm];
				if (idM == null) return;
				var pM = worldToCss(g, posM[idM * 2], posM[idM * 2 + 1]);
				ctx.save();
				ctx.setLineDash([4, 3]);
				ctx.beginPath();
				ctx.arc(pM[0], pM[1], rM * 1.45, 0, Math.PI * 2);
				ctx.strokeStyle = '#06b6d4';
				ctx.lineWidth = 2;
				ctx.stroke();
				ctx.restore();
			});
		}

		drawFlash(g, graph);
		raf = requestAnimationFrame(paint);
	}

	/**
	 * 边界重建：按「有实测的分水口」→ 最小供水网络 → SLP 求解完整边界流量方案。
	 * 服务端是 POST /api/opt-milp/prebuild-boundary（非 dryRun）：取数、写需水表、
	 * 跑 solver_type=3、轮询到结束，返回 action_* 的完整方案预览。
	 */
	function runBoundaryRebuild() {
		var caseN = caseName();
		if (!caseN) { setStatus('先打开一个案例', true); return; }
		var startEl = document.getElementById('ocisObsqStart');
		var endEl = document.getElementById('ocisObsqEnd');
		var start = startEl && startEl.value ? startEl.value + ' 00:00:00' : '';
		var end = endEl && endEl.value ? endEl.value + ' 23:59:59' : '';
		var btn = document.getElementById('ocisObsqBoundaryBtn');
		if (btn) { btn.disabled = true; btn.textContent = '求解中…'; }
		setStatus('边界重建：按实测分水口建网络并求解 SLP…', false);
		var done = function () {
			if (btn) { btn.disabled = false; btn.textContent = '边界重建'; }
		};
		// 分块重建时轮询进度，状态栏显示「分块重建 2/5」
		var progressTimer = null;
		var startProgressPoll = function () {
			if (progressTimer) return;
			progressTimer = setInterval(function () {
				fetch('/api/opt-milp/reconstruct-progress').then(function (r) { return r.json(); }).then(function (p) {
					var pr = (p && p.progress) || {};
					if (pr.active) {
						setStatus('边界重建：' + (pr.message || '分块重建中…'), false);
					}
				}).catch(function () { /* ignore */ });
			}, 2500);
		};
		var stopProgressPoll = function () {
			if (progressTimer) { clearInterval(progressTimer); progressTimer = null; }
		};
		var rp = readRebuildParams();
		fetch('/api/opt-milp/prebuild-boundary', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				case: caseN, start: start, end: end, stepSec: rp.stepSec, timeoutSec: 1800,
				saveNetwork: false, slackWeight: rp.slackWeight, obsWeight: rp.obsWeight,
				iterations: rp.iterations, minFit: rp.minFit, blockHours: rp.blockHours
			})
		}).then(function (r) { startProgressPoll(); return r; }).then(function (r) { return r.json().then(function (b) { return { ok: r.ok, body: b }; }); })
			.then(function (pack) {
				var res = pack.body || {};
				if (!pack.ok || res.ok === false) {
					throw new Error(res.error || res.job && res.job.error || ('HTTP 失败'));
				}
				// 套用这次求解所用的网络（与「最小供水网络」按钮同一套图层）
				var msUp = res.minSupply || {};
				var pools = msUp.selectedPools || msUp.poolSources || [];
				var nodes = msUp.selectedNodes || (Array.isArray(msUp.nodes) ? msUp.nodes : []);
				if (nodes.length && window.OcisMinSupply && typeof window.OcisMinSupply.applyNetwork === 'function') {
					var set = Object.create(null);
					nodes.forEach(function (n) { set[n] = true; });
					state.minSupply = { on: true, nodes: set, pools: pools.length };
					window.OcisMinSupply.applyNetwork(
						{ caseName: caseN, poolSources: pools, nodes: nodes },
						{ summary: '边界重建：' + pools.length + ' 渠段 / ' + nodes.length + ' 节点', source: 'obs' }
					);
					try {
						sessionStorage.setItem('ocisMinSupplySelection', JSON.stringify({
							caseName: caseN, poolSources: pools, nodes: nodes
						}));
					} catch (e) { /* ignore */ }
				}
				state.lastRebuild = res;
				// 结果文件：优先 result_opt 里带标记的那份，其次 opt_milp/action_3.csv
				// 预览走优化调度的 previewPlan（热图），它读的是**宽表** action_3.csv；
				// action_3_td.csv 是 tidy 三列，热图组件不认，所以必须先挑宽表。
				var relFile = '';
				var files = (res.job && res.job.files) || [];
				for (var fi = 0; fi < files.length; ++fi) {
					if (/action_3\.csv$/i.test(String(files[fi]))) { relFile = String(files[fi]); break; }
				}
				if (!relFile) {
					for (var fj = 0; fj < files.length; ++fj) {
						if (/action(_3)?(_td)?\.csv$/i.test(String(files[fj]))) { relFile = String(files[fj]); break; }
					}
				}
				// 分块重建只回一个合并后的 action_reconstruct_*.csv，也认它
				if (!relFile && files.length && /reconstruct/i.test(String(files[0]))) {
					relFile = String(files[0]);
				}
				if (!relFile && res.preview && (res.preview.rel || res.preview.file)) {
					relFile = res.preview.rel || ('opt_milp/' + res.preview.file);
				}
				state.lastRebuildFile = relFile;
				var pv = res.preview || {};
				var nGate = pv.columns ? pv.columns.length : (pv.nonZeroColumns || 0);
				var nTime = pv.times ? pv.times.length : 0;
				var file = (pv.file || res.job && res.job.file || '').replace(/^.*[\\/]/, '');
				var blockInfo = (res.blocks && res.blocks.count) ? ('，分块 ' + res.blocks.count + ' × ' + res.blocks.blockHours + 'h') : '';
				var mM = res.metrics || {};
				var mO = mM.overall || {};
				var metricInfo = '';
				if (typeof mO.fitIntake === 'number') {
					metricInfo = '，需求匹配 ' + Math.round(mO.fitIntake * 100) + '%';
					if (typeof mO.fitObs === 'number' && mO.fitObs > 0) metricInfo += ' · 观测拟合 ' + Math.round(mO.fitObs * 100) + '%';
					if (typeof mO.smoothness === 'number') metricInfo += ' · 平滑 ' + mO.smoothness;
				} else if (typeof mO.fit === 'number') {
					metricInfo = '，匹配度 ' + Math.round(mO.fit * 100) + '%' + (typeof mO.smoothness === 'number' ? (' · 平滑 ' + mO.smoothness) : '');
				}
				var netInfo = res.useMinSupply ? ' · 最小供水网络' : '';
				var missingGates = Array.isArray(res.notInEdgesGates) ? res.notInEdgesGates : [];
				var missingInfo = missingGates.length
					? ('；另 ' + missingGates.length + ' 个 Gates.ini 闸不在 edges 拓扑、不参与重建：' + missingGates.slice(0, 6).join('、') + (missingGates.length > 6 ? ' 等' : ''))
					: '';
				setStatus('边界重建完成：' + nGate + ' 闸 × ' + nTime + ' 时段' + blockInfo + metricInfo + netInfo +
					(file ? ('，方案 ' + file) : '') + '（需水表 ' + (res.demandFile || '') + '）' + missingInfo, false);
				// 新结果自动进下拉框并选中（分块重建优先用合并后的文件）
				refreshReconFiles((res.job && res.job.files && res.job.files[0]) || relFile || '');
				if (window.console && console.log) {
					console.log('[obsq] 边界重建结果', res);
				}
			})
			.catch(function (err) {
				setStatus('边界重建失败：' + ((err && err.message) || err), true);
			})
			.then(function () { stopProgressPoll(); }, function () { stopProgressPoll(); })
			.then(done, done);
	}

	/** 结果预览：直接复用「优化调度」的预览（previewPlan → 热图 + 满足度），与那边完全一致。
	 *  预览对象跟随「重建结果」下拉框；没选过就退回最近一次边界重建的结果。 */
	var nonlinearJob = null;
	async function runNonlinearRebuild() {
		var sel = document.getElementById('ocisObsqReconSelect');
		var rel = (sel && sel.value) || state.lastRebuildFile;
		if (!rel) { setStatus('先运行 SLP 边界重建，或选择已有 SLP 结果', true); return; }
		if (/nonlinear/i.test(rel)) { setStatus('请选择 SLP 初步重建结果作为初值', true); return; }
		var caseN = caseName();
		var button = document.getElementById('ocisObsqNonlinearBtn');
		var cancel = document.getElementById('ocisObsqNonlinearCancel');
		var payload = { case: caseN, file: rel };
		payload.reachExchange = document.getElementById('ocisNonlinear_reachExchange').checked;
		var probeHours = Number(document.getElementById('ocisNonlinear_hours').value);
		if (probeHours > 0) payload.hours = probeHours;
		['kp', 'ki', 'kd', 'maxDq', 'warmupHours', 'controlSec', 'solverSec'].forEach(function (key) {
			payload[key] = Number(document.getElementById('ocisNonlinear_' + key).value);
		});
		button.disabled = true;
		try {
			setStatus('非线性重建：检查 SLP 初值与实测水深…', false);
			var response = await fetch('/api/opt-milp/nonlinear-boundary', {
				method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
			});
			var job = await response.json();
			if (!response.ok) throw new Error(job.error || '启动失败');
			nonlinearJob = job.id;
			cancel.disabled = false;
			while (job.status === 'running') {
				setStatus('非线性重建 ' + Math.round((job.progress || 0) * 100) + '%：' + job.message, false);
				await new Promise(function (resolve) { setTimeout(resolve, 1800); });
				var poll = await fetch('/api/opt-milp/nonlinear-boundary/' + encodeURIComponent(job.id));
				job = await poll.json();
				if (!poll.ok) throw new Error(job.error || '查询失败');
			}
			if (job.status !== 'completed') throw new Error(job.error || job.message);
			var result = job.result;
			if (caseName() !== caseN) { setStatus('案例 ' + caseN + ' 的非线性重建已完成', false); return; }
			if (result.improved) state.lastRebuildFile = result.file;
			refreshReconFiles(result.improved ? result.file : rel);
			setStatus('非线性重建完成：水深 RMSE ' + result.baseline.overall.rmse_m.toFixed(4) + ' → ' +
				result.nonlinear.overall.rmse_m.toFixed(4) + ' m；独立回放 ΔQ=' + result.replayMaxDischargeDelta.toExponential(2) +
				(result.improved ? '。已选择水动力实际流量结果。' : '。本次未改善基线，保留原 SLP 选择；需调整 PID 参数。') +
			'指令、水深及验收报告已保存至 result_opt。' + (result.reachModel ? ' 每渠段侧向补水/分水：' + result.reachModel.reaches.length + ' 对。' : ''), !result.improved);
		} catch (err) { setStatus('非线性重建：' + err.message, true); }
		finally { nonlinearJob = null; button.disabled = false; cancel.disabled = true; }
	}

	function previewRebuild() {
		var sel = document.getElementById('ocisObsqReconSelect');
		var rel = (sel && sel.value) || state.recon.rel || state.lastRebuildFile || '';
		if (!rel) {
			setStatus('还没有可预览的方案：先点「边界重建」，或在下拉框选一个重建结果', true);
			return;
		}
		if (window.NVOptMilp && typeof window.NVOptMilp.previewPlan === 'function') {
			window.NVOptMilp.previewPlan(caseName(), rel, '边界重建结果 · ' + rel.split('/').pop());
			setStatus('打开结果预览：' + rel, false);
			return;
		}
		setStatus('预览组件未加载（nvOptMilp）', true);
	}

	/* ---------- 重建结果下拉 + 重建效果分析 ---------- */

	/** 叠加到过程线的重建流量颜色（与实测流量蓝、水深红都区分开）。 */
	var RECON_COLOR = '#f59e0b';

	function setReconHint(text, bad) {
		var el = document.getElementById('ocisObsqReconHint');
		if (!el) return;
		el.textContent = text || '';
		el.classList.toggle('is-bad', !!bad);
	}

	function checkName(ms) {
		var d = new Date(Number(ms));
		if (!isFinite(d.getTime())) return '';
		function p2(v) { return (v < 10 ? '0' : '') + v; }
		return (d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes());
	}

	function updateReconBtn() {
		var btn = document.getElementById('ocisObsqReconBtn');
		var sel = document.getElementById('ocisObsqReconSelect');
		var simBtn = document.getElementById('ocisObsqSimBtn');
		if (!btn) return;
		var has = !!(sel && sel.value);
		btn.disabled = !has;
		if (simBtn) {
			simBtn.disabled = !has;
			simBtn.title = has
				? '把所选重建边界（' + sel.value + '）作为 3D 仿真闸门目标，在 3D 界面自动开算'
				: '先在 result_opt 里选择一份重建结果';
		}
		btn.textContent = (state.recon.active && has) ? '取消分析' : '重建效果分析';
		// 未选重建结果时隐藏 NSE/R²/KGE 三列（全是没有意义的“—”），把宽度还给主表
		var dlg = document.getElementById('ocisObsQualityDlg');
		if (dlg) dlg.classList.toggle('has-recon', has);
	}

	/** rel → /api/schedule-files 的那一行（sidecar 补全的 metricsTable / network / metricsBlocks 都在里面）。 */
	function reconFileOf(rel) {
		var files = state.recon.files || [];
		for (var i = 0; i < files.length; ++i) {
			if (files[i] && files[i].rel === rel) return files[i];
		}
		return null;
	}

	/**
	 * 套用“该重建结果当时用的网络拓扑”（sidecar 的 network 字段）。
	 * 与「最小供水网络」图层共用同一套 keep 规则；旧结果没有 network 就什么都不做，保持原状态。
	 */
	function applyReconNetwork(file) {
		var net = file && file.network;
		if (!net || !Array.isArray(net.nodes) || !net.nodes.length) return false;
		var caseN = caseName();
		var pools = Array.isArray(net.poolSources) ? net.poolSources.slice() : [];
		var nodes = net.nodes.slice();
		var set = Object.create(null);
		nodes.forEach(function (n) { if (n) set[n] = true; });
		// 图层不在时 state.minSupply 仍让 fallback 画布画青色虚线外圈（与实测最小供水网络同口径）
		state.minSupply = { on: true, nodes: set, pools: pools.length };
		if (window.OcisMinSupply && typeof window.OcisMinSupply.applyNetwork === 'function') {
			try {
				window.OcisMinSupply.applyNetwork(
					{ caseName: caseN, poolSources: pools, nodes: nodes },
					{ summary: '重建结果网络 · ' + nodes.length + ' 节点', source: 'recon-result' }
				);
			} catch (e) { /* 图层异常不阻断指标展示 */ }
		}
		try {
			sessionStorage.setItem('ocisMinSupplySelection', JSON.stringify({
				caseName: caseN, poolSources: pools, nodes: nodes
			}));
		} catch (e) { /* ignore */ }
		return true;
	}

	/** 拉 result_opt 里的重建结果（action_reconstruct_* / block_reconstruct_* / action_td_reconstruct-*）。
	 *  新文件在前；preferred 命中就选中它，否则选最新一个。 */
	function refreshReconFiles(preferred) {
		var sel = document.getElementById('ocisObsqReconSelect');
		var name = caseName();
		if (!sel) return Promise.resolve();
		if (!name) {
			sel.innerHTML = '';
			sel.appendChild(new Option('（未打开案例）', ''));
			state.recon.files = [];
			updateReconBtn();
			return Promise.resolve();
		}
		return fetch('/api/schedule-files?case=' + encodeURIComponent(name) + '&dir=result_opt')
			.then(function (res) { return res.json(); })
			.then(function (data) {
				var files = ((data && data.files) || []).filter(function (f) {
					return f && f.rel && /reconstruct/i.test(String(f.name || ''));
				});
				state.recon.files = files;
				sel.innerHTML = '';
				if (!files.length) {
					sel.appendChild(new Option('（result_opt 里没有重建结果）', ''));
					state.recon.rel = '';
					updateReconBtn();
					setReconHint('');
					return;
				}
				files.forEach(function (f) {
					var label = String(f.name || f.rel);
					if (f.tag) label += ' · ' + f.tag;
					if (f.mtime) label += ' · ' + checkName(f.mtime);
					sel.appendChild(new Option(label, f.rel));
				});
				var want = preferred || state.recon.rel || state.lastRebuildFile || '';
				var idx = -1;
				for (var i = 0; i < sel.options.length; ++i) {
					if (sel.options[i].value === want) { idx = i; break; }
				}
				sel.selectedIndex = idx >= 0 ? idx : 0;
				state.recon.rel = sel.value;
				showReconMetaFor(state.recon.rel);
				// 选中重建结果时把该结果当时的网络拓扑一起套上（旧结果无 network 则不动作）
				applyReconNetwork(reconFileOf(state.recon.rel));
				updateReconBtn();
				// 选中重建结果后自动把全表指标算出来
				if (state.recon.rel && state.items.length) computeMetricsForRel(state.recon.rel);
			})
			.catch(function () {
				sel.innerHTML = '';
				sel.appendChild(new Option('（读取重建结果失败）', ''));
				state.recon.rel = '';
				updateReconBtn();
			});
	}

	/** 显示所选重建结果“实际使用的权重/网络/指标”（来自 manifest / sidecar，服务端跟踪记录）。 */
	function showReconMetaFor(rel) {
		var el = document.getElementById('ocisObsqReconMeta');
		if (!el) return;
		var file = reconFileOf(rel);
		if (!file) { el.textContent = ''; el.title = ''; return; }
		var p = file.params || {};
		var net = file.network || null;
		var netHasNodes = !!(net && Array.isArray(net.nodes) && net.nodes.length);
		var netName = (net && net.name) || file.networkName || '';
		var parts = [];
		if (p.stepSec) parts.push('时间步 ' + (p.stepSec % 3600 === 0 ? (p.stepSec / 3600) + 'h' : (p.stepSec / 60) + 'min'));
		if (p.obsWeight != null) parts.push('跟踪权重 ' + Number(p.obsWeight).toFixed(2));
		if (p.slackWeight != null) parts.push('松弛 ' + p.slackWeight);
		if (p.iterations != null) parts.push('迭代 ' + p.iterations);
		if (p.minFit != null) parts.push('最小匹配 ' + p.minFit);
		if (p.blockHours) parts.push('分块 ' + p.blockHours + 'h');
		// 块数：优先 sidecar 的 metricsBlocks 条数，其次旧的 blocks 字段；二者同源，只显示一次
		var blockCount = (Array.isArray(file.metricsBlocks) && file.metricsBlocks.length)
			? file.metricsBlocks.length
			: file.blocks;
		if (blockCount) parts.push('块数 ' + blockCount);
		var netSha = (net && net.edgesSha256) || (file.topology && file.topology.edgesSha256) || '';
		if (netHasNodes) {
			var netPart = '网络 ' + (netName || '（未命名）') + '（' + net.nodes.length + ' 节点';
			if (netSha) netPart += ' · 边 sha ' + String(netSha).slice(0, 8);
			netPart += '）';
			parts.push(netPart);
		} else if (netName) {
			parts.push('网络 ' + netName);
		}
		if (file.metrics && file.metrics.fit != null) parts.push('匹配度 ' + (Number(file.metrics.fit) * 100).toFixed(0) + '%');
		if (file.metrics && file.metrics.fitObs != null) parts.push('观测拟合 ' + Number(file.metrics.fitObs).toFixed(2));
		if (file.obsMatched != null) parts.push('实测表 ' + file.obsMatched + (file.obsUsed != null ? ' · 重建用 ' + file.obsUsed : ''));
		if (file.savedAt) parts.push('保存 ' + String(file.savedAt).replace('T', ' ').slice(0, 19));
		// sidecar 缺网络：旧结果（或尚未补全）明确提示，避免误以为网络丢了
		var noNetHint = (!netHasNodes && !netName) ? '旧结果未存网络拓扑' : '';
		if (parts.length) {
			el.textContent = '权重记录：' + parts.join(' · ') + (noNetHint ? (' · ' + noNetHint) : '');
		} else {
			el.textContent = '权重记录：旧结果无参数元数据' + (noNetHint ? (' · ' + noNetHint) : '');
		}
		el.title = JSON.stringify({
			params: file.params,
			network: netHasNodes ? {
				name: net.name || file.networkName || '',
				networkNodes: net.networkNodes != null ? net.networkNodes : net.nodes.length,
				poolSources: net.poolSources || [],
				edgesSha256: netSha
			} : (file.networkName || null),
			topology: file.topology || null,
			metrics: file.metrics,
			metricsBlocks: (file.metricsBlocks || []).length,
			metaFromSidecar: !!file.metaFromSidecar,
			metaRel: file.metaRel || ''
		}, null, 2);
	}

	function onReconSelectChange() {
		var sel = document.getElementById('ocisObsqReconSelect');
		if (!sel) return;
		state.recon.rel = sel.value || '';
		showReconMetaFor(state.recon.rel);
		applyReconNetwork(reconFileOf(state.recon.rel));
		state.recon.plan = null;
		state.recon.planRel = '';
		state.recon.column = '';
		updateReconBtn();
		if (state.recon.rel) computeMetricsForRel(state.recon.rel);
		else {
			state.metrics.key = '';
			state.metrics.rows = null;
			clearMetricCells();
		}
		if (state.recon.active && state.recon.rel) {
			applyRecon(state.recon.rel);
		} else if (state.recon.active) {
			state.recon.active = false;
			updateReconBtn();
			setReconHint('');
			if (state.lastObs) paintObsChart();
		}
	}

	/** 读 /api/schedule-plan（和热图预览同一条解析链路），按 rel 缓存，切文件才重读。 */
	function loadReconPlan(rel) {
		var recon = state.recon;
		if (recon.planRel === rel && recon.plan) return Promise.resolve(recon.plan);
		if (recon.pendingRel === rel && recon.pending) return recon.pending;
		var url = '/api/schedule-plan?case=' + encodeURIComponent(caseName()) +
			'&file=' + encodeURIComponent(rel);
		recon.pendingRel = rel;
		recon.pending = fetch(url)
			.then(function (res) { return res.json(); })
			.then(function (plan) {
				if (!plan || plan.error) throw new Error((plan && (plan.error || plan.hint)) || '读取失败');
				recon.plan = plan;
				recon.planRel = rel;
				recon.pending = null;
				recon.pendingRel = '';
				return plan;
			})
			.catch(function (err) {
				recon.pending = null;
				recon.pendingRel = '';
				throw err;
			});
		return recon.pending;
	}

	/** 名字归一化：全角/半角、空白差异都不算差异（站名与模型节点名常不一致）。 */
	function normName(s) {
		var t = String(s == null ? '' : s);
		if (t.normalize) {
			try { t = t.normalize('NFKC'); } catch (e) { /* ignore */ }
		}
		return t.replace(/[\s\u3000]+/g, '').trim();
	}

	function stripGateSuffix(s) {
		return normName(s).replace(/(节制闸|分水闸|进水闸|退水闸|泄水闸|闸|口部|渠首|站)$/, '');
	}

	/** 模型节点/实测站名 → 重建方案里的列名（先精确，再忽略“闸/口部”等尾缀）。 */
	function reconColumnOf(plan, node, station) {
		var cols = (plan && plan.columns) || [];
		if (!cols.length) return '';
		var exact = Object.create(null);
		var loose = Object.create(null);
		cols.forEach(function (c) {
			var k = normName(c);
			if (exact[k] == null) exact[k] = c;
			var s = stripGateSuffix(c);
			if (s && loose[s] == null) loose[s] = c;
		});
		var cands = [node, station];
		var i;
		for (i = 0; i < cands.length; ++i) {
			var k = normName(cands[i]);
			if (k && exact[k]) return exact[k];
		}
		for (i = 0; i < cands.length; ++i) {
			var s = stripGateSuffix(cands[i]);
			if (s && loose[s]) return loose[s];
		}
		return '';
	}

	/** CSV 里的 "2025-05-01 00:00" 按观测过程线的口径编码（wall clock as UTC，与 obsTopoQuality.tsToMs 一致）。 */
	function naiveMs(label) {
		var m = String(label == null ? '' : label).match(
			/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?/);
		if (!m) return NaN;
		return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]),
			Number(m[4]), Number(m[5]), Number(m[6] || 0));
	}

	/** 方案里某一列 → ECharts 时间轴用的 [ms, 值] 点集。 */
	function reconPoints(plan, column) {
		var vals = (plan && plan.series && plan.series[column]) || [];
		var labels = (plan && plan.timeLabels) || [];
		var times = (plan && plan.times) || [];
		var t0 = plan && plan.t0 ? Date.parse(plan.t0) : NaN;
		var out = [];
		for (var i = 0; i < vals.length; ++i) {
			var v = vals[i];
			if (v == null || !isFinite(Number(v))) continue;
			var ms = naiveMs(labels[i]);
			if (!isFinite(ms) && isFinite(t0) && isFinite(times[i])) ms = t0 + Number(times[i]) * 1000;
			if (!isFinite(ms)) continue;
			out.push([ms, Number(v)]);
		}
		return out;
	}

	function applyRecon(rel) {
		state.recon.rel = rel;
		setReconHint('读取重建结果：' + String(rel).split('/').pop() + '…', false);
		return loadReconPlan(rel).then(function () {
			state.recon.active = true;
			updateReconBtn();
			if (state.lastObs) {
				paintObsChart();
				reportReconHint();
			} else if (state.selectedNode) {
				showSeries(state.selectedNode);
			} else {
				setReconHint('先点表格里的一行节点，打开过程线后再分析', true);
			}
		}).catch(function (err) {
			state.recon.active = false;
			updateReconBtn();
			setReconHint('读取重建结果失败：' + ((err && err.message) || err), true);
		});
	}

	function reportReconHint() {
		var recon = state.recon;
		if (!recon.active || !recon.rel) return;
		var leaf = String(recon.rel).split('/').pop();
		if (recon.column) {
			setReconHint('已叠加 ' + leaf + ' · 列「' + recon.column + '」', false);
		} else if (state.lastObs) {
			setReconHint('重建结果里没有节点「' + state.lastObs.node + '」的列，换一个结果再试', true);
		}
	}

	function analyzeRecon() {
		var sel = document.getElementById('ocisObsqReconSelect');
		var rel = (sel && sel.value) || state.recon.rel;
		if (!rel) {
			setReconHint('先在下拉框选择重建结果', true);
			return;
		}
		if (state.recon.active && state.recon.rel === rel) {
			state.recon.active = false;
			state.recon.column = '';
			updateReconBtn();
			setReconHint('已取消重建叠加：' + String(rel).split('/').pop(), false);
			if (state.lastObs) paintObsChart();
			return;
		}
		applyRecon(rel);
	}

	/* ---------- 重建效果指标：日尺度 NSE / R² / KGE ---------- */

	var DAY_MS = 86400000;
	var METRIC_LABELS = ['NSE', 'R²', 'KGE'];

	/** 有并发上限的 map（obsdb 每站一次查询，42 个节点不能一把梭）。 */
	function mapLimit(items, limit, task) {
		return new Promise(function (resolve) {
			var out = new Array(items.length);
			var next = 0;
			var running = 0;
			var done = 0;
			if (!items.length) { resolve(out); return; }
			function pump() {
				while (running < limit && next < items.length) {
					(function (idx) {
						running += 1;
						Promise.resolve()
							.then(function () { return task(items[idx], idx); })
							.then(function (v) { out[idx] = v; }, function () { out[idx] = null; })
							.then(function () {
								running -= 1;
								done += 1;
								if (done === items.length) resolve(out);
								else pump();
							});
					})(next++);
				}
			}
			pump();
		});
	}

	/** 单站过程线，按「窗口」缓存：换重建结果不用重新拉实测。 */
	function stationSeries(item) {
		var w = state.window || {};
		var key = String(item.stationId) + '@' + (w.start || '') + '|' + (w.end || '');
		var cache = state.metrics.cache;
		if (cache[key]) return cache[key];
		var qs = '?case=' + encodeURIComponent(caseName()) +
			'&station_id=' + encodeURIComponent(item.stationId);
		if (w.start) qs += '&start=' + encodeURIComponent(w.start);
		if (w.end) qs += '&end=' + encodeURIComponent(w.end);
		cache[key] = fetch('/api/obs-quality/series' + qs)
			.then(function (res) { return res.json(); })
			.then(function (data) {
				if (!data || data.ok === false || !(data.series || []).length) return null;
				return data;
			})
			.catch(function () { return null; });
		return cache[key];
	}

	/** [ms, v] → 自然日平均值（日期按 naive UTC 编码，与过程线 / 方案同一口径）。 */
	function dailyMeanMap(points) {
		var acc = new Map();
		var i;
		for (i = 0; i < (points || []).length; ++i) {
			var p = points[i];
			if (!p) continue;
			var t = Number(p[0]);
			var v = Number(p[1]);
			if (!isFinite(t) || !isFinite(v)) continue;
			var day = Math.floor(t / DAY_MS);
			var cur = acc.get(day);
			if (cur) { cur.sum += v; cur.n += 1; }
			else acc.set(day, { sum: v, n: 1 });
		}
		var out = new Map();
		acc.forEach(function (a, day) { out.set(day, a.sum / a.n); });
		return out;
	}

	/** NSE / R²(=r²) / KGE，公式与 tools/ocismilpnet-mac-win/src/plot/kpi_calculation.py 一致；样本须 ≥3 天。 */
	function metricStats(obs, sim) {
		var n = obs.length;
		if (n < 3 || sim.length !== n) return null;
		var sumO = 0, sumS = 0, i;
		for (i = 0; i < n; ++i) { sumO += obs[i]; sumS += sim[i]; }
		var meanO = sumO / n;
		var meanS = sumS / n;
		var ssRes = 0, ssTot = 0, cov = 0, varO = 0, varS = 0;
		for (i = 0; i < n; ++i) {
			var dobs = obs[i] - meanO;
			var dsim = sim[i] - meanS;
			ssRes += (dobs - dsim) * (dobs - dsim);
			ssTot += dobs * dobs;
			cov += dobs * dsim;
			varO += dobs * dobs;
			varS += dsim * dsim;
		}
		if (!(ssTot > 0) || !(varO > 0) || !(varS > 0)) return null;
		var nse = 1 - ssRes / ssTot;
		var r = cov / Math.sqrt(varO * varS);
		var kge = NaN;
		if (meanO !== 0 && meanS !== 0) {
			var beta = meanS / meanO;
			var cvObs = Math.sqrt(varO / n) / meanO;
			var cvSim = Math.sqrt(varS / n) / meanS;
			if (cvObs !== 0) {
				var alpha = cvSim / cvObs;
				kge = 1 - Math.sqrt((r - 1) * (r - 1) + (alpha - 1) * (alpha - 1) + (beta - 1) * (beta - 1));
			}
		}
		return { nse: nse, r2: r * r, kge: kge, days: n };
	}

	/** 实测流量 vs 重建列 → 日尺度指标；对不齐/缺流量返回 null（表格显示 —）。 */
	function reconMetricsFor(data, plan, col) {
		var flow = null;
		var i;
		for (i = 0; i < (data.series || []).length; ++i) {
			var s = data.series[i];
			if (s && s.metric === 'flow' && (s.points || []).length) { flow = s; break; }
		}
		if (!flow) return null;
		var recon = reconPoints(plan, col);
		if (!recon.length) return null;
		var obsD = dailyMeanMap(flow.points);
		var simD = dailyMeanMap(recon);
		var days = [];
		obsD.forEach(function (v, day) { if (simD.has(day)) days.push(day); });
		days.sort(function (a, b) { return a - b; });
		var obsArr = [];
		var simArr = [];
		days.forEach(function (d) { obsArr.push(obsD.get(d)); simArr.push(simD.get(d)); });
		var stats = metricStats(obsArr, simArr);
		if (!stats) return { days: days.length };
		stats.column = col;
		return stats;
	}

	function clearMetricCells() {
		Object.keys(state.obsRows || {}).forEach(function (node) {
			var entry = state.obsRows[node];
			(entry.metricCells || []).forEach(function (td) {
				td.textContent = '—';
				td.className = 'ocis-obsq-metric';
				td.title = '';
			});
		});
	}

	function fillMetricCells(rows) {
		rows = rows || Object.create(null);
		var w = state.window || {};
		var span = (w.start || '').slice(0, 10) + ' ~ ' + (w.end || '').slice(0, 10);
		Object.keys(state.obsRows || {}).forEach(function (node) {
			var entry = state.obsRows[node];
			if (!entry) return;
			var st = rows[node] || null;
			var vals = [
				st && isFinite(st.nse) ? st.nse : null,
				st && isFinite(st.r2) ? st.r2 : null,
				st && isFinite(st.kge) ? st.kge : null
			];
			(entry.metricCells || []).forEach(function (td, i) {
				var v = vals[i];
				td.textContent = v == null ? '—' : v.toFixed(3);
				td.className = 'ocis-obsq-metric' + (v == null ? '' : (v >= 0.5 ? ' is-good' : (v >= 0 ? ' is-mid' : ' is-bad')));
				td.title = st
					? (METRIC_LABELS[i] + '（日尺度，自然日平均）：' + (st.days || 0) + ' 天' +
						(st.column ? '；列「' + st.column + '」' : '') + '；窗口 ' + span)
					: ('该节点没有可对齐的实测流量/重建列（窗口 ' + span + '）');
			});
		});
	}

	/** 选中重建结果后算全表指标：先读方案，再按节点并发拉实测过程线，日聚合后算 NSE/R²/KGE。
	 *  新结果（sidecar 有 metricsTable）直接读元数据，不再重算；旧结果仍走实时计算。 */
	function computeMetricsForRel(rel) {
		if (!rel || !state.items.length) { clearMetricCells(); return Promise.resolve(); }
		var w = state.window || {};
		var key = rel + '|' + (w.start || '') + '|' + (w.end || '');
		// 重建结果自带指标表：直接填，不 loadReconPlan、不拉 /api/obs-quality/series
		var metaFile = reconFileOf(rel);
		var metricsTable = metaFile && metaFile.metricsTable;
		if (metricsTable && typeof metricsTable === 'object' && !Array.isArray(metricsTable) &&
				Object.keys(metricsTable).length) {
			state.metrics.token += 1; // 作废还在路上的实时计算，避免旧请求回来覆盖
			state.metrics.busy = false;
			state.metrics.key = key;
			state.metrics.rows = metricsTable;
			fillMetricCells(metricsTable);
			setReconHint('重建指标来自结果元数据（无需重算）', false);
			return Promise.resolve();
		}
		if (state.metrics.key === key && state.metrics.rows) {
			fillMetricCells(state.metrics.rows);
			return Promise.resolve();
		}
		var token = ++state.metrics.token;
		state.metrics.busy = true;
		clearMetricCells();
		var items = state.items.filter(function (it) { return it && it.stationId; });
		setReconHint('计算重建效果指标：读取方案…', false);
		return loadReconPlan(rel).then(function (plan) {
			var done = 0;
			return mapLimit(items, 6, function (item) {
				done += 1;
				if (token === state.metrics.token && (done === 1 || done % 8 === 0)) {
					setReconHint('计算重建效果指标 ' + Math.min(done, items.length) + '/' + items.length + '…', false);
				}
				var col = reconColumnOf(plan, item.node, item.station);
				if (!col) return { node: item.node, stats: null };
				return stationSeries(item).then(function (data) {
					if (token !== state.metrics.token || !data) return { node: item.node, stats: null };
					return { node: item.node, stats: reconMetricsFor(data, plan, col) };
				});
			}).then(function (list) {
				if (token !== state.metrics.token) return;
				var rows = Object.create(null);
				var count = 0;
				list.forEach(function (r) {
					if (!r || !r.node) return;
					rows[r.node] = r.stats || null;
					if (r.stats && isFinite(r.stats.nse)) count += 1;
				});
				state.metrics.busy = false;
				state.metrics.rows = rows;
				state.metrics.key = key;
				fillMetricCells(rows);
				if (state.recon.active) reportReconHint();
				else {
					setReconHint('重建效果指标（日尺度）：' + count + ' 个节点有值 · ' +
						String(rel).split('/').pop(), false);
				}
			});
		}).catch(function () {
			if (token !== state.metrics.token) return;
			state.metrics.busy = false;
			setReconHint('重建效果指标计算失败', true);
		});
	}
	/* ---------- dialog ---------- */

	function fmtDate(d) {
		function p2(v) { return (v < 10 ? '0' : '') + v; }
		return d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate());
	}

	function ensureButton() {
		var btn = document.getElementById('ocisObsQualityBtn');
		if (!btn) {
			btn = document.createElement('button');
			btn.type = 'button';
			btn.id = 'ocisObsQualityBtn';
			btn.title = '按模型节点统计实测数据的覆盖与异常';
			btn.textContent = '实测质量检查';
		}
		btn.className = 'ocis-min-supply-chip ocis-layer-btn';
		var host = sideHost();
		if (btn.parentElement !== host) host.appendChild(btn);
	}

	/** 按实测数据算最小供水网络（服务端 prebuild dryRun），并高亮图层。 */
	function computeMinSupply() {
		var caseN = caseName();
		if (!caseN) { setStatus('先打开一个案例', true); return; }
		if (state.minSupply && state.minSupply.on) {
			state.minSupply = { on: false, nodes: Object.create(null) };
			if (window.OcisMinSupply && typeof window.OcisMinSupply.clear === 'function') {
				window.OcisMinSupply.clear();
			}
			setStatus('已关闭最小供水网络', false);
			return;
		}
		var startEl = document.getElementById('ocisObsqStart');
		var endEl = document.getElementById('ocisObsqEnd');
		var start = startEl && startEl.value ? startEl.value + ' 00:00:00' : '';
		var end = endEl && endEl.value ? endEl.value + ' 23:59:59' : '';
		setStatus('正在按实测数据计算最小供水网络…', false);
		fetch('/api/opt-milp/prebuild-boundary', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ case: caseN, start: start, end: end, stepSec: 3600, dryRun: true })
		}).then(function (r) { return r.json(); }).then(function (res) {
			if (!res || res.ok === false) throw new Error((res && res.error) || '计算失败');
			var nodes = (res.minSupply && res.minSupply.nodes) || [];
			if (!nodes.length) throw new Error('最小供水网络为空（实测目标没有落入渠池闭包）');
			var set = Object.create(null);
			nodes.forEach(function (n) { set[n] = true; });
			var pools = (res.minSupply.poolSources || []).slice();
			state.minSupply = { on: true, nodes: set, pools: pools.length };
			// 展示交给「最小供水网络」图层：同一套 keep 规则会同时过滤节点和边，
			// 网络外的节点/边按图层选项隐藏（这里显式关掉「显示网络外」，即删掉没用的）。
			var layer = window.OcisMinSupply;
			if (layer && typeof layer.applyNetwork === 'function') {
				layer.applyNetwork(
					{ caseName: caseN, poolSources: pools, nodes: nodes },
					{ summary: '实测最小供水网络：' + pools.length + ' 渠段 / ' + nodes.length + ' 节点', source: 'obs' }
				);

			}
			// 同步给优化调度：同一网络直接跑 SLP，结果也只展示这个网络
			try {
				sessionStorage.setItem('ocisMinSupplySelection', JSON.stringify({
					caseName: caseN,
					pools: res.minSupply.poolSources || [],
					poolSources: res.minSupply.poolSources || [],
					nodes: nodes
				}));
			} catch (e) { /* ignore */ }
			setStatus('最小供水网络：' + (res.minSupply.poolSources || []).length + ' 渠段 / ' + nodes.length +
				' 节点（含实测分水口与观测控制闸）', false);
		}).catch(function (err) {
			setStatus('最小供水网络计算失败：' + ((err && err.message) || err), true);
		});
	}
	function ensureDlg() {
		if (document.getElementById('ocisObsQualityDlg')) return;
		var dlg = document.createElement('div');
		dlg.id = 'ocisObsQualityDlg';
		dlg.className = 'ocis-constraint-dlg ocis-obsq-dlg';
		dlg.innerHTML = '' +
			'<div class="ocis-constraint-head ocis-obsq-head">' +
			'<div class="ocis-obsq-range">' +
			'<span class="ocis-obsq-caption">时间窗口</span>' +
			'<input type="date" id="ocisObsqStart" title="开始日期">' +
			'<span class="ocis-obsq-tilde">–</span>' +
			'<input type="date" id="ocisObsqEnd" title="结束日期">' +
			'<button type="button" id="ocisObsqApply" class="ocis-obsq-primary">分析</button>' +
			'</div>' +
			'<div class="ocis-obsq-search-wrap">' +
			'<svg class="ocis-obsq-search-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"></circle><path d="M20 20l-3.6-3.6"></path></svg>' +
			'<input type="search" id="ocisObsqSearch" placeholder="搜索模型节点或实测站" title="按模型节点名或实测站名过滤下表；⌘/Ctrl+F 聚焦" autocomplete="off">' +
			'<span id="ocisObsqSearchCount" class="ocis-obsq-searchcount"></span>' +
			'</div>' +
			'</div>' +
			'<div class="ocis-obsq-meta">' +
			'<div class="ocis-obsq-summary" id="ocisObsqSummary">' +
			'<span class="ocis-obsq-chip">节点 <b>—</b></span>' +
			'<span class="ocis-obsq-chip">有实测 <b>—</b></span>' +
			'<span class="ocis-obsq-chip">窗口 <b>—</b></span>' +
			'</div>' +
			'<div class="ocis-obsq-legend" id="ocisObsqLegend"></div>' +
			'</div>' +
			'<div class="ocis-obsq-body" id="ocisObsqBodyWrap">' +
			'<div class="ocis-constraint-scroll">' +
			'<table class="ocis-constraint-table ocis-obsq-table">' +
			'<thead><tr><th class="ocis-obsq-topo-h" title="是否在完整拓扑图中：✓ 在图节点集合里；— 不在（站名没有匹配到拓扑图节点）">拓扑</th><th>等级</th><th>模型节点</th><th>实测站</th><th>覆盖</th>' +
			'<th>天数</th><th>点数</th><th>流量</th><th>水位</th><th>负值</th><th>绝对水位</th><th>问题</th>' +
			'<th class="ocis-obsq-metric" title="纳什效率系数：选择重建结果后按日尺度（自然日平均）计算">NSE</th>' +
			'<th class="ocis-obsq-metric" title="决定系数：日尺度 Pearson 相关系数的平方">R²</th>' +
			'<th class="ocis-obsq-metric" title="Kling-Gupta 效率：日尺度 1−√((r−1)²+(α−1)²+(β−1)²)">KGE</th>' +
			'</tr></thead>' +
			'<tbody id="ocisObsqBody"></tbody></table></div>' +
			'<div class="ocis-obsq-chartwrap" id="ocisObsqChartWrap" hidden>' +
			'<div class="ocis-obsq-chartbar"><span id="ocisObsqChartTitle"></span>' +
			'<button type="button" id="ocisObsqEdit" title="编辑实测点：开启后上下拖动数据点改值，点「确认」写入观测库">编辑</button>' +
			'<button type="button" id="ocisObsqReset" hidden title="撤销所有未确认的修改">撤销</button>' +
			'<button type="button" id="ocisObsqConfirm" hidden title="把修改写回观测库">确认</button>' +
			'<button type="button" id="ocisObsqChartClose" title="关闭过程线">✕</button></div>' +
			'<div class="ocis-obsq-chart" id="ocisObsqChart"></div>' +
			'</div>' +
			'</div>' +
			'<div class="ocis-obsq-reconbar" id="ocisObsqReconBar">' +
			'<span class="ocis-obsq-reconlabel">重建结果</span>' +
			'<select id="ocisObsqReconSelect" title="result_opt 里的边界重建结果（新的在前）：结果预览与重建效果分析都用它"><option value="">（未加载）</option></select>' +
			'<button type="button" id="ocisObsqReconBtn" class="ocis-obsq-stylebtn" disabled title="把所选重建结果的流量过程叠加到当前节点的实测过程线上">重建效果分析</button>' +
			'<span id="ocisObsqReconHint"></span>' +
			'<span id="ocisObsqReconMeta" class="ocis-obsq-reconmeta" title="该重建结果实际使用的权重/网络/匹配度"></span>' +
			'</div>' +
			'<details class="ocis-obsq-params" id="ocisObsqParams" open>' +
			'<summary class="ocis-obsq-params-head"><span>边界重建参数</span><small>时间步 · 流量/实测软约束权重 · 迭代与分块</small><span class="ocis-obsq-params-chevron" aria-hidden="true">⌄</span></summary>' +
			'<div class="ocis-obsq-params-body">' +
			'<div class="ocis-obsq-params-grid">' +
			'<label class="ocis-obsq-field" title="重建求解时间步；越小越细但越慢"><span>时间步</span><select id="ocisObsqStepSec" title="原生 SLP 目前支持 ≥1h 的步长；小于 1h（30/15 分钟）会触发求解器崩溃，故不提供"><option value="3600">1 小时</option><option value="7200">2 小时</option><option value="10800">3 小时</option><option value="21600">6 小时</option></select></label>' +
			'<label class="ocis-obsq-field" title="流量与实测的软约束权重：0=优先贴合流量/取水口，1=优先贴合实测节制闸过流"><span>跟踪权重</span><span class="ocis-obsq-fieldrow"><input id="ocisObsqObsWeight" type="range" min="0" max="1" step="0.05" value="0.50"><output id="ocisObsqObsWeightVal">0.50</output></span></label>' +
			'<label class="ocis-obsq-field" title="每个渠段入/出流松弛变量的权重，越大越强制水量平衡；0 关闭"><span>松弛权重</span><input id="ocisObsqSlackWeight" type="number" min="0" step="100" value="5000"></label>' +
			'<label class="ocis-obsq-field" title="每块最多重解次数（1-4）"><span>迭代次数</span><input id="ocisObsqIterations" type="number" min="1" max="4" step="1" value="2"></label>' +
			'<label class="ocis-obsq-field" title="加权匹配度达到该值即停止迭代"><span>最小匹配度</span><input id="ocisObsqMinFit" type="number" min="0" max="1" step="0.01" value="0.85"></label>' +
			'<label class="ocis-obsq-field" title="每个求解块的小时数（上限 168h）"><span>分块</span><input id="ocisObsqBlockHours" type="number" min="1" max="168" step="1" value="168"></label>' +
			'</div>' +
			'<small class="ocis-obsq-fieldnote">跟踪权重用于迭代选优：fit =（1−w）×流量拟合 + w×实测拟合；w=0 只看流量，w=1 只看实测。原生 SLP 目前仅支持 ≥1 小时的步长（更小步长会崩溃）。</small>' +
			'</div></details>' +
			'<details style="padding:0"><summary>非线性边界重建参数（水动力 + PID）</summary>' +
			'<label><input id="ocisNonlinear_reachExchange" type="checkbox"' + (caseName() === 'htyj' ? ' checked' : '') + '> 每渠段一对侧向补水/分水（复用已有，缺少新增；独立保存模型）</label>' +
			'<label style="margin-left:10px">试算时长(h，0=全时段) <input id="ocisNonlinear_hours" type="number" min="0" step="1" value="0" style="width:65px"></label>' +
			'<div style="display:flex;flex-wrap:wrap;gap:8px;padding:6px 0">' +
			[['kp', 'Kp', 10], ['ki', 'Ki', 0.2], ['kd', 'Kd', 0], ['maxDq', '每控制步最大ΔQ', 0.02],
			 ['warmupHours', '预热(h，12–24)', 12], ['controlSec', '控制步长(s)', 3600], ['solverSec', '求解步长(s)', 4]].map(function (p) {
				return '<label>' + p[1] + ' <input id="ocisNonlinear_' + p[0] + '" type="number" min="0" step="any" value="' + p[2] + '" style="width:65px"></label>';
			}).join('') + '</div><small>以所选 SLP 结果为初值。勾选每段侧向边界后，用下游闸前水深修正本段净分水/补水，主闸指令保留 SLP；否则修正同闸流量上限。先预热，再对比基线、PID 重建和独立回放。SLP 的 dN 汇总不重复下发。</small></details>' +
			'<div class="ocis-constraint-foot ocis-obsq-foot">' +
			'' +
			'<div class="ocis-obsq-foot-group">' +
			'<label><input type="checkbox" id="ocisObsqPaint" checked> 图上着色</label>' +
			'<label><input type="checkbox" id="ocisObsqMissing"> 标出无实测节点</label>' +
			'<button type="button" id="ocisObsqStyleBtn" class="ocis-obsq-stylebtn" title="着色设置：颜色与大小">设置</button>' +
			'<button type="button" id="ocisObsqNetMgrBtn" class="ocis-obsq-stylebtn" title="最小供水网络管理：选择当前网络">网络管理</button>' +
			'<button type="button" id="ocisObsqPreviewBtn" class="ocis-obsq-stylebtn" title="预览边界重建的完整流量方案">结果预览</button>' +
			'</div>' +
			'<div class="ocis-obsq-foot-group is-actions">' +
			'<button type="button" id="ocisObsqMinSupplyBtn" class="ocis-obsq-stylebtn" title="按实测数据计算最小供水网络并高亮图层">最小供水网络</button>' +
			'<button type="button" id="ocisObsqBuildNetBtn" class="ocis-obsq-stylebtn" title="单独构建最小网络：可选实测数据之外的渠道，只取节制闸 + 松弛变量">构建最小网络…</button>' +
			'<button type="button" id="ocisObsqBoundaryBtn" class="ocis-obsq-stylebtn" title="按最小供水网络用 SLP 求解完整边界流量方案">边界重建</button>' +
			'<button type="button" id="ocisObsqNonlinearBtn" class="ocis-obsq-stylebtn" title="利用所选 SLP 结果，调用水动力模型与 PID 工具进行非线性边界重建">非线性重建</button>' +
			'<button type="button" id="ocisObsqSimBtn" class="ocis-obsq-stylebtn" disabled title="把所选重建边界（result_opt 的 action_reconstruct_*.csv）作为 3D 仿真闸门目标，在 3D 界面自动开算">仿真</button>' +
			'<button type="button" id="ocisObsqNonlinearCancel" class="ocis-obsq-stylebtn" disabled style="display:none">取消重建</button>' +
			'</div>' +
			'<span id="ocisObsqHint"></span>' +
			'</div>';
		document.body.appendChild(dlg);
		dlg.querySelector('#ocisObsqNonlinearBtn').addEventListener('click', runNonlinearRebuild);
		dlg.querySelector('#ocisObsqNonlinearCancel').addEventListener('click', function () {
			if (nonlinearJob) fetch('/api/opt-milp/nonlinear-boundary/' + encodeURIComponent(nonlinearJob) + '/cancel', { method: 'POST' })
				.then(function (r) { if (!r.ok) throw new Error('取消失败'); setStatus('正在取消并释放水动力会话…', false); })
				.catch(function (e) { setStatus(e.message, true); });
		});

		dlg.querySelector('#ocisObsqApply').addEventListener('click', function () { load(true); });
		var searchEl = dlg.querySelector('#ocisObsqSearch');
		if (searchEl) searchEl.addEventListener('input', applyObsqSearch);
		['ocisObsqStepSec', 'ocisObsqObsWeight', 'ocisObsqSlackWeight', 'ocisObsqIterations', 'ocisObsqMinFit', 'ocisObsqBlockHours'].forEach(function (id) {
			var el = dlg.querySelector('#' + id);
			if (el) el.addEventListener('change', readRebuildParams);
		});
		var obsWEl = dlg.querySelector('#ocisObsqObsWeight');
		if (obsWEl) {
			obsWEl.addEventListener('input', function () {
				var out = document.getElementById('ocisObsqObsWeightVal');
				if (out) out.textContent = Number(obsWEl.value || 0).toFixed(2);
				readRebuildParams();
			});
		}
		// ⌘/Ctrl+F 聚焦搜索
		dlg.addEventListener('keydown', function (ev) {
			if ((ev.metaKey || ev.ctrlKey) && String(ev.key || '').toLowerCase() === 'f') {
				var s = document.getElementById('ocisObsqSearch');
				if (s) { ev.preventDefault(); s.focus(); s.select(); }
			}
		});
		var paramsEl = dlg.querySelector('#ocisObsqParams');
		if (paramsEl) {
			try {
				var savedOpen = localStorage.getItem('ocisObsqParamsOpen');
				if (savedOpen === '0') paramsEl.open = false;
			} catch (ePO) { /* ignore */ }
			paramsEl.addEventListener('toggle', function () {
				try { localStorage.setItem('ocisObsqParamsOpen', paramsEl.open ? '1' : '0'); } catch (ePS) { /* ignore */ }
				setTimeout(function () { if (state.chart) state.chart.resize(); }, 220);
			});
		}
		loadRebuildParams();
		dlg.querySelector('#ocisObsqPaint').addEventListener('change', function (ev) {
			state.paint = !!ev.target.checked;
		});
		dlg.querySelector('#ocisObsqNetMgrBtn').addEventListener('click', function (ev) {
			ev.stopPropagation();
			if (window.OcisMinSupplyManager) window.OcisMinSupplyManager.open();
		});
		dlg.querySelector('#ocisObsqPreviewBtn').addEventListener('click', function (ev) {
			ev.stopPropagation();
			previewRebuild();
		});
		dlg.querySelector('#ocisObsqBoundaryBtn').addEventListener('click', function (ev) {
			ev.stopPropagation();
			runBoundaryRebuild();
		});
		dlg.querySelector('#ocisObsqMinSupplyBtn').addEventListener('click', function (ev) {
			ev.stopPropagation();
			computeMinSupply();
		});
		dlg.querySelector('#ocisObsqSimBtn').addEventListener('click', function (ev) {
			ev.stopPropagation();
			openReconSimulation();
		});
		dlg.querySelector('#ocisObsqStyleBtn').addEventListener('click', function (ev) {
			ev.stopPropagation();
			openStylePop();
		});
		dlg.querySelector('#ocisObsqMissing').addEventListener('change', function (ev) {
			state.showMissing = !!ev.target.checked;
		});
		dlg.querySelector('#ocisObsqBody').addEventListener('click', function (ev) {
			var tr = ev.target && ev.target.closest ? ev.target.closest('tr[data-node]') : null;
			if (!tr) return;
			var name = tr.getAttribute('data-node');
			setStatus('已选：' + name, false);
			state.selectedNode = name;
			flashNode(name);
			showSeries(name);
		});
		dlg.querySelector('#ocisObsqChartClose').addEventListener('click', function () {
			hideSeries();
		});
		dlg.querySelector('#ocisObsqEdit').addEventListener('click', function (ev) {
			ev.stopPropagation();
			if (!state.lastObs) { setStatus('先点一行节点打开过程线', true); return; }
			if (!obsqEditable()) { setStatus('当前过程线已聚合/降采样，请缩小时间窗后再编辑', true); return; }
			obsqEdit.on = !obsqEdit.on;
			if (!obsqEdit.on) obsqReset();
			obsqApplyEdit();
			setStatus(obsqEdit.on ? '编辑模式：上下拖动数据点改值，点「确认」写入观测库' : '已退出编辑模式', false);
		});
		dlg.querySelector('#ocisObsqConfirm').addEventListener('click', function (ev) {
			ev.stopPropagation();
			obsqConfirm();
		});
		dlg.querySelector('#ocisObsqReset').addEventListener('click', function (ev) {
			ev.stopPropagation();
			obsqReset();
		});
		dlg.querySelector('#ocisObsqReconSelect').addEventListener('change', onReconSelectChange);
		dlg.querySelector('#ocisObsqReconBtn').addEventListener('click', function (ev) {
			ev.stopPropagation();
			analyzeRecon();
		});

		if (typeof jQuery === 'undefined') return;
		jQuery(dlg).dialog({
			title: '实测质量检查',
			width: Math.min(1180, Math.max(420, window.innerWidth - 32)),
			modal: false,
			autoOpen: false,
			position: { my: 'right top', at: 'right-16 top+64', of: window, collision: 'fit' },
			resize: function () { resizeChart(); },
			open: function () {
				setTimeout(applyObsqDialogInk, 0);
				setTimeout(fitObsqWindow, 0);
				setTimeout(resizeChart, 80);
			}
		});
		// 自适应窗口：限制最大高度、内容内部滚动；并给宽屏双栏留出更多宽度
		var dialogWin = jQuery(dlg).dialog('widget');
		if (dialogWin && dialogWin[0]) dialogWin[0].classList.add('ocis-obsq-window');
		setTimeout(applyObsqDialogInk, 0);
		setTimeout(resizeChart, 60);
	}

	/** 「设置」小窗：环大小 + 四级颜色，改完立即生效并记住。 */
	/** 打开 3D 仿真：把当前选中的重建边界作为调度方案（闸门流量过程）传给 3D 界面并自动开算。 */
	function openReconSimulation() {
		var sel = document.getElementById('ocisObsqReconSelect');
		var rel = (sel && sel.value) || state.recon.rel || state.lastRebuildFile || '';
		if (!rel) {
			setStatus('先在 result_opt 里选择一份重建结果（或先跑一次边界重建）', true);
			return;
		}
		var caseN = caseName();
		if (!caseN) {
			setStatus('请先打开工程', true);
			return;
		}
		var qs = '&simcase=' + encodeURIComponent(caseN) +
			'&simplan=' + encodeURIComponent(rel) +
			'&autoplay=1';
		showSimViewChooser(qs, rel, caseN);
	}

	/** 仿真入口：先选「3D 界面」或「图表看板（独立页面）」。 */
	function showSimViewChooser(qs, rel, caseN) {
		var old = document.getElementById('ocisObsqSimChooser');
		if (old) { old.remove(); return; }
		var pop = document.createElement('div');
		pop.id = 'ocisObsqSimChooser';
		pop.style.cssText = 'position:fixed;z-index:13060;left:50%;top:50%;transform:translate(-50%,-50%);width:min(420px,92vw);' +
			'padding:14px 16px;border-radius:14px;background:rgba(255,255,255,.985);border:1px solid rgba(16,18,28,.14);' +
			'color:#1c1d27;box-shadow:0 24px 60px -24px rgba(0,0,0,.65);font:12.5px/1.5 "Source Sans 3","Microsoft YaHei",sans-serif;';
		if (document.body.classList.contains('dark')) {
			pop.style.background = 'rgba(26,27,37,.985)';
			pop.style.color = '#e8e8ef';
			pop.style.borderColor = 'rgba(255,255,255,.16)';
		}
		pop.innerHTML = '<div style="font-weight:650;font-size:13.5px;margin-bottom:4px">选择仿真视图</div>' +
			'<div style="color:#8b8b98;margin-bottom:12px;line-height:1.6">重建边界：' +
			String(rel || '').replace(/^.*[\\/]/, '') + '<br>案例：' + caseN + ' · 套用后自动开算</div>' +
			'<div style="display:flex;gap:10px">' +
			'<button type="button" data-simview="3d" style="flex:1;padding:14px 10px;border-radius:12px;cursor:pointer;' +
			'border:1px solid rgba(91,77,184,.5);background:rgba(91,77,184,.12);color:inherit;font:600 13px/1.3 inherit">' +
			'🧊 3D 界面<br><span style="font-weight:400;font-size:11px;color:#8b8b98">三维渠网 + 闸门/渠段监测</span></button>' +
			'<button type="button" data-simview="chart" style="flex:1;padding:14px 10px;border-radius:12px;cursor:pointer;' +
			'border:1px solid rgba(34,197,94,.45);background:rgba(34,197,94,.1);color:inherit;font:600 13px/1.3 inherit">' +
			'📈 图表看板<br><span style="font-weight:400;font-size:11px;color:#8b8b98">独立页面 · 实时更新</span></button>' +
			'</div>' +
			'<div style="display:flex;justify-content:flex-end;margin-top:10px">' +
			'<button type="button" data-simview="cancel" style="border:0;background:transparent;color:#8b8b98;cursor:pointer;font:12px inherit">取消</button></div>';
		document.body.appendChild(pop);
		function openUrl(u, label) {
			var w = window.open(u, '_blank');
			pop.remove();
			if (!w) { setStatus('浏览器拦截了新窗口：请允许弹窗后重试', true); return; }
			try { w.focus(); } catch (e) { /* ignore */ }
			setStatus('已打开' + label + '：载入 ' + String(rel || '').replace(/^.*[\\/]/, '') + '，套用重建边界后自动开算', false);
		}
		pop.addEventListener('click', function (ev) {
			var b = ev.target && ev.target.closest ? ev.target.closest('button[data-simview]') : null;
			if (!b) return;
			var v = b.getAttribute('data-simview');
			if (v === 'cancel') { pop.remove(); return; }
			if (v === '3d') openUrl('/gouqu1.html?username=guest' + qs, ' 3D 仿真');
			else openUrl('/simchart.html?username=guest' + qs + '&chart=1', ' 图表看板');
		});
	}

	function openStylePop() {
		var old = document.getElementById('ocisObsqStylePop');
		if (old) { old.remove(); return; }
		var btn = document.getElementById('ocisObsqStyleBtn');
		var pop = document.createElement('div');
		pop.id = 'ocisObsqStylePop';
		pop.style.cssText = 'position:fixed;z-index:13050;min-width:230px;padding:10px 12px;border-radius:10px;' +
			'background:rgba(255,255,255,.98);border:1px solid rgba(16,18,28,.14);color:#1c1d27;' +
			'box-shadow:0 14px 32px -18px rgba(0,0,0,.6);font:12px/1.5 "Source Sans 3","Microsoft YaHei",sans-serif;';
		if (document.body.classList.contains('dark')) {
			pop.style.background = 'rgba(28,29,38,.98)';
			pop.style.color = '#e8e8ef';
			pop.style.borderColor = 'rgba(255,255,255,.14)';
		}
		var rows = '';
		rows += '<div style="display:flex;align-items:center;gap:8px;margin-bottom:8px">' +
			'<span style="flex:1">环大小</span>' +
			'<input type="range" id="ocisObsqScale" min="0.4" max="4" step="0.1" value="' + style.scale + '" style="width:100px">' +
			'<b id="ocisObsqScaleVal" style="width:34px;text-align:right">' + Number(style.scale).toFixed(1) + '×</b>' +
			'</div>';
		['A', 'B', 'C', 'D'].forEach(function (k) {
			rows += '<div style="display:flex;align-items:center;gap:8px;margin:4px 0">' +
				'<span style="flex:1">' + k + ' ' + GRADE_LABEL[k] + '</span>' +
				'<input type="color" data-grade="' + k + '" value="' + style.colors[k] + '" ' +
				'style="width:34px;height:22px;padding:0;border:none;background:transparent;cursor:pointer">' +
				'</div>';
		});
		rows += '<div style="display:flex;justify-content:flex-end;gap:8px;margin-top:10px">' +
			'<button type="button" id="ocisObsqStyleReset" style="border:1px dashed rgba(91,77,184,.5);background:transparent;' +
			'color:inherit;border-radius:999px;padding:2px 10px;cursor:pointer;font:inherit">恢复默认</button>' +
			'<button type="button" id="ocisObsqStyleClose" style="border:none;background:#5b4db8;color:#fff;border-radius:999px;' +
			'padding:3px 12px;cursor:pointer;font:inherit">完成</button></div>';
		pop.innerHTML = rows;
		document.body.appendChild(pop);
		if (btn) {
			var r = btn.getBoundingClientRect();
			var pw = pop.offsetWidth || 240;
			var ph = pop.offsetHeight || 200;
			var left = Math.max(8, Math.min(window.innerWidth - pw - 8, r.left - 120));
			var top = r.bottom + 6;
			if (top + ph > window.innerHeight - 8) top = Math.max(8, r.top - ph - 6);
			pop.style.left = left + 'px';
			pop.style.top = top + 'px';
		}
		pop.querySelector('#ocisObsqScale').addEventListener('input', function (ev) {
			style.scale = Math.max(0.4, Math.min(4, Number(ev.target.value) || 1));
			pop.querySelector('#ocisObsqScaleVal').textContent = style.scale.toFixed(1) + '×';
			saveStyle();
		});
		pop.querySelectorAll('input[type=color]').forEach(function (inp) {
			inp.addEventListener('input', function (ev) {
				var k = ev.target.getAttribute('data-grade');
				if (!k) return;
				style.colors[k] = String(ev.target.value).toLowerCase();
				saveStyle();
				renderLegend(lastGrades);
			});
		});
		pop.querySelector('#ocisObsqStyleReset').addEventListener('click', function () {
			style = { scale: 1, colors: Object.assign({}, GRADE_COLOR) };
			saveStyle();
			pop.querySelector('#ocisObsqScale').value = '1';
			pop.querySelector('#ocisObsqScaleVal').textContent = '1.0×';
			pop.querySelectorAll('input[type=color]').forEach(function (inp) {
				var k = inp.getAttribute('data-grade');
				if (k && style.colors[k]) inp.value = style.colors[k];
			});
			renderLegend(lastGrades);
		});
		pop.querySelector('#ocisObsqStyleClose').addEventListener('click', function () { pop.remove(); });
		setTimeout(function () {
			document.addEventListener('pointerdown', function onDoc(ev) {
				if (!document.getElementById('ocisObsqStylePop')) {
					document.removeEventListener('pointerdown', onDoc);
					return;
				}
				if (ev.target.closest && ev.target.closest('#ocisObsqStylePop, #ocisObsqStyleBtn')) return;
				var el = document.getElementById('ocisObsqStylePop');
				if (el) el.remove();
				document.removeEventListener('pointerdown', onDoc);
			});
		}, 0);
	}
	function flashNode(name) {
		var g = gObj();
		var graph = graphOf(g);
		if (!graph || !graph.positions) return;
		var id = rebuildNameMap(graph)[name];
		if (id == null) return;
		var p = graph.positions;
		var sx = Number(p[id * 2]);
		var sy = Number(p[id * 2 + 1]);
		if (!isFinite(sx) || !isFinite(sy)) return;
		state.flash = { id: id, t0: Date.now() };
	}

	/** 点击表格行后的定位脉冲；在主绘制循环里画，避免两套 rAF 互相清屏。 */
	function drawFlash(g, graph) {
		var item = state.flash;
		if (!item || !ctx) return;
		var age = Date.now() - item.t0;
		if (age > 1600) { state.flash = null; return; }
		var p = worldToCss(g, graph.positions[item.id * 2], graph.positions[item.id * 2 + 1]);
		var r = nodeRadius(g) + 6 + age / 60;
		ctx.beginPath();
		ctx.arc(p[0], p[1], r, 0, Math.PI * 2);
		ctx.strokeStyle = 'rgba(91, 77, 184, ' + String(1 - age / 1600) + ')';
		ctx.lineWidth = 3;
		ctx.stroke();
	}

	var REBUILD_PARAMS_KEY = 'ocisRebuildParams';

	function readRebuildParams() {
		function num(id, def) { var el = document.getElementById(id); var v = el ? Number(el.value) : NaN; return isFinite(v) ? v : def; }
		var stepEl = document.getElementById('ocisObsqStepSec');
		var stepSec = stepEl ? Number(stepEl.value) : 3600;
		if (!isFinite(stepSec) || stepSec < 60) stepSec = 3600;
		var p = {
			stepSec: stepSec,
			obsWeight: Math.max(0, Math.min(1, num('ocisObsqObsWeight', 0.5))),
			slackWeight: num('ocisObsqSlackWeight', 5000),
			iterations: Math.max(1, Math.min(4, num('ocisObsqIterations', 2))),
			minFit: Math.max(0, Math.min(1, num('ocisObsqMinFit', 0.85))),
			blockHours: Math.max(1, Math.min(168, num('ocisObsqBlockHours', 168)))
		};
		var out = document.getElementById('ocisObsqObsWeightVal');
		if (out) out.textContent = p.obsWeight.toFixed(2);
		try { localStorage.setItem(REBUILD_PARAMS_KEY, JSON.stringify(p)); } catch (e) { /* ignore */ }
		return p;
	}

	function loadRebuildParams() {
		var p = null;
		try { p = JSON.parse(localStorage.getItem(REBUILD_PARAMS_KEY) || 'null'); } catch (e) { p = null; }
		if (!p) return;
		[['ocisObsqStepSec', 'stepSec'], ['ocisObsqObsWeight', 'obsWeight'], ['ocisObsqSlackWeight', 'slackWeight'], ['ocisObsqIterations', 'iterations'], ['ocisObsqMinFit', 'minFit'], ['ocisObsqBlockHours', 'blockHours']].forEach(function (pair) {
			var el = document.getElementById(pair[0]);
			if (el && p[pair[1]] != null) el.value = p[pair[1]];
		});
		var out = document.getElementById('ocisObsqObsWeightVal');
		if (out && p.obsWeight != null) out.textContent = Number(p.obsWeight).toFixed(2);
	}

	function applyObsqSearch() {
		var body = document.getElementById('ocisObsqBody');
		if (!body) return;
		var input = document.getElementById('ocisObsqSearch');
		var q = input ? String(input.value || '').trim().toLowerCase() : '';
		var rows = body.querySelectorAll('tr');
		var shown = 0;
		Array.prototype.forEach.call(rows, function (tr) {
			var hit = !q || String(tr.textContent || '').toLowerCase().indexOf(q) >= 0;
			tr.style.display = hit ? '' : 'none';
			if (hit) shown += 1;
		});
		var hint = document.getElementById('ocisObsqSearchCount');
		if (hint) hint.textContent = q ? (shown + ' / ' + rows.length) : '';
	}

	function setStatus(text, bad) {
		var el = document.getElementById('ocisObsqHint');
		if (!el) return;
		el.textContent = text || '';
		el.classList.toggle('is-bad', !!bad);
	}

	function renderLegend(grades) {
		var box = document.getElementById('ocisObsqLegend');
		if (!box) return;
		box.innerHTML = '';
		['A', 'B', 'C', 'D'].forEach(function (k) {
			var chip = document.createElement('span');
			chip.className = 'ocis-obsq-grade';
			chip.style.background = gradeColorAlpha(k, 0.18);
			chip.style.color = gradeColor(k);
			chip.style.borderLeft = '3px solid ' + gradeColor(k);
			chip.textContent = k + ' ' + GRADE_LABEL[k] + ' · ' + ((grades && grades[k]) || 0);
			box.appendChild(chip);
		});
	}

	/* ---------- 过程线 ---------- */

	function fmtMs(ms) {
		var d = new Date(Number(ms));
		function p2(v) { return (v < 10 ? '0' : '') + v; }
		return (d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes());
	}

	function chartInk() {
		// 对话框可能是暗色而页面 body 不是 dark（topo 的 jQuery UI 主题是暗色），
		// 所以直接探测弹窗背景亮度来定图表文字颜色，避免"黑底黑字"。
		var node = document.getElementById('ocisObsQualityDlg');
		while (node && node.nodeType === 1) {
			var bg = '';
			try { bg = getComputedStyle(node).backgroundColor || ''; } catch (e) { bg = ''; }
			var m = /rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)(?:[,\s]+\.?\d*)?\s*\)/.exec(bg);
			if (m) {
				var alpha = 1;
				var am = /rgba\([^)]*,\s*([\d.]+)\s*\)/.exec(bg);
				if (am) alpha = Number(am[1]);
				if (alpha > 0.2) {
					var lum = (0.2126 * Number(m[1]) + 0.7152 * Number(m[2]) + 0.0722 * Number(m[3])) / 255;
					if (lum < 0.5) return { ink: '#ffffff', inactive: 'rgba(255,255,255,.42)', darkWin: true };
					return { ink: '#1f2937', inactive: 'rgba(31,41,55,.42)', darkWin: false };
				}
			}
			node = node.parentElement;
		}
		var dark = isDark();
		return dark
			? { ink: '#ffffff', inactive: 'rgba(255,255,255,.42)', darkWin: true }
			: { ink: '#1f2937', inactive: 'rgba(31,41,55,.42)', darkWin: false };
	}
	function applyObsqDialogInk() {
		var dlg = document.getElementById('ocisObsQualityDlg');
		if (!dlg) return;
		var ink = chartInk();
		dlg.classList.toggle('ocis-obsq-darkwin', !!ink.darkWin);
	}

	function chartOption(series, levelAbsolute) {
		var ink = chartInk();
		var dark = ink.darkWin;
		// 坐标轴/图例文字：按弹窗背景取高对比色（暗窗白字，亮窗深字）
		var axis = ink.ink;
		var axisFlow = FLOW_COLOR;
		var axisLevel = LEVEL_COLOR;
		var split = dark ? 'rgba(255,255,255,.12)' : 'rgba(16,18,28,.1)';
		var lines = [];
		var names = [];
		series.forEach(function (s) {
			var label = s.label + (s.unit ? ' (' + s.unit + ')' : '');
			var color = s.color || (s.metric === 'flow' ? FLOW_COLOR : LEVEL_COLOR);
			names.push(label);
			lines.push({
				name: label,
				type: 'line',
				showSymbol: false,
				sampling: 'lttb',
				lineStyle: { width: s.width || 1.2, color: color, type: s.dashed ? 'dashed' : 'solid' },
				itemStyle: { color: color },
				connectNulls: false,
				// 重建流量叠在实测流量上，共用左轴（m³/s）
				yAxisIndex: s.metric === 'flow' ? 0 : 1,
				data: s.points.map(function (p) { return [p[0], p[1]]; })
			});
		});
		return {
			animation: false,
			backgroundColor: 'transparent',
			grid: { left: 52, right: 56, top: 28, bottom: 26 },
			legend: {
				show: true,
				top: 0,
				right: 6,
				itemWidth: 14,
				itemHeight: 8,
				itemGap: 12,
				data: names,
				textStyle: { color: axis, fontSize: 11 },
				inactiveColor: ink.inactive
			},
			tooltip: {
				trigger: 'axis',
				axisPointer: { type: 'cross' },
				backgroundColor: dark ? 'rgba(28,29,38,.94)' : 'rgba(255,255,255,.96)',
				borderColor: split,
				textStyle: { color: axis, fontSize: 12 },
				formatter: function (ps) {
					if (!ps || !ps.length) return '';
					var out = fmtMs(ps[0].value[0]);
					ps.forEach(function (p) {
						var v = p.value[1];
						out += '<br>' + p.seriesName + '：' + (Math.round(v * 1000) / 1000);
					});
					return out;
				}
			},
			xAxis: {
				type: 'time',
				axisLine: { lineStyle: { color: split } },
				axisLabel: { color: axis, fontSize: 11 },
				splitLine: { show: false }
			},
			yAxis: [
				{
					type: 'value', name: 'm³/s', scale: true,
					nameTextStyle: { color: axisFlow, fontSize: 10 },
					axisLabel: { color: axisFlow, fontSize: 11 },
					axisLine: { lineStyle: { color: axisFlow } },
					splitLine: { lineStyle: { color: split } }
				},
				{
					type: 'value', name: levelAbsolute ? 'm(绝对)' : 'm', scale: true,
					nameTextStyle: { color: axisLevel, fontSize: 10 },
					axisLabel: { color: axisLevel, fontSize: 11 },
					axisLine: { lineStyle: { color: axisLevel } },
					splitLine: { show: false }
				}
			],
			series: lines
		};
	}

	function showSeries(nodeName) {
		var item = null;
		state.items.forEach(function (it) { if (it.node === nodeName) item = it; });
		if (!item || !item.stationId) return;
		var wrap = document.getElementById('ocisObsqChartWrap');
		var box = document.getElementById('ocisObsqChart');
		var title = document.getElementById('ocisObsqChartTitle');
		var dlg = document.getElementById('ocisObsQualityDlg');
		if (!wrap || !box) return;
		wrap.hidden = false;
		if (dlg) dlg.classList.add('ocis-obsq-dlg--chart');
		var chartWin = dlg && dlg.closest ? dlg.closest('.ui-dialog') : null;
		if (chartWin) chartWin.classList.add('ocis-obsq-window--chart');
		if (title) title.textContent = item.node + ' ← ' + item.station + '（' +
			(item.coveragePct == null ? '—' : item.coveragePct + '%') + '，读取中…）';
		if (typeof echarts === 'undefined') {
			if (title) title.textContent = 'ECharts 未加载';
			return;
		}
		if (!state.chart) state.chart = echarts.init(box, null, { renderer: 'canvas' });
		state.chart.resize();
		state.chart.showLoading({ text: '读取中…', textColor: isDark() ? '#cbd5e1' : '#334155', maskColor: 'transparent' });

		var w = state.window || {};
		var qs = '?case=' + encodeURIComponent(caseName()) +
			'&station_id=' + encodeURIComponent(item.stationId);
		if (w.start) qs += '&start=' + encodeURIComponent(w.start);
		if (w.end) qs += '&end=' + encodeURIComponent(w.end);
		state.seriesFor = nodeName;

		fetch('/api/obs-quality/series' + qs)
			.then(function (res) { return res.json(); })
			.then(function (data) {
				if (state.seriesFor !== nodeName) return; // 已切到别的行
				if (!data || data.ok === false || !(data.series || []).length) {
					throw new Error((data && (data.error || data.hint)) || '该站没有可画的过程线');
				}
				state.chart.hideLoading();
				state.lastObs = {
					node: nodeName,
					item: item,
					data: data,
					baseTitle: item.node + ' ← ' + item.station +
						'（' + data.window.start.slice(0, 10) + ' ~ ' + data.window.end.slice(0, 10) + ' · ' +
						data.rows + ' 点' + (data.bucket > 1 ? '，每 ' + data.bucket + ' 点平均' : '') + ' · ' +
						data.series.map(function (s) {
							return s.label + (s.unit ? ' ' + s.unit : '');
						}).join(' / ') + '）'
				};
				obsqEdit.on = false;
				obsqEdit.pending = Object.create(null);
				obsqEdit.drag = null;
				obsqApplyEdit();
				paintObsChart();
				if (state.recon.active) reportReconHint();
			})
			.catch(function (err) {
				if (state.seriesFor !== nodeName) return;
				state.chart.hideLoading();
				state.lastObs = null;
				if (title) title.textContent = item.node + ' ← ' + item.station + '（' + (err.message || '读取失败') + '）';
			});
	}

	/** 实测过程线 +（可选）重建结果叠加：叠的是所选结果的同一节点流量列。 */
	function paintObsChart() {
		var o = state.lastObs;
		if (!o || !state.chart) return;
		var series = (o.data.series || []).slice();
		var recon = state.recon;
		var overlay = null;
		recon.column = '';
		if (recon.active && recon.plan && recon.planRel === recon.rel) {
			var col = reconColumnOf(recon.plan, o.node, o.item && o.item.station);
			if (col) {
				var pts = reconPoints(recon.plan, col);
				if (pts.length) {
					recon.column = col;
					overlay = {
						label: '重建流量',
						unit: 'm³/s',
						metric: 'flow',
						color: RECON_COLOR,
						dashed: true,
						width: 1.8,
						points: pts
					};
				}
			}
		}
		if (overlay) series.push(overlay);
		state.chart.setOption(chartOption(series, !!o.data.levelAbsolute), true);
		if (obsqEdit.on) obsqApplyEdit();
		requestAnimationFrame(function () { resizeChart(); });
		var title = document.getElementById('ocisObsqChartTitle');
		if (title) {
			title.textContent = o.baseTitle +
				(overlay ? (' · 叠加重建 ' + String(recon.rel).split('/').pop()) : '');
		}
	}

	// ===== 过程线逐点编辑（移植自优化调度「实测数据预览 · 编辑」）=====
	var obsqEdit = { on: false, busy: false, pending: Object.create(null), drag: null, meta: Object.create(null) };

	function obsqPair(raw) {
		if (Array.isArray(raw)) return { ms: raw[0], value: raw[1] };
		if (raw && Array.isArray(raw.value)) return { ms: raw.value[0], value: raw.value[1] };
		return { ms: NaN, value: NaN };
	}
	function obsqTs(ms) {
		var d = new Date(Number(ms));
		function p2(n) { return (n < 10 ? '0' : '') + n; }
		return d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' +
			p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds());
	}
	function obsqSeriesName(s) { return s.label + (s.unit ? ' (' + s.unit + ')' : ''); }
	function obsqEditable() {
		var o = state.lastObs;
		if (!o || !o.data || !o.item) return false;
		// 聚合/降采样后的点不能逐点写回
		if (Number(o.data.bucket) > 1) return false;
		return true;
	}
	function obsqBuildMeta() {
		var o = state.lastObs;
		var out = Object.create(null);
		if (!o || !o.data) return out;
		(o.data.series || []).forEach(function (s) {
			if (s.metric === 'flow') out[obsqSeriesName(s)] = { metric: 'flow', column: 'flow', station_id: o.item.stationId };
			else if (s.metric === 'level_up' && !o.data.levelAbsolute) {
				out[obsqSeriesName(s)] = { metric: 'level_up', column: 'level_up', station_id: o.item.stationId };
			}
		});
		return out;
	}
	function obsqSync() {
		var editBtn = document.getElementById('ocisObsqEdit');
		var okBtn = document.getElementById('ocisObsqConfirm');
		var resetBtn = document.getElementById('ocisObsqReset');
		var n = Object.keys(obsqEdit.pending).length;
		if (editBtn) {
			editBtn.setAttribute('aria-pressed', obsqEdit.on ? 'true' : 'false');
			editBtn.classList.toggle('is-on', obsqEdit.on);
			editBtn.disabled = !state.lastObs || !obsqEditable();
		}
		if (okBtn) { okBtn.hidden = !obsqEdit.on; okBtn.disabled = obsqEdit.busy || !n; }
		if (resetBtn) { resetBtn.hidden = !obsqEdit.on; resetBtn.disabled = obsqEdit.busy || !n; }
	}
	function obsqApplyEdit() {
		if (!state.chart) return;
		var editable = obsqEdit.on && obsqEditable();
		obsqEdit.meta = editable ? obsqBuildMeta() : Object.create(null);
		var opt = state.chart.getOption() || {};
		var list = (opt.series || []).map(function (s) {
			var can = editable && !!obsqEdit.meta[s.name];
			return { showSymbol: !!can, symbolSize: can ? 10 : 4, sampling: can ? 'none' : 'lttb', cursor: can ? 'grab' : 'default' };
		});
		state.chart.setOption({ tooltip: { show: !editable }, series: list });
		if (editable) obsqBindEdit(state.chart);
		obsqSync();
	}
	function obsqFind(chart, name, ms) {
		var series = (chart.getOption() || {}).series || [];
		for (var si = 0; si < series.length; ++si) {
			if (series[si].name !== name || !Array.isArray(series[si].data)) continue;
			for (var di = 0; di < series[si].data.length; ++di) {
				var pair = obsqPair(series[si].data[di]);
				if (pair.ms === ms) return { seriesIndex: si, dataIndex: di };
			}
		}
		return null;
	}
	function obsqPaintPoint(chart, si, di, ms, value) {
		var series = (chart.getOption() || {}).series || [];
		if (!series[si] || !Array.isArray(series[si].data)) return;
		series[si].data[di] = [ms, value];
		chart.setOption({ series: series.map(function (s) { return { data: s.data }; }) });
	}
	function obsqPick(series, si, di, pair) {
		var staged = obsqEdit.pending[series[si].name + '\n' + pair.ms];
		return {
			chart: null, seriesIndex: si, dataIndex: di,
			name: series[si].name, ms: pair.ms,
			origin: staged ? staged.origin : pair.value
		};
	}
	function obsqHit(chart, x, y) {
		var series = (chart.getOption() || {}).series || [];
		var best = null;
		var bestD = 22 * 22;
		var si, di, pair, pix, dx, dy, dist;
		// 1) 精确命中：鼠标附近 22px 内的数据点
		for (si = 0; si < series.length; ++si) {
			var meta = obsqEdit.meta[series[si].name];
			if (!meta || !Array.isArray(series[si].data)) continue;
			for (di = 0; di < series[si].data.length; ++di) {
				pair = obsqPair(series[si].data[di]);
				if (!isFinite(pair.ms) || !isFinite(pair.value)) continue;
				pix = chart.convertToPixel({ seriesIndex: si }, [pair.ms, pair.value]);
				if (!pix) continue;
				dx = pix[0] - x;
				dy = pix[1] - y;
				dist = dx * dx + dy * dy;
				if (dist < bestD) {
					bestD = dist;
					best = obsqPick(series, si, di, pair);
					best.chart = chart;
				}
			}
		}
		if (best) return best;
		// 2) 兜底：拖动曲线附近（不要求正好压中点）。按"时间最近 + 离哪条线近"找点，
		//    时间序列编辑里用户更常用"按住曲线上下拖"，这里放宽横向 24px 也能起拖。
		var bestScore = 1e9;
		for (si = 0; si < series.length; ++si) {
			if (!obsqEdit.meta[series[si].name] || !Array.isArray(series[si].data)) continue;
			for (di = 0; di < series[si].data.length; ++di) {
				pair = obsqPair(series[si].data[di]);
				if (!isFinite(pair.ms) || !isFinite(pair.value)) continue;
				pix = chart.convertToPixel({ seriesIndex: si }, [pair.ms, pair.value]);
				if (!pix) continue;
				dx = Math.abs(pix[0] - x);
				if (dx > 24) continue;
				dy = Math.abs(pix[1] - y);
				var score = dx * 2 + dy;
				if (score < bestScore) {
					bestScore = score;
					best = obsqPick(series, si, di, pair);
					best.chart = chart;
				}
			}
		}
		return best;
	}
	function obsqStage(d) {
		if (!d || !isFinite(d.value)) return;
		var key = d.name + '\n' + d.ms;
		if (d.value === d.origin) delete obsqEdit.pending[key];
		else obsqEdit.pending[key] = { chart: d.chart, name: d.name, ms: d.ms, origin: d.origin, value: d.value };
		obsqSync();
	}
	function obsqBindEdit(chart) {
		if (!chart || chart.__ocisObsqEditBound) return;
		chart.__ocisObsqEditBound = true;
		var zr = chart.getZr();
		zr.on('mousedown', function (ev) {
			if (!obsqEdit.on || obsqEdit.busy) return;
			var hit = obsqHit(chart, ev.offsetX, ev.offsetY);
			if (!hit) return;
			if (ev.event && ev.event.preventDefault) ev.event.preventDefault();
			obsqEdit.drag = hit;
		});
		function obsqDragTo(chart, d, offsetX, offsetY) {
			var meta = obsqEdit.meta[d.name];
			if (!meta) return;
			var yIdx = meta.metric === 'flow' ? 0 : 1;
			var pt = chart.convertFromPixel({ yAxisIndex: yIdx }, offsetY);
			var val = Array.isArray(pt) ? pt[1] : pt;
			if (!isFinite(val)) return;
			val = Math.max(0, Math.round(val * 10000) / 10000);
			obsqPaintPoint(chart, d.seriesIndex, d.dataIndex, d.ms, val);
			d.value = val;
			obsqStage(d);
			var nPend = Object.keys(obsqEdit.pending).length;
			if (state.lastDragMsgAt && Date.now() - state.lastDragMsgAt < 120) return;
			state.lastDragMsgAt = Date.now();
			// 显示当前拖到的时刻/数值，方便确认拖的是哪个点
			var label = d.name.replace(/\s*\([^)]*\)$/, '');
			setStatus(label + ' @ ' + obsqTs(d.ms).slice(5, 16) + ' → ' + val + '（暂存 ' + nPend + ' 点，点「确认」写入）', false);
		}
		chart.__ocisObsqDragTo = obsqDragTo;
		zr.on('mousemove', function (ev) {
			var d = obsqEdit.drag;
			if (!d || d.chart !== chart) return;
			obsqDragTo(chart, d, ev.offsetX, ev.offsetY);
		});
		zr.on('mouseup', function () { obsqEdit.drag = null; });
		document.addEventListener('mouseup', function () { obsqEdit.drag = null; }, true);
		document.addEventListener('pointerup', function () { obsqEdit.drag = null; }, true);


		// DOM 指针事件兜底：触控板/浏览器缩放等环境下 zrender 的 mousedown 偶尔拿不到，
		// 直接在容器上监听 pointerdown/move/up（用 pointer capture，拖出画布也不断）。
		var dom = chart.getDom();
		if (dom && !dom.__ocisObsqPtr) {
			dom.__ocisObsqPtr = true;
			dom.addEventListener('pointerdown', function (ev) {
				if (!obsqEdit.on || obsqEdit.busy) return;
				var rect = dom.getBoundingClientRect();
				var hit = obsqHit(chart, ev.clientX - rect.left, ev.clientY - rect.top);
				if (!hit) return;
				obsqEdit.drag = hit;
			});
			dom.addEventListener('pointermove', function (ev) {
				var d = obsqEdit.drag;
				if (!d || d.chart !== chart) return;
				var rect = dom.getBoundingClientRect();
				var fn = chart.__ocisObsqDragTo || obsqDragTo;
				fn(chart, d, ev.clientX - rect.left, ev.clientY - rect.top);
			});
			dom.addEventListener('pointerup', function () { obsqEdit.drag = null; });
			dom.addEventListener('pointercancel', function () { obsqEdit.drag = null; });
		}
	}
	function obsqReset() {
		Object.keys(obsqEdit.pending).forEach(function (key) {
			var d = obsqEdit.pending[key];
			var found = obsqFind(d.chart, d.name, d.ms);
			if (found) obsqPaintPoint(d.chart, found.seriesIndex, found.dataIndex, d.ms, d.origin);
		});
		obsqEdit.pending = Object.create(null);
		obsqSync();
	}
	function obsqPost(url, payload) {
		return fetch(url, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(payload)
		}).then(function (res) {
			return res.json().then(function (body) { return { status: res.status, body: body }; });
		}).then(function (pack) {
			var body = pack && pack.body;
			if (!body || body.ok === false || pack.status >= 400) {
				var detail = body && (body.error || body.detail);
				if (detail && typeof detail !== 'string') detail = JSON.stringify(detail);
				throw new Error(detail || ('保存失败 HTTP ' + pack.status));
			}
			return body;
		});
	}
	function obsqConfirm() {
		if (obsqEdit.busy) return;
		var o = state.lastObs;
		if (!o || !o.data) return;
		var jobs = Object.keys(obsqEdit.pending).map(function (k) { return obsqEdit.pending[k]; });
		if (!jobs.length) return;
		obsqEdit.busy = true;
		obsqSync();
		var failed = [];
		var chain = Promise.resolve();
		jobs.forEach(function (d) {
			chain = chain.then(function () {
				var meta = obsqEdit.meta[d.name];
				if (!meta) return null;
				return obsqPost('/api/obs/update', {
					case: caseName(),
					db: o.data.db,
					table: 'gate_obs',
					station_id: meta.station_id,
					column: meta.column,
					ts: obsqTs(d.ms),
					value: d.value,
					span: 'point'
				}).then(function (body) {
					if (!body || !body.updated_rows) throw new Error('没有改到已有记录');
					delete obsqEdit.pending[d.name + '\n' + d.ms];
					(o.data.series || []).forEach(function (s) {
						if (obsqSeriesName(s) !== d.name) return;
						(s.points || []).forEach(function (p) { if (p[0] === d.ms) p[1] = d.value; });
					});
				}).catch(function (err) {
					var found = obsqFind(d.chart, d.name, d.ms);
					if (found) obsqPaintPoint(d.chart, found.seriesIndex, found.dataIndex, d.ms, d.origin);
					delete obsqEdit.pending[d.name + '\n' + d.ms];
					failed.push((d.name || '') + ' ' + String(err && err.message ? err.message : err));
				});
			});
		});
		chain.then(function () {
			obsqEdit.busy = false;
			obsqSync();
			if (failed.length) window.alert(failed.join('\n'));
			else setStatus('已写入观测库：' + jobs.length + ' 个点', false);
		});
	}

	function hideSeries() {
		state.seriesFor = '';
		state.lastObs = null;
		obsqEdit.on = false;
		obsqEdit.pending = Object.create(null);
		obsqEdit.drag = null;
		obsqSync();
		var wrap = document.getElementById('ocisObsqChartWrap');
		var dlg = document.getElementById('ocisObsQualityDlg');
		if (wrap) wrap.hidden = true;
		if (dlg) dlg.classList.remove('ocis-obsq-dlg--chart');
		var chartWin2 = dlg && dlg.closest ? dlg.closest('.ui-dialog') : null;
		if (chartWin2) chartWin2.classList.remove('ocis-obsq-window--chart');
		setTimeout(resizeChart, 0);
	}

	function resizeChart() {
		if (state.chart) state.chart.resize();
	}

	/** 视口变化时把实测质量检查窗口夹在屏内（HIG layout: adaptability）。 */
	function fitObsqWindow() {
		var dlg = document.getElementById('ocisObsQualityDlg');
		if (!dlg) return;
		var win = dlg.closest('.ui-dialog');
		if (!win || win.style.display === 'none') return;
		var width = Math.min(1180, Math.max(420, window.innerWidth - 32));
		var left = window.innerWidth > width + 40 ? (window.innerWidth - width - 16) : 8;
		win.style.width = width + 'px';
		win.style.left = Math.max(8, left) + 'px';
		dlg.style.width = 'auto';
		requestAnimationFrame(function () { resizeChart(); });
	}

	/** 完整拓扑图节点集合（按名称归一化）。 */
	function topologySets() {
		var nodes = Object.create(null);
		try {
			var g = gObj();
			var graph = graphOf(g);
			if (graph) {
				var count = graph.numNodes || (graph.nodeTags ? graph.nodeTags.length : 0);
				for (var i = 0; i < count; ++i) {
					if (graph.nodeTags && graph.nodeTags[i] === undefined) continue;
					var node = graph.getNode(i);
					var props = (node && node.properties) || {};
					// 最小网络图层会把非网络节点的 name 换成零宽占位符，真实名字存在 __ocisSupplyName
					var rawName = String(props.name || props.title || '').replace(/\u200b/g, '').trim();
					var savedName = String(props.__ocisSupplyName || '').replace(/\u200b/g, '').trim();
					var nm = normName(savedName || rawName);
					if (nm) nodes[nm] = 1;
				}
			}
		} catch (e) { /* ignore */ }
		return { nodes: nodes };
	}

	function topoCellInfo(nodeName, sets) {
		var key = normName(nodeName);
		if (sets.nodes[key]) return { label: '✓', cls: 'ocis-obsq-topo-in', title: '在拓扑图节点集合中（完整拓扑，不是最小网络）' };
		return { label: '—', cls: 'ocis-obsq-topo-none', title: '不在拓扑图节点集合中（站名未匹配到图节点）' };
	}

	function applyTopoCell(td, nodeName, sets) {
		if (!td) return;
		var info = topoCellInfo(nodeName, sets);
		td.textContent = info.label;
		td.className = 'ocis-obsq-topo ' + info.cls;
		td.title = info.title + '：' + nodeName;
	}

	/** 最小网络变化（图层应用/关闭）后刷新最左列。 */
	function updateTopoCells() {
		var rows = state.obsRows;
		if (!rows) return;
		var sets = topologySets();
		Object.keys(rows).forEach(function (name) {
			var rec = rows[name];
			if (rec && rec.topoCell) applyTopoCell(rec.topoCell, name, sets);
		});
	}

	function render(data) {
		var body = document.getElementById('ocisObsqBody');
		var summary = document.getElementById('ocisObsqSummary');
		var items = (data && data.items) || [];
		state.items = items;
		state.nodes = (data && data.summary && data.summary.nodes) || 0;

		if (summary) {
			var s = (data && data.summary) || {};
			summary.innerHTML = '';
			function chip(label, value) {
				var el = document.createElement('span');
				el.className = 'ocis-obsq-chip';
				el.innerHTML = label + ' <b></b>';
				el.querySelector('b').textContent = String(value);
				summary.appendChild(el);
			}
			chip('节点', s.nodes == null ? '—' : s.nodes);
			chip('有实测', s.nodesWithObs == null ? '—' : s.nodesWithObs);
			chip('无实测', s.nodesWithoutObs == null ? '—' : s.nodesWithoutObs);
			var w = (data && data.window) || {};
			chip('窗口', (w.start || '?').slice(0, 10) + ' ~ ' + (w.end || '?').slice(0, 10));
			chip('库', (data && data.db) || '—');
			var iss = (data && data.summary && data.summary.issues) || {};
			if (iss.negative) chip('负值站', iss.negative);
			if (iss.absolute) chip('绝对水位站', iss.absolute);
			if (iss.zero) chip('零值站', iss.zero);
			if (iss.sparse) chip('稀疏站', iss.sparse);
		}
		lastGrades = (data && data.summary && data.summary.grades) || null;
		renderLegend(lastGrades);

		if (!body) return;
		body.innerHTML = '';
		state.obsRows = Object.create(null);
		if (!items.length) {
			setStatus('该窗口内没有可对上模型节点的实测数据', true);
			return;
		}
		var topoSets = topologySets();
		items.forEach(function (it) {
			var tr = document.createElement('tr');
			tr.setAttribute('data-node', it.node || '');
			var cells = [
				it.grade, it.node, it.station || '—',
				(it.coveragePct == null ? '—' : it.coveragePct + '%'),
				it.days == null ? '—' : it.days,
				it.n == null ? '—' : it.n,
				it.flow == null ? '—' : it.flow,
				it.level == null ? '—' : it.level,
				it.neg == null ? '—' : it.neg,
				it.abs == null ? '—' : it.abs,
				(it.reasons && it.reasons.length) ? it.reasons.join('；') : ''
			];
			var topoCell = document.createElement('td');
			topoCell.className = 'ocis-obsq-topo';
			applyTopoCell(topoCell, it.node, topoSets);
			tr.appendChild(topoCell);
			cells.forEach(function (v, i) {
				var td = document.createElement('td');
				td.textContent = String(v == null ? '' : v);
				if (i === 0) td.className = 'ocis-obsq-grade ocis-obsq-grade-' + (it.grade || 'D');
				if (i === 10) {
					td.className = 'ocis-obsq-issue';
					td.title = String(v || '');
				}
				tr.appendChild(td);
			});
			// 重建效果指标列（NSE / R² / KGE），选重建结果后异步填
			var metricCells = [];
			['NSE', 'R²', 'KGE'].forEach(function (k) {
				var td = document.createElement('td');
				td.className = 'ocis-obsq-metric';
				td.setAttribute('data-metric', k);
				td.textContent = '—';
				tr.appendChild(td);
				metricCells.push(td);
			});
			state.obsRows[it.node || ''] = { tr: tr, metricCells: metricCells, topoCell: topoCell };
			body.appendChild(tr);
		});
		setStatus('共 ' + items.length + ' 个节点有实测', false);
		applyObsqSearch();
	}

	function load(force) {
		setTimeout(applyObsqDialogInk, 0);
		var name = caseName();
		if (!name) { setStatus('请先打开工程（URL 缺少 data=）', true); return Promise.resolve(); }
		var startEl = document.getElementById('ocisObsqStart');
		var endEl = document.getElementById('ocisObsqEnd');
		var start = startEl && startEl.value ? (startEl.value + ' 00:00:00') : '';
		var end = endEl && endEl.value ? (endEl.value + ' 23:59:59') : '';
		var qs = '?case=' + encodeURIComponent(name);
		if (start) qs += '&start=' + encodeURIComponent(start);
		if (end) qs += '&end=' + encodeURIComponent(end);
		setStatus('读取中…', false);
		state.recon.active = false;
		state.recon.column = '';
		updateReconBtn();
		// 窗口变了：实测过程线与指标缓存都作废
		state.metrics.key = '';
		state.metrics.rows = null;
		state.metrics.cache = Object.create(null);
		state.metrics.token += 1;
		hideSeries();
		return fetch('/api/obs-quality' + qs)
			.then(function (res) { return res.json(); })
			.then(function (data) {
				if (!data || data.ok === false) {
					throw new Error((data && (data.error || data.hint)) || '接口失败');
				}
				state.window = data.window || null;
				if (startEl && !startEl.value) startEl.value = (data.window && data.window.start || '').slice(0, 10);
				if (endEl && !endEl.value) endEl.value = (data.window && data.window.end || '').slice(0, 10);
				render(data);
				refreshReconFiles();
				return data;
			})
			.catch(function (err) {
				state.items = [];
				setStatus((err && err.message) || '读取失败', true);
			});
	}

	function openDlg() {
		ensureDlg();
		if (typeof jQuery === 'undefined') return;
		jQuery('#ocisObsQualityDlg').dialog('open');
		// jQuery UI 默认把焦点给第一个可聚焦元素（日期框），打开时会有蓝框，改给「分析」
		var apply = document.getElementById('ocisObsqApply');
		if (apply) apply.focus();
		load(true);
	}

	function boot() {
		ensureButton();
		var started = Date.now();
		var timer = setInterval(function () {
			if (gObj() && graphOf(gObj())) {
				clearInterval(timer);
				state.ready = true;
				ensureOverlay();
				resizeOverlay();
				if (!raf) raf = requestAnimationFrame(paint);
				window.addEventListener('resize', resizeOverlay);
				window.addEventListener('resize', resizeChart);
	window.addEventListener('resize', fitObsqWindow);
			} else if (Date.now() - started > 30000) {
				clearInterval(timer);
			}
		}, 60);

		// 拓扑图是渐进加载的，打开窗口时节点可能还没到齐；定期校准最左「拓扑」列。
		window.addEventListener('ocis-node-visibility', function () { updateTopoCells(); });
		setInterval(function () {
			var dlgEl = document.getElementById('ocisObsQualityDlg');
			if (!dlgEl) return;
			var win = dlgEl.closest ? dlgEl.closest('.ui-dialog') : null;
			if (win && win.style.display === 'none') return;
			updateTopoCells();
		}, 1500);

		document.addEventListener('click', function (ev) {
			var t = ev.target;
			if (!t || !t.closest || !t.closest('#ocisObsQualityBtn')) return;
			ev.preventDefault();
			if (window.OcisSidePop) {
				window.OcisSidePop.toggle('#ocisObsQualityDlg', 'ocisObsQualityBtn', openDlg);
				return;
			}
			openDlg();
		});
	}

	window.OcisObsQuality = {
		open: openDlg,
		reload: function () { return load(true); },
		setPaint: function (on) { state.paint = !!on; },
		getItems: function () { return state.items.slice(); },
		gradeColor: GRADE_COLOR,
		// headless 验收用：重建结果元数据 / 指标来源
		getReconFiles: function () { return (state.recon.files || []).slice(); },
		getReconRel: function () { return state.recon.rel || ''; },
		getMetricsRows: function () { return state.metrics.rows; },
		getMetricsHint: function () {
			var el = document.getElementById('ocisObsqReconHint');
			return el ? el.textContent : '';
		}
	};

	if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
	else boot();
})();
