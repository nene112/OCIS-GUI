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
		A: 'rgba(34, 197, 94, 0.95)',
		B: 'rgba(234, 179, 8, 0.95)',
		C: 'rgba(239, 68, 68, 0.95)',
		D: 'rgba(148, 163, 184, 0.55)'
	};
	var GRADE_LABEL = { A: '优', B: '良', C: '差', D: '无' };
	var FLOW_COLOR = '#5470c6';
	var LEVEL_COLOR = '#ee6666';
	var OVERLAY_ID = 'topo-obs-quality-overlay';
	var PAD = 2.2;

	var state = {
		items: [],
		nodes: 0,
		byName: Object.create(null),
		nameToId: Object.create(null),
		paint: true,
		showMissing: false,
		ready: false,
		frame: 0
	};

	var overlay = null;
	var ctx = null;
	var raf = 0;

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
		return Math.max(7, base * PAD * 0.5);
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
				ctx.strokeStyle = GRADE_COLOR[item.grade] || GRADE_COLOR.C;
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
					ctx.strokeStyle = GRADE_COLOR.D;
					ctx.lineWidth = 1;
					ctx.stroke();
				});
			}
			state.drawn = n;
		}
		drawFlash(g, graph);
		raf = requestAnimationFrame(paint);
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
			btn.textContent = '实测质量';
		}
		btn.className = 'ocis-min-supply-chip ocis-layer-btn';
		var host = sideHost();
		if (btn.parentElement !== host) host.appendChild(btn);
	}

	function ensureDlg() {
		if (document.getElementById('ocisObsQualityDlg')) return;
		var dlg = document.createElement('div');
		dlg.id = 'ocisObsQualityDlg';
		dlg.className = 'ocis-constraint-dlg ocis-obsq-dlg';
		dlg.innerHTML = '' +
			'<div class="ocis-constraint-head">' +
			'<input type="date" id="ocisObsqStart" title="开始日期">' +
			'<span>~</span>' +
			'<input type="date" id="ocisObsqEnd" title="结束日期">' +
			'<button type="button" id="ocisObsqApply">分析</button>' +
			'</div>' +
			'<div class="ocis-obsq-summary" id="ocisObsqSummary">' +
			'<span class="ocis-obsq-chip">节点 <b>—</b></span>' +
			'<span class="ocis-obsq-chip">有实测 <b>—</b></span>' +
			'<span class="ocis-obsq-chip">窗口 <b>—</b></span>' +
			'</div>' +
			'<div class="ocis-obsq-legend" id="ocisObsqLegend"></div>' +
			'<div class="ocis-constraint-scroll">' +
			'<table class="ocis-constraint-table ocis-obsq-table">' +
			'<thead><tr><th>等级</th><th>模型节点</th><th>实测站</th><th>覆盖</th>' +
			'<th>天数</th><th>点数</th><th>流量</th><th>水位</th><th>负值</th><th>绝对水位</th><th>问题</th></tr></thead>' +
			'<tbody id="ocisObsqBody"></tbody></table></div>' +
			'<div class="ocis-obsq-chartwrap" id="ocisObsqChartWrap" hidden>' +
			'<div class="ocis-obsq-chartbar"><span id="ocisObsqChartTitle"></span>' +
			'<button type="button" id="ocisObsqChartClose" title="关闭过程线">✕</button></div>' +
			'<div class="ocis-obsq-chart" id="ocisObsqChart"></div>' +
			'</div>' +
			'<div class="ocis-constraint-foot ocis-obsq-foot">' +
			'<label><input type="checkbox" id="ocisObsqPaint" checked> 图上着色</label>' +
			'<label><input type="checkbox" id="ocisObsqMissing"> 标出无实测节点</label>' +
			'<span id="ocisObsqHint"></span>' +
			'</div>';
		document.body.appendChild(dlg);

		dlg.querySelector('#ocisObsqApply').addEventListener('click', function () { load(true); });
		dlg.querySelector('#ocisObsqPaint').addEventListener('change', function (ev) {
			state.paint = !!ev.target.checked;
		});
		dlg.querySelector('#ocisObsqMissing').addEventListener('change', function (ev) {
			state.showMissing = !!ev.target.checked;
		});
		dlg.querySelector('#ocisObsqBody').addEventListener('click', function (ev) {
			var tr = ev.target && ev.target.closest ? ev.target.closest('tr[data-node]') : null;
			if (!tr) return;
			var name = tr.getAttribute('data-node');
			setStatus('已选：' + name, false);
			flashNode(name);
			showSeries(name);
		});
		dlg.querySelector('#ocisObsqChartClose').addEventListener('click', function () {
			hideSeries();
		});

		if (typeof jQuery === 'undefined') return;
		jQuery(dlg).dialog({
			title: '实测质量',
			width: Math.min(980, Math.max(420, window.innerWidth - 40)),
			modal: false,
			autoOpen: false,
			position: { my: 'right top', at: 'right-16 top+64', of: window, collision: 'fit' },
			resize: function () { resizeChart(); },
			buttons: { '关闭': function () { jQuery(this).dialog('close'); } }
		});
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
			chip.className = 'ocis-obsq-grade ocis-obsq-grade-' + k;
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

	function chartOption(series, levelAbsolute) {
		var dark = isDark();
		var axis = dark ? '#cbd5e1' : '#334155';
		var split = dark ? 'rgba(255,255,255,.12)' : 'rgba(16,18,28,.1)';
		var lines = [];
		var names = [];
		series.forEach(function (s) {
			var label = s.label + (s.unit ? ' (' + s.unit + ')' : '');
			var color = s.metric === 'flow' ? FLOW_COLOR : LEVEL_COLOR;
			names.push(label);
			lines.push({
				name: label,
				type: 'line',
				showSymbol: false,
				sampling: 'lttb',
				lineStyle: { width: 1.2, color: color },
				itemStyle: { color: color },
				connectNulls: false,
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
				textStyle: { color: axis, fontSize: 11 }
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
					nameTextStyle: { color: axis, fontSize: 10 },
					axisLabel: { color: axis, fontSize: 11 },
					splitLine: { lineStyle: { color: split } }
				},
				{
					type: 'value', name: levelAbsolute ? 'm(绝对)' : 'm', scale: true,
					nameTextStyle: { color: axis, fontSize: 10 },
					axisLabel: { color: axis, fontSize: 11 },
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
				state.chart.setOption(chartOption(data.series, !!data.levelAbsolute), true);
				if (title) {
					title.textContent = item.node + ' ← ' + item.station +
						'（' + data.window.start.slice(0, 10) + ' ~ ' + data.window.end.slice(0, 10) + ' · ' +
						data.rows + ' 点' + (data.bucket > 1 ? '，每 ' + data.bucket + ' 点平均' : '') + ' · ' +
						data.series.map(function (s) {
							return s.label + (s.unit ? ' ' + s.unit : '');
						}).join(' / ') + '）';
				}
			})
			.catch(function (err) {
				if (state.seriesFor !== nodeName) return;
				state.chart.hideLoading();
				if (title) title.textContent = item.node + ' ← ' + item.station + '（' + (err.message || '读取失败') + '）';
			});
	}

	function hideSeries() {
		state.seriesFor = '';
		var wrap = document.getElementById('ocisObsqChartWrap');
		var dlg = document.getElementById('ocisObsQualityDlg');
		if (wrap) wrap.hidden = true;
		if (dlg) dlg.classList.remove('ocis-obsq-dlg--chart');
	}

	function resizeChart() {
		if (state.chart) state.chart.resize();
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
		renderLegend(data && data.summary && data.summary.grades);

		if (!body) return;
		body.innerHTML = '';
		if (!items.length) {
			setStatus('该窗口内没有可对上模型节点的实测数据', true);
			return;
		}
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
			cells.forEach(function (v, i) {
				var td = document.createElement('td');
				td.textContent = String(v == null ? '' : v);
				if (i === 0) td.className = 'ocis-obsq-grade ocis-obsq-grade-' + (it.grade || 'D');
				if (i === 10) td.title = String(v || '');
				tr.appendChild(td);
			});
			body.appendChild(tr);
		});
		setStatus('共 ' + items.length + ' 个节点有实测', false);
	}

	function load(force) {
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
			} else if (Date.now() - started > 30000) {
				clearInterval(timer);
			}
		}, 60);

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
		gradeColor: GRADE_COLOR
	};

	if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
	else boot();
})();
