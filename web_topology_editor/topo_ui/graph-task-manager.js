/**
 * 拓扑页「计算任务」管理窗口：
 *  - 汇总后台计算任务：优化调度（/api/opt-milp/job）、稀疏调度（/api/opt-schedule/job）、
 *    边界重建进度（/api/opt-milp/reconstruct-progress）；
 *  - 运行中的任务可取消；完成/失败任务保留在本地历史（localStorage），可复制结果文件、清空记录；
 *  - 打开窗口时每 2s 轮询，关闭后停止。
 */
(function ocisTaskManager() {
	'use strict';

	var HISTORY_KEY = 'ocisTaskHistory';
	var MAX_HISTORY = 40;
	var state = { dlg: null, open: false, timer: 0, history: null, lastError: '' };

	function caseName() {
		try {
			return String(new URLSearchParams(location.search).get('data') || window.__ocisCurrentCaseName || '').trim();
		} catch (e) { return String(window.__ocisCurrentCaseName || '').trim(); }
	}
	function $(sel) { return window.jQuery ? window.jQuery(sel) : null; }
	function el(tag, cls, text) {
		var d = document.createElement(tag);
		if (cls) d.className = cls;
		if (text != null) d.textContent = text;
		return d;
	}
	function loadHistory() {
		if (state.history) return state.history;
		try { state.history = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]') || []; } catch (e) { state.history = []; }
		if (!Array.isArray(state.history)) state.history = [];
		return state.history;
	}
	function saveHistory() {
		try { localStorage.setItem(HISTORY_KEY, JSON.stringify((state.history || []).slice(0, MAX_HISTORY))); } catch (e) { /* ignore */ }
	}
	function fmtTime(iso) {
		if (!iso) return '—';
		var s = String(iso).replace('T', ' ');
		return s.length >= 19 ? s.slice(0, 19) : s;
	}
	function fmtDur(ms) {
		if (ms == null || !isFinite(ms)) return '—';
		var sec = Math.round(ms / 1000);
		if (sec < 60) return sec + 's';
		var m = Math.floor(sec / 60), s = sec % 60;
		if (m < 60) return m + 'm' + (s ? ' ' + s + 's' : '');
		var h = Math.floor(m / 60);
		return h + 'h' + (m % 60 ? ' ' + (m % 60) + 'm' : '');
	}
	var TYPE_LABEL = { milp: '优化调度', schedule: '稀疏调度', recon: '边界重建' };
	var STATUS_LABEL = { running: '运行中', queued: '排队中', completed: '已完成', failed: '失败', cancelled: '已取消', error: '失败' };

	function cancelTask(rec) {
		var c = rec.case || caseName();
		var url, body;
		if (rec.type === 'milp') {
			url = '/api/opt-milp/cancel';
			body = { case: c, id: rec.id };
		} else if (rec.type === 'schedule') {
			url = '/api/opt-schedule/cancel';
			body = { case: c, id: rec.id };
		} else {
			return Promise.resolve({ ok: false, error: '该任务类型不支持取消' });
		}
		return fetch(url, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body)
		}).then(function (r) { return r.json().then(function (d) { if (!r.ok || d.ok === false) throw new Error((d && d.error) || ('HTTP ' + r.status)); return d; }); });
	}

	function copyText(text) {
		if (!text) return;
		try {
			if (navigator.clipboard && navigator.clipboard.writeText) {
				navigator.clipboard.writeText(text);
				return;
			}
		} catch (e) { /* ignore */ }
		var ta = document.createElement('textarea');
		ta.value = text;
		document.body.appendChild(ta);
		ta.select();
		try { document.execCommand('copy'); } catch (e2) { /* ignore */ }
		ta.remove();
	}

	function upsertHistory(rec) {
		var h = loadHistory();
		var key = rec.type + ':' + (rec.id || rec.key || '');
		var found = null;
		for (var i = 0; i < h.length; ++i) {
			if (h[i].key === key) { found = h[i]; break; }
		}
		if (!found) { found = { key: key }; h.unshift(found); }
		Object.assign(found, rec, { key: key, updatedAt: new Date().toISOString() });
		// completed/failed/cancelled 时补 finishedAt
		if ((rec.status === 'completed' || rec.status === 'failed' || rec.status === 'cancelled') && !found.finishedAt) {
			found.finishedAt = new Date().toISOString();
		}
		while (h.length > MAX_HISTORY) h.pop();
		saveHistory();
		return found;
	}

	function collectTaskFromMilp(job) {
		if (!job || !job.id) return null;
		return {
			type: 'milp',
			id: job.id,
			case: job.case || '',
			status: job.status || 'running',
			detail: (job.algorithm ? '算法 ' + job.algorithm : '') + (job.solverType != null ? ' · solver ' + job.solverType : ''),
			startedAt: job.startedAt || '',
			finishedAt: job.finishedAt || (job.status === 'running' ? '' : ''),
			file: job.file || '',
			files: job.files || [],
			error: job.error || '',
			elapsedMs: job.elapsedMs,
			progress: job.progress || null
		};
	}
	function collectTaskFromSchedule(job) {
		if (!job || !job.id) return null;
		return {
			type: 'schedule',
			id: job.id,
			case: job.case || '',
			status: job.status || 'running',
			detail: (job.algorithms && job.algorithms.length ? '算法 ' + job.algorithms.join(' + ') : '') + (job.milpDir ? ' · ' + job.milpDir : ''),
			startedAt: job.startedAt || '',
			finishedAt: job.finishedAt || '',
			file: job.file || '',
			files: job.files || [],
			error: job.error || ''
		};
	}
	function collectRecon(progress) {
		if (!progress) return null;
		var active = !!progress.active;
		var updated = Number(progress.updatedAt) || 0;
		if (!active && !progress.error && !progress.message) return null;
		if (!active && updated && (Date.now() - updated > 30 * 60 * 1000)) return null;
		return {
			type: 'recon',
			id: 'recon',
			key: 'recon:' + (progress.block || 0) + ':' + updated,
			case: caseName(),
			status: active ? 'running' : (progress.error ? 'failed' : 'completed'),
			detail: (progress.blocks ? ('分块 ' + (progress.block || 0) + '/' + progress.blocks) : '') + (progress.message ? ' · ' + progress.message : ''),
			startedAt: '',
			finishedAt: active ? '' : new Date(updated || Date.now()).toISOString(),
			error: progress.error || ''
		};
	}

	function statusChip(status) {
		var s = el('span', 'otm-status otm-st-' + status, STATUS_LABEL[status] || status);
		return s;
	}

	function render() {
		var dlg = state.dlg;
		if (!dlg) return;
		var live = dlg.querySelector('#otmLive');
		var hist = dlg.querySelector('#otmHistory');
		var summary = dlg.querySelector('#otmSummary');
		if (!live || !hist) return;
		var h = loadHistory();
		var running = h.filter(function (r) { return r.status === 'running' || r.status === 'queued'; });
		var finished = h.filter(function (r) { return r.status !== 'running' && r.status !== 'queued'; });
		live.innerHTML = '';
		if (!running.length) {
			live.appendChild(el('div', 'otm-empty', '当前没有运行中的后台任务'));
		} else {
			running.forEach(function (rec) { live.appendChild(taskCard(rec, true)); });
		}
		hist.innerHTML = '';
		if (!finished.length) {
			hist.appendChild(el('div', 'otm-empty', '还没有历史任务'));
		} else {
			finished.slice(0, 20).forEach(function (rec) { hist.appendChild(taskCard(rec, false)); });
		}
		if (summary) {
			var nRun = running.length;
			var nFail = finished.filter(function (r) { return r.status === 'failed'; }).length;
			summary.textContent = '运行中 ' + nRun + ' · 历史 ' + finished.length + ' · 失败 ' + nFail;
		}
	}

	function taskCard(rec, isLive) {
		var card = el('div', 'otm-card otm-' + rec.type);
		var head = el('div', 'otm-head');
		head.appendChild(el('span', 'otm-type', TYPE_LABEL[rec.type] || rec.type));
		head.appendChild(statusChip(rec.status));
		if (rec.case) head.appendChild(el('span', 'otm-case', rec.case));
		card.appendChild(head);
		if (rec.detail) card.appendChild(el('div', 'otm-detail', rec.detail));
		var meta = el('div', 'otm-meta');
		if (rec.startedAt) meta.appendChild(el('span', '', '开始 ' + fmtTime(rec.startedAt)));
		if (rec.finishedAt) meta.appendChild(el('span', '', '结束 ' + fmtTime(rec.finishedAt)));
		if (rec.elapsedMs != null) meta.appendChild(el('span', '', '耗时 ' + fmtDur(rec.elapsedMs)));
		if (rec.progress && rec.progress.iter != null && rec.progress.maxIter != null) meta.appendChild(el('span', '', '迭代 ' + rec.progress.iter + '/' + rec.progress.maxIter));
		card.appendChild(meta);
		if (rec.error) {
			var err = el('div', 'otm-error', rec.error);
			err.title = rec.error;
			card.appendChild(err);
		}
		if (rec.file) {
			var fileRow = el('div', 'otm-file');
			fileRow.appendChild(el('span', 'otm-file-label', '结果'));
			var fn = el('span', 'otm-file-name', String(rec.file).replace(/^.*[\\/]/, ''));
			fn.title = rec.file;
			fileRow.appendChild(fn);
			var copy = el('button', 'otm-mini', '复制路径');
			copy.type = 'button';
			copy.addEventListener('click', function () { copyText(rec.file); });
			fileRow.appendChild(copy);
			card.appendChild(fileRow);
		}
		var actions = el('div', 'otm-actions');
		if (isLive && (rec.status === 'running' || rec.status === 'queued') && (rec.type === 'milp' || rec.type === 'schedule')) {
			var cbtn = el('button', 'otm-btn otm-cancel', '取消任务');
			cbtn.type = 'button';
			cbtn.addEventListener('click', function () {
				cbtn.disabled = true;
				cancelTask(rec).then(function () { cbtn.textContent = '已取消'; poll(); }).catch(function (err) {
					cbtn.disabled = false;
					cbtn.textContent = '取消失败：' + (err && err.message ? err.message : err);
				});
			});
			actions.appendChild(cbtn);
		}
		if (!isLive) {
			var del = el('button', 'otm-mini', '删除记录');
			del.type = 'button';
			del.addEventListener('click', function () {
				var h = loadHistory();
				state.history = h.filter(function (x) { return x.key !== rec.key; });
				saveHistory();
				render();
			});
			actions.appendChild(del);
		}
		if (actions.children.length) card.appendChild(actions);
		return card;
	}

	function fetchJson(url) {
		return fetch(url, { cache: 'no-store' }).then(function (r) { return r.json(); });
	}
	function poll() {
		if (!state.open || !state.dlg) return;
		var c = caseName();
		Promise.all([
			fetchJson('/api/opt-milp/job?case=' + encodeURIComponent(c)).catch(function () { return null; }),
			fetchJson('/api/opt-schedule/job?case=' + encodeURIComponent(c)).catch(function () { return null; }),
			fetchJson('/api/opt-milp/reconstruct-progress').catch(function () { return null; })
		]).then(function (arr) {
			var milp = arr[0] && arr[0].job;
			var sch = arr[1] && arr[1].job;
			var recon = arr[2] && arr[2].progress;
			var recs = [];
			var m = collectTaskFromMilp(milp); if (m) recs.push(m);
			var s = collectTaskFromSchedule(sch); if (s) recs.push(s);
			recs.forEach(function (rec) { upsertHistory(rec); });
			var rc = collectRecon(recon);
			render();
			// 重建进度是实时进度条，不写入历史；单独在顶部显示
			var reconBox = state.dlg.querySelector('#otmRecon');
			if (reconBox) {
				reconBox.innerHTML = '';
				if (rc && rc.status === 'running') {
					reconBox.appendChild(statusChip('running'));
					reconBox.appendChild(el('span', '', ' 边界重建 ' + (rc.detail || '')));
				}
			}
			state.lastError = '';
		}).catch(function (err) {
			state.lastError = String(err && err.message ? err.message : err);
			render();
		});
	}

	function ensureDlg() {
		if (state.dlg && document.body.contains(state.dlg)) return state.dlg;
		var d = document.createElement('div');
		d.id = 'ocisTaskMgrDlg';
		d.className = 'otm-dlg';
		d.innerHTML = '' +
			'<div class="otm-toolbar">' +
			'<button type="button" class="otm-btn" id="otmRefresh">刷新</button>' +
			'<button type="button" class="otm-btn otm-clear" id="otmClear">清除历史</button>' +
			'<span class="otm-summary" id="otmSummary">—</span>' +
			'</div>' +
			'<div class="otm-recon" id="otmRecon"></div>' +
			'<div class="otm-section-title">运行中</div>' +
			'<div class="otm-list" id="otmLive"></div>' +
			'<div class="otm-section-title">最近任务</div>' +
			'<div class="otm-list" id="otmHistory"></div>' +
			'<div class="otm-hint">任务来自后台：优化调度（MILP）、稀疏调度、边界重建进度。关闭窗口后停止轮询。</div>';
		document.body.appendChild(d);
		state.dlg = d;
		d.querySelector('#otmRefresh').addEventListener('click', poll);
		d.querySelector('#otmClear').addEventListener('click', function () {
			state.history = [];
			saveHistory();
			render();
		});
		injectStyle();
		if (window.jQuery && window.jQuery(d).dialog) {
			window.jQuery(d).dialog({
				title: '计算任务管理',
				width: Math.min(660, window.innerWidth - 40),
				height: 'auto',
				maxHeight: Math.max(360, window.innerHeight - 90),
				modal: false,
				resizable: true,
				closeText: '关闭',
				classes: { 'ui-dialog': 'otm-window' },
				close: function () { state.open = false; if (state.timer) { clearInterval(state.timer); state.timer = 0; } }
			});
		}
		return d;
	}

	function injectStyle() {
		if (document.getElementById('otmStyle')) return;
		var st = document.createElement('style');
		st.id = 'otmStyle';
		st.textContent = [
			'#ocisTaskMgrDlg{font:12px/1.5 "Source Sans 3","Microsoft YaHei",sans-serif}',
			'#ocisTaskMgrDlg .otm-toolbar{display:flex;align-items:center;gap:8px;padding:2px 0 8px;border-bottom:1px solid rgba(120,120,140,.22);margin-bottom:8px}',
			'#ocisTaskMgrDlg .otm-btn{padding:3px 12px;border-radius:999px;border:1px solid rgba(91,77,184,.5);background:transparent;color:inherit;cursor:pointer;font-size:11.5px}',
			'#ocisTaskMgrDlg .otm-btn:hover{background:rgba(91,77,184,.14)}',
			'#ocisTaskMgrDlg .otm-clear{border-color:rgba(220,38,38,.4);color:#b42318}',
			'body.dark #ocisTaskMgrDlg .otm-clear{color:#fca5a5}',
			'#ocisTaskMgrDlg .otm-summary{margin-left:auto;color:#8b8b98;font-size:11px}',
			'#ocisTaskMgrDlg .otm-recon{min-height:0}',
			'#ocisTaskMgrDlg .otm-recon:not(:empty){padding:6px 8px;margin-bottom:8px;border-radius:8px;background:rgba(129,140,248,.12);display:flex;align-items:center;gap:6px;font-size:11.5px}',
			'#ocisTaskMgrDlg .otm-section-title{font-weight:650;color:#8b8b98;font-size:11px;letter-spacing:.04em;margin:8px 0 4px}',
			'#ocisTaskMgrDlg .otm-list{display:flex;flex-direction:column;gap:6px;max-height:38vh;overflow:auto}',
			'#ocisTaskMgrDlg .otm-card{border:1px solid rgba(120,120,140,.28);border-radius:10px;padding:7px 10px;background:rgba(120,120,140,.04)}',
			'#ocisTaskMgrDlg .otm-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
			'#ocisTaskMgrDlg .otm-type{font-weight:650}',
			'#ocisTaskMgrDlg .otm-case{color:#8b8b98;font-size:11px}',
			'#ocisTaskMgrDlg .otm-detail{color:#6b7280;font-size:11px;margin-top:2px}',
			'body.dark #ocisTaskMgrDlg .otm-detail{color:#9aa3b8}',
			'#ocisTaskMgrDlg .otm-meta{display:flex;gap:10px;flex-wrap:wrap;color:#8b8b98;font-size:11px;margin-top:2px}',
			'#ocisTaskMgrDlg .otm-error{margin-top:3px;color:#b42318;font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
			'body.dark #ocisTaskMgrDlg .otm-error{color:#fca5a5}',
			'#ocisTaskMgrDlg .otm-file{display:flex;align-items:center;gap:6px;margin-top:3px;font-size:11px;color:#5b4db8;min-width:0}',
			'#ocisTaskMgrDlg .otm-file-label{color:#8b8b98}',
			'#ocisTaskMgrDlg .otm-file-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:300px}',
			'#ocisTaskMgrDlg .otm-actions{display:flex;gap:6px;margin-top:5px}',
			'#ocisTaskMgrDlg .otm-mini{padding:2px 8px;border-radius:999px;border:1px solid rgba(120,120,140,.35);background:transparent;color:inherit;cursor:pointer;font-size:11px}',
			'#ocisTaskMgrDlg .otm-cancel{border-color:rgba(220,38,38,.45);color:#b42318}',
			'#ocisTaskMgrDlg .otm-status{padding:0 7px;border-radius:999px;font-size:10.5px;font-weight:600}',
			'#ocisTaskMgrDlg .otm-st-running{background:rgba(34,197,94,.16);color:#15803d}',
			'#ocisTaskMgrDlg .otm-st-queued{background:rgba(234,179,8,.18);color:#a16207}',
			'#ocisTaskMgrDlg .otm-st-completed{background:rgba(34,197,94,.1);color:#15803d}',
			'#ocisTaskMgrDlg .otm-st-failed,#ocisTaskMgrDlg .otm-st-error{background:rgba(239,68,68,.14);color:#b91c1c}',
			'#ocisTaskMgrDlg .otm-st-cancelled{background:rgba(148,163,184,.2);color:#475569}',
			'body.dark #ocisTaskMgrDlg .otm-st-running,body.dark #ocisTaskMgrDlg .otm-st-completed{color:#86efac}',
			'body.dark #ocisTaskMgrDlg .otm-st-queued{color:#fde047}',
			'body.dark #ocisTaskMgrDlg .otm-st-failed,body.dark #ocisTaskMgrDlg .otm-st-error{color:#fca5a5}',
			'body.dark #ocisTaskMgrDlg .otm-st-cancelled{color:#cbd5e1}',
			'#ocisTaskMgrDlg .otm-empty{color:#8b8b98;font-size:11.5px;padding:8px 4px}',
			'#ocisTaskMgrDlg .otm-hint{margin-top:8px;color:#8b8b98;font-size:10.5px}'
		].join('\n');
		document.head.appendChild(st);
	}

	function ensureButton() {
		var host = document.getElementById('ocisTopoSide');
		if (!host) {
			host = document.createElement('div');
			host.id = 'ocisTopoSide';
			host.className = 'ocis-topo-side';
			document.body.appendChild(host);
		}
		var btn = document.getElementById('ocisTaskMgrBtn');
		if (!btn) {
			btn = document.createElement('button');
			btn.type = 'button';
			btn.id = 'ocisTaskMgrBtn';
			btn.textContent = '计算任务';
			btn.title = '管理后台计算任务：优化调度 / 稀疏调度 / 边界重建';
		}
		btn.className = 'ocis-min-supply-chip ocis-layer-btn';
		if (btn.parentElement !== host) host.appendChild(btn);
		btn.addEventListener('click', open);
	}

	function open() {
		var d = ensureDlg();
		state.open = true;
		if (window.jQuery && window.jQuery(d).dialog) {
			window.jQuery(d).dialog('open');
		} else {
			d.style.display = 'block';
		}
		poll();
		if (state.timer) clearInterval(state.timer);
		state.timer = setInterval(poll, 2000);
	}

	window.OcisTaskManager = { open: open, poll: poll };

	function boot() {
		ensureButton();
	}
	if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
	else boot();
})();
