(function canvas2dFallback() {
	var TYPE_COLOR = {
		'0': '#7c6ff7',
		'1': '#4ea3ff',
		'2': '#34a853',
		'3': '#f4b400',
		'4': '#e85d4c',
		'5': '#c084fc',
		'6': '#fb923c',
		boundary: '#94a3b8',
		'渠段': '#22c55e'
	};
	var started = false;
	var nodes = [];
	var links = [];
	var cam = { x: 0, y: 0, k: 1 };
	var drag = null;
	var hover = -1;
	var canvas;
	var ctx;
	var spatial2d = null;
	/** 空间分布「粘住」标记（与 graph-spatial-layer 共用 sessionStorage）；2D 回退加载后自动恢复。 */
	var STICKY_KEY = 'ocisSpatialSticky';

	function stickyOn() {
		try { return sessionStorage.getItem(STICKY_KEY) === '1'; } catch (e) { return false; }
	}
	function setSticky(on) {
		try {
			if (on) sessionStorage.setItem(STICKY_KEY, '1');
			else sessionStorage.removeItem(STICKY_KEY);
		} catch (e) { /* ignore */ }
	}

	function caseName() {
		var q = new URLSearchParams(window.location.search).get('data');
		return (q && q.trim()) || '';
	}

	function hostIsLoopback() {
		var h = (location.hostname || '').toLowerCase();
		return h === 'localhost' || h === '127.0.0.1' || h === '::1';
	}

	function shouldStart() {
		if (started || window.g) return false;
		return /(?:^|[?&])force2d=1(?:&|$)/.test(location.search);
	}

	function unavailableHintHtml() {
		var origin = (location.origin || '') + '/';
		if (!navigator.gpu) {
			return '当前浏览器没有 WebGPU（Safari 通常如此）。请用 <strong>Chrome 或 Edge</strong> 打开 <strong>' + origin + '</strong>，才能显示完整拓扑图。';
		}
		if (!window.isSecureContext && !hostIsLoopback()) {
			return '局域网 HTTP 不是安全上下文，Chrome 会关闭 WebGPU。请用 Tailscale HTTPS 打开（同一台机器的 <strong>https://&lt;名称&gt;.ts.net/</strong>）。';
		}
		return 'WebGPU 初始化失败。请用 Chrome / Edge 打开 <strong>' + origin + '</strong>。';
	}

	function showUnavailableHint() {
		if (started || window.g) return;
		var fb = document.getElementById('fallback');
		if (!fb || fb.classList.contains('fallback-2d-on')) return;
		fb.classList.add('visible');
		fb.setAttribute('aria-hidden', 'false');
		var msg = document.getElementById('fallbackMsg');
		if (msg) msg.style.display = '';
		var p = document.querySelector('#fallbackMsg p');
		if (p) p.innerHTML = unavailableHintHtml();
	}

	function reasonText() {
		if (!navigator.gpu && !window.isSecureContext && !hostIsLoopback()) {
			return '当前是局域网 HTTP，Chrome 会关闭 WebGPU。已用 Canvas 2D 显示拓扑。本机请打开 http://127.0.0.1:3000/';
		}
		if (!navigator.gpu) return '浏览器没有 WebGPU。已用 Canvas 2D 显示拓扑。请用 Chrome / Edge 打开当前 HTTPS 地址。';
		if (!window.isSecureContext && !hostIsLoopback()) {
			return '非安全上下文（局域网 HTTP）下 WebGPU 不可用。已用 Canvas 2D 显示拓扑。';
		}
		return 'WebGPU 初始化失败。已用 Canvas 2D 显示拓扑。';
	}

	function build(data) {
		var nameToI = {};
		nodes = [];
		(data.nodes || []).forEach(function (name) {
			var n = String(name || '').trim();
			if (!n || nameToI[n] != null) return;
			nameToI[n] = nodes.length;
			nodes.push({
				name: n,
				x: (Math.random() - 0.5) * 80,
				y: (Math.random() - 0.5) * 80,
				vx: 0,
				vy: 0,
				type: '0'
			});
		});
		links = [];
		(data.edges || []).forEach(function (e) {
			var a = nameToI[String(e.source || '').trim()];
			var b = nameToI[String(e.target || '').trim()];
			if (a == null || b == null || a === b) return;
			var t = String(e.type != null ? e.type : '0');
			var conn = String(e.ConnectionType || e.connectionType || 'indirect').toLowerCase();
			links.push({
				a: a,
				b: b,
				type: t,
				conn: conn,
				max_h: e.max_h,
				min_h: e.min_h,
				targetName: String(e.target || '').trim(),
				overflow: false,
				low: false
			});
			if (t) nodes[b].type = t;
		});
		var extra = nameToI[String((data.edges && data.edges[0] && data.edges[0].end) || '')];
		void extra;
		layout();
		fit();
	}

	function layout() {
		var i;
		var n = nodes.length;
		if (!n) return;
		// 658 节点原来跑 260 轮 O(n²)，约 1.1 亿次距离计算，主线程会卡好几秒。
		// 大图少跑几轮；再大就只做近邻采样。
		var iter = n > 1200 ? 40 : (n > 400 ? 80 : 260);
		var stride = n > 900 ? 2 : 1;
		for (var it = 0; it < iter; it++) {
			for (i = 0; i < n; i++) {
				nodes[i].vx *= 0.62;
				nodes[i].vy *= 0.62;
			}
			for (i = 0; i < n; i += stride) {
				for (var j = i + stride; j < n; j += stride) {
					var dx = nodes[j].x - nodes[i].x;
					var dy = nodes[j].y - nodes[i].y;
					var d2 = dx * dx + dy * dy + 0.08;
					var f = 420 / d2;
					var d = Math.sqrt(d2);
					dx /= d;
					dy /= d;
					nodes[i].vx -= dx * f;
					nodes[i].vy -= dy * f;
					nodes[j].vx += dx * f;
					nodes[j].vy += dy * f;
				}
			}
			for (i = 0; i < links.length; i++) {
				var L = links[i];
				var na = nodes[L.a];
				var nb = nodes[L.b];
				var sx = nb.x - na.x;
				var sy = nb.y - na.y;
				var sl = Math.sqrt(sx * sx + sy * sy) || 1;
				var pull = (sl - 46) * 0.045;
				sx = (sx / sl) * pull;
				sy = (sy / sl) * pull;
				na.vx += sx;
				na.vy += sy;
				nb.vx -= sx;
				nb.vy -= sy;
			}
			for (i = 0; i < n; i++) {
				nodes[i].x += nodes[i].vx;
				nodes[i].y += nodes[i].vy;
			}
		}
	}

	function fit() {
		if (!nodes.length || !canvas) return;
		var minx = Infinity;
		var maxx = -Infinity;
		var miny = Infinity;
		var maxy = -Infinity;
		for (var i = 0; i < nodes.length; i++) {
			if (nodes[i].x < minx) minx = nodes[i].x;
			if (nodes[i].x > maxx) maxx = nodes[i].x;
			if (nodes[i].y < miny) miny = nodes[i].y;
			if (nodes[i].y > maxy) maxy = nodes[i].y;
		}
		var bw = Math.max(8, maxx - minx);
		var bh = Math.max(8, maxy - miny);
		var w = canvas.clientWidth || 800;
		var h = canvas.clientHeight || 600;
		cam.k = Math.min(w / (bw * 1.35), h / (bh * 1.35));
		cam.x = (minx + maxx) / 2;
		cam.y = (miny + maxy) / 2;
	}

	function toScreen(x, y) {
		var w = canvas.clientWidth;
		var h = canvas.clientHeight;
		return [(x - cam.x) * cam.k + w / 2, (y - cam.y) * cam.k + h / 2];
	}

	function toWorld(sx, sy) {
		var w = canvas.clientWidth;
		var h = canvas.clientHeight;
		return [(sx - w / 2) / cam.k + cam.x, (sy - h / 2) / cam.k + cam.y];
	}

	function hit(sx, sy) {
		var r = Math.max(8, 6 * Math.min(2.2, cam.k / 4));
		var best = -1;
		var bestD = r * r;
		for (var i = 0; i < nodes.length; i++) {
			var p = toScreen(nodes[i].x, nodes[i].y);
			var dx = p[0] - sx;
			var dy = p[1] - sy;
			var d2 = dx * dx + dy * dy;
			if (d2 < bestD) {
				bestD = d2;
				best = i;
			}
		}
		return best;
	}

	function resize() {
		if (!canvas) return;
		var dpr = window.devicePixelRatio || 1;
		var w = canvas.clientWidth || canvas.parentElement.clientWidth || 800;
		var h = canvas.clientHeight || canvas.parentElement.clientHeight || 600;
		canvas.width = Math.max(1, Math.floor(w * dpr));
		canvas.height = Math.max(1, Math.floor(h * dpr));
		ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		draw();
	}

	function nodeColor(t) {
		return TYPE_COLOR[String(t)] || '#7c6ff7';
	}

	function draw() {
		if (!ctx || !canvas) return;
		var w = canvas.clientWidth;
		var h = canvas.clientHeight;
		var dark = document.body.classList.contains('dark');
		ctx.clearRect(0, 0, w, h);
		ctx.fillStyle = dark ? '#1e1f26' : '#f5f5f7';
		ctx.fillRect(0, 0, w, h);
		ctx.lineWidth = Math.max(1, 1.2 * Math.min(2, cam.k / 8));
		for (var i = 0; i < links.length; i++) {
			var L = links[i];
			var a = toScreen(nodes[L.a].x, nodes[L.a].y);
			var b = toScreen(nodes[L.b].x, nodes[L.b].y);
			var isIndirect = String(L.conn || L.connectionType || '').toLowerCase() === 'indirect';
			var overflow = !!(L.overflow);
			var low = !!(L.low) && !overflow;
			ctx.strokeStyle = overflow ? '#dc2626' : (low ? '#eab308' : nodeColor(L.type));
			ctx.globalAlpha = overflow || low ? 0.92 : (isIndirect ? 0.7 : 0.45);
			ctx.lineWidth = overflow
				? Math.max(3.5, 3.2 * Math.min(2.5, cam.k / 8))
				: (low
					? Math.max(3.2, 3.0 * Math.min(2.4, cam.k / 8))
					: (isIndirect
						? Math.max(2.8, 2.6 * Math.min(2.2, cam.k / 8))
						: Math.max(1, 1.2 * Math.min(2, cam.k / 8))));
			ctx.beginPath();
			ctx.moveTo(a[0], a[1]);
			ctx.lineTo(b[0], b[1]);
			ctx.stroke();
		}
		ctx.globalAlpha = 1;
		var r = Math.max(5, Math.min(14, 5.5 + cam.k * 0.08));
		var fontScale = 1;
		try {
			var fsSaved = Number(localStorage.getItem('ocisTopoLabelFontScale'));
			if (isFinite(fsSaved) && fsSaved > 0) fontScale = fsSaved;
		} catch (e) { /* ignore */ }
		var fontPx = Math.max(8, Math.round(12 * fontScale));
		ctx.font = fontPx + 'px "Source Sans 3", "Microsoft YaHei", sans-serif';
		ctx.textAlign = 'center';
		ctx.textBaseline = 'top';
		for (i = 0; i < nodes.length; i++) {
			var p = toScreen(nodes[i].x, nodes[i].y);
			var irr = nodes[i].irrigation;
			if (irr && isFinite(Number(irr.ratio))) {
				var ratio = Math.max(0, Math.min(1, Number(irr.ratio)));
				var pr = Math.max(r + 4, 12);
				ctx.beginPath();
				ctx.moveTo(p[0], p[1]);
				ctx.arc(p[0], p[1], pr, -Math.PI / 2, -Math.PI / 2 + ratio * Math.PI * 2, false);
				ctx.closePath();
				ctx.fillStyle = '#22c55e';
				ctx.fill();
				if (ratio < 0.999) {
					ctx.beginPath();
					ctx.moveTo(p[0], p[1]);
					ctx.arc(p[0], p[1], pr, -Math.PI / 2 + ratio * Math.PI * 2, -Math.PI / 2 + Math.PI * 2, false);
					ctx.closePath();
					ctx.fillStyle = dark ? '#475569' : '#cbd5e1';
					ctx.fill();
				}
				ctx.lineWidth = 1.5;
				ctx.strokeStyle = dark ? '#111' : '#fff';
				ctx.beginPath();
				ctx.arc(p[0], p[1], pr, 0, Math.PI * 2);
				ctx.stroke();
				ctx.fillStyle = dark ? '#f8fafc' : '#0f172a';
				ctx.textBaseline = 'middle';
				ctx.fillText(Math.round(ratio * 100) + '%', p[0], p[1]);
				ctx.textBaseline = 'top';
			} else {
				ctx.beginPath();
				ctx.fillStyle = nodeColor(nodes[i].type);
				ctx.arc(p[0], p[1], r, 0, Math.PI * 2);
				ctx.fill();
				ctx.lineWidth = 1.5;
				ctx.strokeStyle = dark ? '#111' : '#fff';
				ctx.stroke();
			}
			if (cam.k > 3 || nodes.length < 80 || i === hover) {
				ctx.fillStyle = dark ? '#d8d6e0' : '#1d1d1f';
				ctx.fillText(nodes[i].name, p[0], p[1] + r + 3);
			}
		}
		var hint = document.getElementById('fallback2dHint');
		if (hint) {
			hint.textContent = reasonText() + '  ·  ' + nodes.length + ' 节点 · ' + links.length + ' 边 · 滚轮缩放，拖动画布';
		}
		if (spatial2d) spatial2d.drawOverlay(toScreen);
		var idle = document.querySelector('.statusbar .idle-text');
		if (idle) idle.textContent = nodes.length + ' nodes · ' + links.length + ' edges · Canvas 2D';
	}

	function bindCanvas() {
		canvas.addEventListener('mousedown', function (ev) {
			if (ev.button !== 0) return;
			drag = { x: ev.clientX, y: ev.clientY, cx: cam.x, cy: cam.y };
		});
		window.addEventListener('mousemove', function (ev) {
			var rect = canvas.getBoundingClientRect();
			var sx = ev.clientX - rect.left;
			var sy = ev.clientY - rect.top;
			hover = hit(sx, sy);
			if (drag) {
				cam.x = drag.cx - (ev.clientX - drag.x) / cam.k;
				cam.y = drag.cy - (ev.clientY - drag.y) / cam.k;
			}
			draw();
		});
		window.addEventListener('mouseup', function () {
			drag = null;
		});
		canvas.addEventListener('wheel', function (ev) {
			ev.preventDefault();
			var rect = canvas.getBoundingClientRect();
			var sx = ev.clientX - rect.left;
			var sy = ev.clientY - rect.top;
			var w0 = toWorld(sx, sy);
			var factor = ev.deltaY > 0 ? 0.9 : 1.12;
			cam.k = Math.max(0.15, Math.min(40, cam.k * factor));
			var w1 = toWorld(sx, sy);
			cam.x += w0[0] - w1[0];
			cam.y += w0[1] - w1[1];
			draw();
		}, { passive: false });
		window.addEventListener('resize', resize);
		document.addEventListener('click', function (ev) {
			var btn = ev.target.closest && ev.target.closest('.toolbar .btn');
			if (!btn || !started) return;
			var t = (btn.textContent || '').toLowerCase();
			if (t.indexOf('fit') >= 0) {
				fit();
				draw();
			} else if (t.indexOf('reset') >= 0) {
				layout();
				fit();
				draw();
			}
		});
	}

	async function boot() {
		if (started || window.g) return;
		started = true;
		var fb = document.getElementById('fallback');
		if (fb) {
			fb.classList.add('visible', 'fallback-2d-on');
			fb.setAttribute('aria-hidden', 'false');
		}
		var msg = document.getElementById('fallbackMsg');
		if (msg) msg.style.display = 'none';
		canvas = document.getElementById('fallback-canvas');
		if (!canvas) return;
		canvas.style.display = 'block';
		ctx = canvas.getContext('2d');
		bindCanvas();
		resize();
		install2dTopoLive();
		spatial2d = installSpatial2D();
		window.__ocisSpatial2D = spatial2d;
		// 捕获阶段先接「空间分布」按钮，WebGPU 版的处理在冒泡阶段且会提示不可用
		document.addEventListener('click', function (ev) {
			var t = ev.target;
			if (!t || !t.closest || !t.closest('#ocisSpatialLayout') || !started) return;
			ev.preventDefault();
			ev.stopPropagation();
			spatial2d.toggle();
		}, true);
		var name = caseName();
		var url = name
			? '/api/graph-case?case=' + encodeURIComponent(name) + '&_=' + Date.now()
			: '/api/graph?_=' + Date.now();
		try {
			var resp = await fetch(url, { cache: 'no-store' });
			var data = await resp.json();
			if (!resp.ok) throw new Error(data.error || ('HTTP ' + resp.status));
			build(data);
			resize();
			// 上次「空间分布」是开着的（sticky）：2D 回退同样自动恢复，不因刷新/换案例解除。
			if (stickyOn() && spatial2d) spatial2d.start();
		} catch (err) {
			var hint = document.getElementById('fallback2dHint');
			if (hint) hint.textContent = '无法加载拓扑：' + (err.message || err);
		}
	}

	function installSpatial2D() {
		/**
		 * 无 WebGPU 时的「空间分布」：把 /api/graph-spatial-layout 的 GIS 锚点
		 * 等比映射进当前节点包围盒，匹配到的节点按弹簧逐步靠过去。
		 * 与 WebGPU 版共用同一个后端接口，交互（按钮 / 缩放 / 力度）也共用同一套控件。
		 */
		var sp = {
			active: false,
			loading: false,
			promise: null,
			raw: [],
			src: null,
			anchors: [],
			byName: Object.create(null),
			zoom: 1,
			strength: 1,
			raf: 0,
			watch: 0,
			err: ''
		};

		function btn() { return document.getElementById('ocisSpatialLayout'); }

		function toast(msg) {
			var box = document.getElementById('ocisSpatial2dToast');
			if (!box) {
				box = document.createElement('div');
				box.id = 'ocisSpatial2dToast';
				box.style.cssText = 'position:fixed;left:50%;bottom:64px;transform:translateX(-50%);z-index:12000;' +
					'max-width:72vw;padding:8px 14px;border-radius:10px;color:#fff;display:none;' +
					'font:12px/1.5 "Source Sans 3","Microsoft YaHei",sans-serif;' +
					'box-shadow:0 10px 26px -14px rgba(0,0,0,.65);pointer-events:none;' +
					'background:rgba(185,28,28,.95);';
				document.body.appendChild(box);
			}
			box.textContent = String(msg || '');
			box.style.display = 'block';
			clearTimeout(toast._t);
			toast._t = setTimeout(function () { box.style.display = 'none'; }, 8000);
		}

		function readZoom() {
			var el = document.getElementById('ocisSpatialScale');
			var v = el ? Number(el.value) : 1;
			return isFinite(v) && v > 0 ? v : 1;
		}

		function readStrength() {
			var el = document.getElementById('ocisAttractK');
			var v = el ? Number(el.value) : 1;
			return isFinite(v) && v > 0 ? v : 1;
		}

		function softKey(v) {
			var s = String(v == null ? '' : v);
			if (typeof s.normalize === 'function') {
				try { s = s.normalize('NFKC'); } catch (e) { /* ignore */ }
			}
			return s.replace(/[\s\u3000]+/g, '')
				.replace(/[（）]/g, function (m) { return m === '（' ? '(' : ')'; })
				.replace(/[·・]/g, '')
				.toLowerCase();
		}

		function nodeBBox() {
			var minx = Infinity, maxx = -Infinity, miny = Infinity, maxy = -Infinity;
			for (var i = 0; i < nodes.length; i++) {
				if (nodes[i].x < minx) minx = nodes[i].x;
				if (nodes[i].x > maxx) maxx = nodes[i].x;
				if (nodes[i].y < miny) miny = nodes[i].y;
				if (nodes[i].y > maxy) maxy = nodes[i].y;
			}
			if (!isFinite(minx)) return { cx: 0, cy: 0, w: 40, h: 40 };
			return {
				cx: (minx + maxx) / 2,
				cy: (miny + maxy) / 2,
				w: Math.max(8, maxx - minx),
				h: Math.max(8, maxy - miny)
			};
		}

		function mapAnchors() {
			if (!sp.raw.length) return;
			var sx0 = Infinity, sx1 = -Infinity, sy0 = Infinity, sy1 = -Infinity;
			sp.raw.forEach(function (p) {
				if (p.x < sx0) sx0 = p.x;
				if (p.x > sx1) sx1 = p.x;
				if (p.y < sy0) sy0 = p.y;
				if (p.y > sy1) sy1 = p.y;
			});
			var sw = Math.max(1e-9, sx1 - sx0);
			var sh = Math.max(1e-9, sy1 - sy0);
			var scx = (sx0 + sx1) / 2;
			var scy = (sy0 + sy1) / 2;
			var nb = nodeBBox();
			sp.zoom = readZoom();
			var k = Math.min(nb.w / sw, nb.h / sh) * 0.92 * sp.zoom;
			function mapX(x) { return (x - scx) * k + nb.cx; }
			function mapY(y) { return (y - scy) * k + nb.cy; }
			sp.anchors = sp.raw.map(function (p) {
				return { name: p.name, x: mapX(p.x), y: mapY(p.y) };
			});
			// 吸引用 targets 的键：那是模型闸/水源名，与图节点同名；
			// shpLayer 的名字是 SHP 要素名，不一定与节点一致（曾因此一个都吸不动）。
			sp.byName = Object.create(null);
			sp.bySoft = Object.create(null);
			Object.keys(sp.targetRaw || {}).forEach(function (name) {
				var p = sp.targetRaw[name];
				if (!p || !isFinite(p.x) || !isFinite(p.y)) return;
				var tp = { x: mapX(p.x), y: mapY(p.y) };
				sp.byName[name] = tp;
				var k = softKey(name);
				if (k && !sp.bySoft[k]) sp.bySoft[k] = tp;
			});
			sp.bbox = {
				minX: nb.cx - (sw * k) / 2,
				maxX: nb.cx + (sw * k) / 2,
				minY: nb.cy - (sh * k) / 2,
				maxY: nb.cy + (sh * k) / 2,
				cx: nb.cx,
				cy: nb.cy
			};
		}

		function tick() {
			if (!sp.active) return;
			sp.strength = readStrength();
			var a = 0.06 * sp.strength;
			var moved = 0;
			for (var i = 0; i < nodes.length; i++) {
				var t = sp.byName[nodes[i].name] || sp.bySoft[softKey(nodes[i].name)];
				if (!t) continue;
				var dx = t.x - nodes[i].x;
				var dy = t.y - nodes[i].y;
				if (Math.abs(dx) < 0.005 && Math.abs(dy) < 0.005) continue;
				nodes[i].x += dx * a;
				nodes[i].y += dy * a;
				moved++;
			}
			// 只吸闸/水源：曾经让渠段另一端跟随一半位移，结果整图被慢慢拖成一团，
			// 因为跟随也是累加的。2D 版不做层级吸引，保持原网络形状。
			draw();
			sp.raf = requestAnimationFrame(tick);
		}

		function load() {
			if (sp.promise) return sp.promise;
			var name = caseName();
			if (!name) return Promise.resolve(false);
			sp.loading = true;
			sp.promise = fetch('/api/graph-spatial-layout?case=' + encodeURIComponent(name) + '&_=' + Date.now(),
				{ cache: 'no-store' })
				.then(function (r) { return r.json().then(function (d) { return { r: r, d: d }; }); })
				.then(function (pack) {
					if (!pack.r.ok || !pack.d || pack.d.error) {
						throw new Error('HTTP ' + pack.r.status + (pack.d && pack.d.error ? ' · ' + pack.d.error : ''));
					}
					var d = pack.d;
					sp.raw = (d.shpLayer && d.shpLayer.length)
						? d.shpLayer.slice()
						: Object.keys(d.targets || {}).map(function (k) {
							return { name: k, x: Number(d.targets[k].x), y: Number(d.targets[k].y) };
						});
					sp.raw = sp.raw.filter(function (p) { return p && isFinite(p.x) && isFinite(p.y); });
					sp.targetRaw = d.targets || {};
					sp.loading = false;
					return sp.raw.length > 0;
				})
				.catch(function (err) {
					sp.loading = false;
					sp.err = err && err.message ? err.message : String(err);
					sp.promise = null;
					toast('空间分布（2D）：取 SHP 锚点失败 ' + sp.err);
					return false;
				});
			return sp.promise;
		}

		function start() {
			return load().then(function (ok) {
				if (!ok) return false;
				mapAnchors();
				sp.active = true;
				if (btn()) {
					btn().classList.add('active');
					btn().title = 'Canvas 2D 空间分布：' + sp.anchors.length + ' 个锚点（再点停止）';
				}
				setSticky(true);
				startWatch();
				if (!sp.raf) sp.raf = requestAnimationFrame(tick);
				return true;
			});
		}

		/** 按钮状态看门狗：Vue 重绘工具栏后 active 类会丢，看起来像被自动解除；只要还在吸就补回。 */
		function startWatch() {
			if (sp.watch) return;
			sp.watch = setInterval(function () {
				if (!sp.active) return;
				var b = btn();
				if (!b) return;
				if (!b.classList.contains('active')) b.classList.add('active');
				var label = b.querySelector('.ocis-spatial-label');
				if (label && label.textContent !== '空间分布中') label.textContent = '空间分布中';
			}, 800);
		}
		function stopWatch() {
			if (sp.watch) {
				clearInterval(sp.watch);
				sp.watch = 0;
			}
		}

		function stop() {
			sp.active = false;
			stopWatch();
			setSticky(false);
			if (sp.raf) cancelAnimationFrame(sp.raf);
			sp.raf = 0;
			if (btn()) {
				btn().classList.remove('active');
				btn().title = 'SHP→节制→渠段→内边界 层级吸引（再点停止）';
				var label = btn().querySelector('.ocis-spatial-label');
				if (label) label.textContent = '空间分布';
			}
			draw();
		}

		function toggle() {
			if (sp.active) { stop(); return Promise.resolve(false); }
			return start();
		}

		// 缩放/力度滑杆：缩放改映射比例，力度改每帧步长
		['ocisSpatialScale', 'ocisAttractK'].forEach(function (id) {
			var el = document.getElementById(id);
			if (!el) return;
			el.addEventListener('input', function () {
				if (!sp.active) return;
				if (id === 'ocisSpatialScale') mapAnchors();
			});
		});

		return {
			start: start,
			toggle: toggle,
			stop: stop,
			isActive: function () { return sp.active; },
			anchors: function () { return sp.anchors.slice(); },
			diag: function () {
				var matched = 0;
				var sample = [];
				for (var i = 0; i < nodes.length; i++) {
					if (!sp.byName[nodes[i].name]) continue;
					matched++;
					if (sample.length < 5) {
						sample.push({
							name: nodes[i].name,
							x: Math.round(nodes[i].x * 1000) / 1000,
							y: Math.round(nodes[i].y * 1000) / 1000
						});
					}
				}
				return {
					mode: 'canvas2d',
					active: sp.active,
					anchors: sp.anchors.length,
					raw: sp.raw.length,
					targets: Object.keys(sp.byName).length,
					matched: matched,
					zoom: sp.zoom,
					err: sp.err,
					sample: sample
				};
			},
			drawOverlay: function (screenOf) {
				if (!sp.active || !sp.bbox) return;
				var a = screenOf(sp.bbox.minX, sp.bbox.minY);
				var b = screenOf(sp.bbox.maxX, sp.bbox.maxY);
				ctx.save();
				ctx.setLineDash([5, 4]);
				ctx.strokeStyle = 'rgba(245, 158, 11, 0.75)';
				ctx.lineWidth = 1;
				ctx.strokeRect(a[0], a[1], b[0] - a[0], b[1] - a[1]);
				ctx.setLineDash([]);
				ctx.fillStyle = 'rgba(245, 158, 11, 0.85)';
				sp.anchors.forEach(function (p) {
					var s = screenOf(p.x, p.y);
					ctx.beginPath();
					ctx.arc(s[0], s[1], 2.2, 0, Math.PI * 2);
					ctx.fill();
				});
				ctx.restore();
			}
		};
	}

	function install2dTopoLive() {
		function applyDepths(payload) {
			var map = Object.create(null);
			if (Array.isArray(payload)) {
				payload.forEach(function (row) {
					if (!row) return;
					var n = String(row.name || row.gate || '').trim();
					var h = row.depth != null ? row.depth : row.h1;
					if (n && isFinite(Number(h))) map[n] = Number(h);
				});
			} else if (payload) {
				Object.keys(payload).forEach(function (k) {
					var v = payload[k];
					var h = (v && typeof v === 'object') ? (v.depth != null ? v.depth : v.h1) : v;
					if (isFinite(Number(h))) map[String(k).trim()] = Number(h);
				});
			}
			links.forEach(function (L) {
				// direct / leakage 等内边界不参与超限/过低着色
				if (String(L.conn || '').toLowerCase() !== 'indirect') {
					L.overflow = false;
					L.low = false;
					return;
				}
				var h = map[L.targetName];
				var maxH = (L.max_h === '' || L.max_h == null) ? NaN : Number(L.max_h);
				L.overflow = isFinite(h) && isFinite(maxH) && maxH > 0 && h > maxH;
				L.low = !L.overflow && isFinite(h) && isFinite(maxH) && maxH > 0 && h < maxH * 0.2;
			});
			draw();
			return { ok: true };
		}
		function applyIrrigation(payload) {
			var byName = Object.create(null);
			nodes.forEach(function (n) { byName[n.name] = n; n.irrigation = null; });
			function add(name, row) {
				var n = byName[String(name || '').trim()];
				if (!n || !row) return;
				var ratio = row.ratio;
				var volume = Number(row.volume != null ? row.volume : row.cumulative);
				var target = Number(row.target != null ? row.target : row.demand);
				if (!isFinite(Number(ratio))) {
					if (isFinite(volume) && isFinite(target) && target > 0) ratio = volume / target;
					else ratio = isFinite(volume) ? volume : 0;
				}
				n.irrigation = { ratio: Math.max(0, Math.min(1, Number(ratio) || 0)) };
			}
			if (Array.isArray(payload)) {
				payload.forEach(function (row) {
					if (row) add(row.name || row.gate, row);
				});
			} else if (payload) {
				Object.keys(payload).forEach(function (k) {
					var v = payload[k];
					add(k, typeof v === 'number' ? { ratio: v } : v);
				});
			}
			draw();
			return { ok: true };
		}
		window.TopoLive = {
			setGateUpstreamDepths: applyDepths,
			setDiversionIrrigation: applyIrrigation,
			clearOverflow: function () {
				links.forEach(function (L) { L.overflow = false; L.low = false; });
				draw();
				return { ok: true };
			},
			clearIrrigation: function () {
				nodes.forEach(function (n) { n.irrigation = null; });
				draw();
				return { ok: true };
			},
			refresh: function () { draw(); return { ok: true }; },
			getState: function () { return { mode: 'canvas2d' }; }
		};
	}

	function watch() {
		if (shouldStart()) {
			boot();
			return;
		}
		if (!navigator.gpu || (!window.isSecureContext && !hostIsLoopback())) {
			// 没有 WebGPU 也照样出图：Canvas 2D 接管，空间分布走 2D 实现
			showUnavailableHint();
			boot();
			return;
		}
		var fb = document.getElementById('fallback');
		if (fb && window.MutationObserver) {
			new MutationObserver(function () {
				if (shouldStart()) boot();
			}).observe(fb, { attributes: true, attributeFilter: ['class'] });
		}
		var t0 = Date.now();
		var timer = setInterval(function () {
			if (window.g) {
				clearInterval(timer);
				var hide = document.getElementById('fallback');
				if (hide && !hide.classList.contains('fallback-2d-on')) {
					hide.classList.remove('visible');
					hide.setAttribute('aria-hidden', 'true');
				}
				return;
			}
			if (shouldStart()) {
				clearInterval(timer);
				boot();
				return;
			}
			if (Date.now() - t0 > 2500) {
				// WebGPU 有 API 但迟迟没有 window.g：先上 2D，别让人对着空屏等 8 秒
				clearInterval(timer);
				showUnavailableHint();
				boot();
			}
		}, 80);
	}

	if (document.readyState === 'loading') {
		document.addEventListener('DOMContentLoaded', watch);
	} else {
		watch();
	}
})();
