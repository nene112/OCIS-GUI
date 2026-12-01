/**
 * 拓扑页「调度计算」只打开三维界面的「优化调度」窗口（js/nvOptMilp.js）。
 * 对话框 HTML 由 /topo 从 gouqu1.html 的 OPT_MILP_DIALOGS 标记注入，不再自建面板。
 */
(function ocisOptSchedule() {
	'use strict';

	function caseFromUrl() {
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

	function ensureButton() {
		var btn = document.getElementById('ocisOptScheduleBtn');
		if (!btn) {
			btn = document.createElement('button');
			btn.type = 'button';
			btn.id = 'ocisOptScheduleBtn';
			btn.title = '打开与三维界面相同的优化调度窗口';
			btn.textContent = '调度计算';
		}
		btn.className = 'ocis-min-supply-chip ocis-layer-btn';
		var host = sideHost();
		if (btn.parentElement !== host) host.appendChild(btn);
	}

	var SUPPLY_KEY = 'ocisMinSupplySelection';

	function layerSupplyOn() {
		var api = window.OcisMinSupply;
		return !!(api && typeof api.active === 'function' && api.active());
	}

	function inheritLayerState() {
		var api = window.OcisMinSupply;
		var on = layerSupplyOn();
		var selection = on && api && typeof api.selection === 'function' ? api.selection() : null;
		try {
			if (selection) sessionStorage.setItem(SUPPLY_KEY, JSON.stringify(selection));
			else sessionStorage.removeItem(SUPPLY_KEY);
		} catch (e) { /* ignore */ }
		var btn = document.getElementById('optMilpMinSupply');
		if (btn) {
			btn.classList.toggle('is-active', on);
			btn.setAttribute('aria-pressed', on ? 'true' : 'false');
		}
	}

	function syncSupplyLayer() {
		var btn = document.getElementById('optMilpMinSupply');
		var api = window.OcisMinSupply;
		if (!btn || !api || btn.__ocisInherit) return;
		var on = btn.getAttribute('aria-pressed') === 'true';
		if (on && !api.active()) {
			api.show({}).catch(function () { /* 图层失败不挡住窗口 */ });
		} else if (!on && api.active()) {
			api.clear();
		}
	}

	function watchSupplyButton() {
		var btn = document.getElementById('optMilpMinSupply');
		if (!btn || btn.__ocisSupplyWatch) return;
		btn.__ocisSupplyWatch = true;
		if (typeof MutationObserver === 'function') {
			new MutationObserver(syncSupplyLayer).observe(btn, {
				attributes: true,
				attributeFilter: ['aria-pressed', 'class']
			});
		}
	}

	function setPressed(id, on) {
		var btn = document.getElementById(id);
		if (!btn) return;
		btn.classList.toggle('is-open', !!on);
		btn.setAttribute('aria-pressed', on ? 'true' : 'false');
	}

	function playIn($dlg) {
		var wrap = $dlg.dialog('widget');
		wrap.removeData('ocisClosing');
		wrap.removeClass('ocis-out');
		wrap.removeClass('ocis-in');
		if (wrap[0]) void wrap[0].offsetWidth;
		wrap.addClass('ocis-in');
	}

	function hookDialog(selector, btnId) {
		if (typeof jQuery === 'undefined') return;
		var el = document.querySelector(selector);
		if (!el || el.__ocisPop) return;
		el.__ocisPop = true;
		jQuery(el).on('dialogopen', function () {
			setPressed(btnId, true);
			playIn(jQuery(this));
		});
		jQuery(el).on('dialogbeforeclose', function () {
			var $dlg = jQuery(this);
			var wrap = $dlg.dialog('widget');
			if (wrap.data('ocisClosing')) {
				wrap.removeData('ocisClosing');
				wrap.removeClass('ocis-in ocis-out');
				return;
			}
			wrap.data('ocisClosing', 1);
			setPressed(btnId, false);
			wrap.removeClass('ocis-in').addClass('ocis-out');
			setTimeout(function () { $dlg.dialog('close'); }, 230);
			return false;
		});
		jQuery(el).on('dialogclose', function () { setPressed(btnId, false); });
	}

	function toggleDialog(selector, btnId, openFn) {
		hookDialog(selector, btnId);
		if (typeof jQuery !== 'undefined') {
			var $dlg = jQuery(selector);
			if ($dlg.data('ui-dialog') && $dlg.dialog('isOpen')) {
				$dlg.dialog('close');
				return;
			}
		}
		openFn();
	}

	window.OcisSidePop = { toggle: toggleDialog, hook: hookDialog };

	function openOptMilp() {
		var name = caseFromUrl();
		if (name) window.NVCurrentCaseName = name;
		if (!window.NVOptMilp || typeof window.NVOptMilp.show !== 'function') {
			window.alert('优化调度窗口没有加载');
			return;
		}
		if (name && typeof window.NVOptMilp.ensureCase === 'function') {
			window.NVOptMilp.ensureCase(name);
		}
		var btn = document.getElementById('optMilpMinSupply');
		if (btn) btn.__ocisInherit = true;
		inheritLayerState();
		window.NVOptMilp.show();
		if (btn) btn.__ocisInherit = false;
		watchSupplyButton();
	}

	function boot() {
		ensureButton();
		var host = document.getElementById('ocisTopoSide');
		if (host && typeof MutationObserver === 'function') {
			new MutationObserver(function () {
				if (!document.getElementById('ocisOptScheduleBtn')) ensureButton();
			}).observe(host, { childList: true });
		}
		document.addEventListener('click', function (ev) {
			var t = ev.target;
			if (!t || !t.closest || !t.closest('#ocisOptScheduleBtn')) return;
			ev.preventDefault();
			toggleDialog('#optMilpDlg', 'ocisOptScheduleBtn', openOptMilp);
		});
	}

	if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
	else boot();
})();
