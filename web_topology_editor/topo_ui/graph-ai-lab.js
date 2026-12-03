/**
 * 灌区水网调度 agent 面板：内嵌本项目专用的独立 DSH 实例（默认 :3090）。
 *
 * - 地址来自 GET /api/ocis-dsh（服务端读 .dsh-ocis/token.txt，按访问来源给 LAN/Tailscale/本机地址）
 * - 实例没跑时可在窗口内点「拉起」（POST /api/ocis-dsh/start，服务端 spawn start.ps1，前端轮询等就绪），
 *   也可勾选「自动拉起」让面板打开时自动拉起
 * - 用 iframe 打开；DSH Web 不发送 X-Frame-Options，可被嵌
 * - 能力条内联在标题行，减少纵向空白；iframe 铺满剩余高度
 */
(function ocisAiLab() {
	'use strict';

	var DIALOG_ID = 'ocisAiLabDlg';
	var FRAME_ID = 'ocisAiLabFrame';
	var BG = '#0f172a';
	var AUTO_KEY = 'ocisAiLab.autoStart';
	var POLL_MS = 2000;
	var MAX_WAIT_MS = 180000;
	var EARLY_FAIL_MS = 4000;
	/** describe 读不到时的兜底命令 / 日志路径（与 server/libs/ocisDshLauncher.js 的 START_CMD / LOG_REL 一致）。 */
	var FALLBACK_START = 'powershell -ExecutionPolicy Bypass -File tools\\dsh-ocis\\start.ps1';
	var FALLBACK_LOG = '.dsh-ocis/web-start.log';

	/** 本次 open 是否已经自动尝试过拉起（每次 open 重置，失败后不无限自动重试）。 */
	var autoTriedThisOpen = false;
	/** dialog 是否已关闭（jQuery UI close 回调置位；轮询据此静默退出，不再改 UI）。 */
	var dlgClosed = false;
	/** 轮询代次：open/close/刷新都会 +1，旧轮询发现代次变了就静默退出。 */
	var waitSeq = 0;
	/** 最近一次 GET/POST 拿到的 describe 结果，用于失败提示里的手工命令 / 日志 / lastError 兜底。 */
	var lastInfo = null;

	/** 能力目录：点一下把推荐提示词复制到剪贴板（iframe 跨源，无法直接注入 DSH 输入框）。 */
	var CAPS = [
		{
			label: '水动力仿真',
			prompt: '用 ocis_capabilities 看我有哪些接口，然后在 htyj 案例上跑一次水动力仿真：开案例 → 建 run → 输出若干断面的水位过程，并说明用了哪些接口。'
		},
		{
			label: '优化调度',
			prompt: '对 htyj 案例做一次优化调度试验：先看 /api/opt-milp/algorithms，选一个可跑算法，用合理的时间窗跑一次，读 /api/opt-milp/job 的结果，汇报目标值、需水满足率和产物文件。'
		},
		{
			label: 'PID 闭环',
			prompt: '读 skills/canal-mpc-closed-loop/SKILL.md 与 skills/ph-case-reconstruction/SKILL.md，说明本项目的 PID 预热（块首丢 12–24 h）、Kp 四级平台判定和 13×720 h 块评估流程；然后给出在 ph_2025 上做一轮全年参数评估的执行计划（预热时长、并发、预计耗时、判据），先不要开跑。'
		},
		{
			label: '边界重建',
			prompt: '读 tools/ocismilpnet-mac-win/skills/ocis-coupled-reconstruction/SKILL.md，说明开度模式分水/补水联合重建的适用条件；然后用 tools/gate_boundary_reconstruction.py 做配置检查（check），汇报需要哪些输入、当前案例还缺什么。'
		},
		{
			label: '数据同化 / 率定',
			prompt: '先用 ocis_obs_quality 看 htyj 的实测覆盖，挑出 A 级节点；再用 /api/obs-quality/series 拉 2–3 个站的过程线，说明它们能不能用于率定，以及还缺什么。'
		},
		{
			label: '实测数据',
			prompt: '列出 htyj 观测库里有哪些实测：站点数、时间范围、流量/水位覆盖，并指出哪些模型节制闸没有对应实测。'
		}
	];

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

	function ensureButton() {
		var btn = document.getElementById('ocisAiLabBtn');
		if (!btn) {
			btn = document.createElement('button');
			btn.type = 'button';
			btn.id = 'ocisAiLabBtn';
			btn.title = '打开本项目的灌区水网调度 agent（独立 DSH：调模型接口 / 取数 / 编排试验）';
			btn.textContent = '灌区水网调度agent';
		}
		btn.className = 'ocis-min-supply-chip ocis-layer-btn';
		var host = sideHost();
		if (btn.parentElement !== host) host.appendChild(btn);
	}

	function copyText(text) {
		try {
			if (navigator.clipboard && navigator.clipboard.writeText) return navigator.clipboard.writeText(text);
		} catch (e) { /* fall through */ }
		try {
			var ta = document.createElement('textarea');
			ta.value = text;
			ta.style.position = 'fixed';
			ta.style.opacity = '0';
			document.body.appendChild(ta);
			ta.select();
			document.execCommand('copy');
			ta.remove();
			return Promise.resolve();
		} catch (e) { return Promise.reject(e); }
	}

	function renderCaps(dlg) {
		var box = dlg.querySelector('#ocisAiLabCaps');
		if (!box) return;
		CAPS.forEach(function (cap) {
			var b = document.createElement('button');
			b.type = 'button';
			b.textContent = cap.label;
			b.className = 'ocis-min-supply-chip ocis-layer-btn';
			b.style.cssText = 'padding:1px 8px;font-size:11px;line-height:1.7;cursor:pointer;flex:0 0 auto';
			b.title = '复制提示词，粘到下方 DSH 输入框';
			b.addEventListener('click', function () {
				copyText(cap.prompt).then(function () {
					setState('已复制「' + cap.label + '」提示词，粘到 DSH 输入框即可', false);
				}, function () {
					setState('浏览器不允许自动复制，请在弹窗里 Ctrl+C', false);
					window.prompt('复制下面的提示词，粘到 DSH 输入框：', cap.prompt);
				});
			});
			box.appendChild(b);
		});
		var open = document.createElement('button');
		open.type = 'button';
		open.textContent = '新窗口';
		open.className = 'ocis-min-supply-chip ocis-layer-btn';
		open.style.cssText = 'padding:1px 8px;font-size:11px;line-height:1.7;cursor:pointer;flex:0 0 auto';
		open.title = '在新标签页打开同一个 agent 实例';
		open.addEventListener('click', function () {
			fetch('/api/ocis-dsh?_=' + Date.now()).then(function (r) { return r.json(); }).then(function (info) {
				if (info && info.url) window.open(info.url, '_blank');
			});
		});
		box.appendChild(open);
	}

	function ensureStyle() {
		if (document.getElementById('ocisAiLabStyle')) return;
		var st = document.createElement('style');
		st.id = 'ocisAiLabStyle';
		st.textContent = '' +
			'#' + DIALOG_ID + '{display:flex;flex-direction:column;gap:0;height:100%;}' +
			'#' + DIALOG_ID + ' .ocis-ai-lab-bar{display:flex;align-items:center;gap:6px;padding:2px 6px;' +
			'font:11px/1.7 "Source Sans 3","Microsoft YaHei",sans-serif;border-bottom:1px solid rgba(16,18,28,.10);}' +
			'#' + DIALOG_ID + ' .ocis-ai-lab-caps{display:flex;flex-wrap:wrap;gap:4px;flex:1;min-width:0;' +
			'overflow:hidden;max-height:46px;}' +
			'#' + DIALOG_ID + ' #ocisAiLabState{color:#8b8b98;max-width:34%;overflow:hidden;' +
			'text-overflow:ellipsis;white-space:nowrap;flex:0 1 auto;}' +
			'#' + DIALOG_ID + ' #ocisAiLabStart[disabled]{opacity:.45;cursor:default;}' +
			'#' + DIALOG_ID + ' #ocisAiLabBody{flex:1;min-height:0;display:flex;background:' + BG + ';}' +
			'#' + DIALOG_ID + ' #' + FRAME_ID + '{flex:1;width:100%;height:100%;border:0;display:block;background:' + BG + ';}' +
			'.ocis-ai-lab-dialog .ui-dialog-content{padding:0 !important;overflow:hidden !important;}' +
			'.ocis-ai-lab-dialog .ui-dialog-buttonpane{margin-top:0 !important;padding:2px 6px !important;}' +
			'.ocis-ai-lab-dialog .ui-dialog-titlebar{padding:4px 8px !important;}';
		document.head.appendChild(st);
	}

	function readAutoPref() {
		try {
			var v = window.localStorage ? window.localStorage.getItem(AUTO_KEY) : null;
			return v === null || v === undefined ? true : v !== '0';
		} catch (e) { return true; }
	}

	function writeAutoPref(on) {
		try {
			if (window.localStorage) window.localStorage.setItem(AUTO_KEY, on ? '1' : '0');
		} catch (e) { /* ignore */ }
	}

	function ensureDlg() {
		if (document.getElementById(DIALOG_ID)) return;
		ensureStyle();
		var dlg = document.createElement('div');
		dlg.id = DIALOG_ID;
		dlg.innerHTML = '' +
			'<div class="ocis-ai-lab-bar">' +
			'<span id="ocisAiLabState"></span>' +
			'<span class="ocis-ai-lab-caps" id="ocisAiLabCaps"></span>' +
			'<label style="display:flex;align-items:center;gap:4px;flex:0 0 auto">' +
			'<input type="checkbox" id="ocisAiLabAuto">自动拉起</label>' +
			'<button type="button" id="ocisAiLabStart" class="ocis-min-supply-chip" ' +
			'style="padding:1px 8px;font-size:11px;line-height:1.7;cursor:pointer;flex:0 0 auto">拉起</button>' +
			'<button type="button" id="ocisAiLabReload" class="ocis-min-supply-chip" ' +
			'style="padding:1px 8px;font-size:11px;line-height:1.7;cursor:pointer;flex:0 0 auto">刷新</button>' +
			'</div>' +
			'<div id="ocisAiLabBody"></div>';
		document.body.appendChild(dlg);

		var autoEl = dlg.querySelector('#ocisAiLabAuto');
		autoEl.title = '打开面板时若实例未启动则自动拉起';
		autoEl.checked = readAutoPref();
		writeAutoPref(autoEl.checked);
		autoEl.addEventListener('change', function () { writeAutoPref(autoEl.checked); });

		dlg.querySelector('#ocisAiLabStart').addEventListener('click', function () { start(); });
		dlg.querySelector('#ocisAiLabReload').addEventListener('click', function () { load(); });
		renderCaps(dlg);

		if (typeof jQuery === 'undefined') return;
		jQuery(dlg).dialog({
			title: '灌区水网调度agent（独立 DSH）',
			classes: { 'ui-dialog': 'ocis-ai-lab-dialog' },
			width: Math.min(1400, window.innerWidth - 40),
			height: Math.min(900, window.innerHeight - 40),
			minWidth: 720,
			minHeight: 420,
			modal: false,
			autoOpen: false,
			position: { my: 'center center', at: 'center center', of: window, collision: 'fit' },
			closeOnEscape: true,
			buttons: [],
			close: function () {
				dlgClosed = true;
				waitSeq++;
				setStartBusy(false);
			}
		});
	}

	function setState(text, bad) {
		var el = document.getElementById('ocisAiLabState');
		if (!el) return;
		el.textContent = text || '';
		el.title = text || '';
		el.style.color = bad ? '#e06c75' : '#8b8b98';
	}

	function setStartBusy(busy) {
		var btn = document.getElementById('ocisAiLabStart');
		if (!btn) return;
		btn.disabled = !!busy;
		if (busy) btn.setAttribute('aria-busy', 'true');
		else btn.removeAttribute('aria-busy');
	}

	function escapeHtml(text) {
		return String(text === null || text === undefined ? '' : text).replace(/[&<>"']/g, function (ch) {
			if (ch === '&') return '&amp;';
			if (ch === '<') return '&lt;';
			if (ch === '>') return '&gt;';
			if (ch === '"') return '&quot;';
			return '&#39;';
		});
	}

	function mountFrame(url) {
		var body = document.getElementById('ocisAiLabBody');
		if (!body) return null;
		var frame = document.getElementById(FRAME_ID);
		if (!frame) {
			body.innerHTML = '';
			frame = document.createElement('iframe');
			frame.id = FRAME_ID;
			frame.setAttribute('allow', 'clipboard-write');
			body.appendChild(frame);
		}
		if (url && frame.src !== url) frame.src = url;
		return frame;
	}

	/** 深色底提示区；文本一律按纯文本渲染（接口字符串不做 HTML 注入）。 */
	function showHint(text) {
		var body = document.getElementById('ocisAiLabBody');
		if (!body) return;
		body.innerHTML = '<div style="flex:1;display:flex;align-items:center;justify-content:center;' +
			'padding:16px;color:#cbd5e1;font:13px/1.7 "Source Sans 3","Microsoft YaHei",sans-serif;' +
			'background:' + BG + ';white-space:pre-wrap;text-align:left">' + escapeHtml(text) + '</div>';
	}

	/** 实例没就绪时的兜底提示：窗口内拉起说明 + 手工命令 + 日志 + 上次失败原因。 */
	function showDownHint(info) {
		info = info || {};
		var fallback = lastInfo || {};
		var startCmd = info.start || fallback.start || FALLBACK_START;
		var logPath = info.log || fallback.log || FALLBACK_LOG;
		var lastError = info.lastError || fallback.lastError || '';
		var lines = [];
		lines.push('独立的 DSH 实例还没跑。');
		lines.push('');
		lines.push('点顶部「拉起」在窗口内启动（首次约 30–60 s），或勾选「自动拉起」下次打开自动启动。');
		if (startCmd) {
			lines.push('');
			lines.push('手工命令：');
			lines.push('  ' + startCmd);
		}
		if (logPath) {
			lines.push('');
			lines.push('日志：' + logPath);
		}
		if (lastError) {
			lines.push('');
			lines.push('上次拉起失败：' + lastError);
		}
		showHint(lines.join('\n'));
	}

	/** 已连接：状态文字 + 内嵌 iframe；顺便恢复「拉起」按钮。 */
	function mountConnected(info) {
		if (!info) return null;
		setState('已连接 · 端口 ' + info.port + ' · ' + (info.access || 'local'), false);
		var frame = mountFrame(info.url);
		if (frame && frame.title !== 'dsh-agent') frame.title = 'dsh-agent';
		setStartBusy(false);
		return frame;
	}

	function dlgAlive() {
		if (dlgClosed) return false;
		return !!document.getElementById(DIALOG_ID);
	}

	function sleep(ms) {
		return new Promise(function (resolve) { setTimeout(resolve, ms); });
	}

	/** GET /api/ocis-dsh：HTTP 失败 / JSON 解析失败都 reject，由调用方转成红色报错。 */
	function fetchDescribe() {
		return fetch('/api/ocis-dsh?_=' + Date.now()).then(function (r) {
			if (!r.ok) throw new Error('HTTP ' + r.status);
			return r.json();
		});
	}

	/**
	 * 轮询等实例就绪（默认最多 180 s，每 2 s 一次 GET）。
	 * - up → 直接内嵌 iframe，返回 true
	 * - !starting && lastError 且已过约 4 s → 提前失败（服务端已判定拉起失败）
	 * - 超时 → 失败提示 + 手工命令
	 * - dialog 关闭 / 有更新的轮询代次 → 静默退出，不再改 UI
	 */
	function waitForUp(maxMs) {
		maxMs = maxMs || MAX_WAIT_MS;
		var seq = ++waitSeq;
		var t0 = Date.now();
		var finished = false;
		setStartBusy(true);
		setState('正在拉起（0s）…', false);

		function stop(ok) {
			if (finished) return ok;
			finished = true;
			if (seq === waitSeq) setStartBusy(false);
			return ok;
		}

		function fail(msg, info) {
			setState(msg, true);
			showDownHint(info || lastInfo);
			return stop(false);
		}

		function nextTick() {
			return sleep(POLL_MS).then(function () {
				if (!dlgAlive() || seq !== waitSeq) return stop(false);
				return tick();
			});
		}

		function tick() {
			if (!dlgAlive() || seq !== waitSeq) return Promise.resolve(stop(false));
			var elapsed = Date.now() - t0;
			if (elapsed > maxMs) {
				return Promise.resolve(fail('拉起超时（' + Math.round(maxMs / 1000) + ' s）', lastInfo));
			}
			setState('正在拉起（' + Math.round(elapsed / 1000) + 's）…', false);
			return fetchDescribe().then(function (info) {
				if (!dlgAlive() || seq !== waitSeq) return stop(false);
				if (!info || !info.ok) return nextTick();
				lastInfo = info;
				if (info.up) {
					mountConnected(info);
					return stop(true);
				}
				if (!info.starting && info.lastError && Date.now() - t0 >= EARLY_FAIL_MS) {
					return fail('拉起失败：' + info.lastError, info);
				}
				return nextTick();
			}, function () {
				// 单次探测失败（网络抖动 / 服务重启中）先重试，直到超时
				return nextTick();
			});
		}

		return tick();
	}

	/**
	 * 拉起实例：POST /api/ocis-dsh/start（必须带 X-OCIS-DSH: start）。
	 * 成功（started / alreadyStarting / 已 up）后进入 waitForUp；失败显示服务端 error + 手工命令兜底。
	 */
	function start() {
		if (!dlgAlive()) return Promise.resolve(false);
		autoTriedThisOpen = true;
		setStartBusy(true);
		setState('正在拉起实例…', false);
		return fetch('/api/ocis-dsh/start', {
			method: 'POST',
			headers: { 'X-OCIS-DSH': 'start' },
			cache: 'no-store'
		}).then(function (r) {
			return r.text().then(function (text) {
				var data = null;
				try { data = JSON.parse(text); } catch (e) { data = null; }
				return { status: r.status, ok: r.ok, data: data };
			});
		}).then(function (res) {
			if (!dlgAlive()) { setStartBusy(false); return false; }
			var info = res.data || {};
			if (!res.ok || !info.ok) {
				var reason = info.error || ('拉起请求失败（HTTP ' + res.status + '）');
				setState(reason, true);
				showDownHint(info);
				setStartBusy(false);
				return false;
			}
			lastInfo = info;
			if (info.up) {
				mountConnected(info);
				return true;
			}
			if (info.started || info.alreadyStarting || info.starting) {
				return waitForUp(MAX_WAIT_MS);
			}
			setState('拉起请求未被接受', true);
			showDownHint(info);
			setStartBusy(false);
			return false;
		}).catch(function (err) {
			if (!dlgAlive()) { setStartBusy(false); return false; }
			setState((err && err.message) || '拉起失败', true);
			showDownHint(null);
			setStartBusy(false);
			return false;
		});
	}

	function load() {
		waitSeq++;
		setState('检查 agent 实例…', false);
		return fetchDescribe()
			.then(function (info) {
				if (!dlgAlive()) return;
				if (!info || !info.ok) throw new Error('接口失败');
				lastInfo = info;
				if (info.up) {
					mountConnected(info);
					return info;
				}
				if (info.starting) {
					setState('实例正在拉起…', false);
					return waitForUp(MAX_WAIT_MS);
				}
				var autoEl = document.getElementById('ocisAiLabAuto');
				var autoOn = autoEl ? !!autoEl.checked : readAutoPref();
				if (autoOn && !autoTriedThisOpen) {
					// 本次 open 只自动尝试一次，失败后交给用户点「拉起」
					return start();
				}
				setState('实例未启动（端口 ' + info.port + '）', true);
				showDownHint(info);
				setStartBusy(false);
				return info;
			})
			.catch(function (err) {
				if (!dlgAlive()) return;
				setState((err && err.message) || '读取失败', true);
				showHint('读取 /api/ocis-dsh 失败：' + ((err && err.message) || ''));
				setStartBusy(false);
			});
	}

	function open() {
		ensureDlg();
		if (typeof jQuery === 'undefined') return;
		autoTriedThisOpen = false;
		dlgClosed = false;
		waitSeq++;
		setStartBusy(false);
		jQuery('#' + DIALOG_ID).dialog('open');
		load();
	}

	function boot() {
		ensureButton();
		document.addEventListener('click', function (ev) {
			var t = ev.target;
			if (!t || !t.closest || !t.closest('#ocisAiLabBtn')) return;
			ev.preventDefault();
			if (window.OcisSidePop) {
				window.OcisSidePop.toggle('#' + DIALOG_ID, 'ocisAiLabBtn', open);
				return;
			}
			open();
		});
	}

	window.OcisAiLab = {
		open: open,
		reload: function () { return load(); },
		start: function () { return start(); }
	};

	if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
	else boot();
})();
