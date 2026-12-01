/**
 * 右侧与「图层」同级的按钮可以拖动换位。松手后记住顺序。
 */
(function ocisSideOrder() {
	'use strict';

	var KEY = 'ocisTopoSideOrder';
	var DEFAULTS = ['ocisLayerDock', 'ocisOptScheduleBtn', 'ocisDataAssimBtn', 'ocisSchedLog', 'ocisConstraintBtn'];
	var drag = null;
	var applying = false;
	var suppressClick = false;

	function hostEl() {
		return document.getElementById('ocisTopoSide');
	}

	function slots() {
		var host = hostEl();
		if (!host) return [];
		return Array.prototype.filter.call(host.children, function (el) {
			return el.classList && el.classList.contains('ocis-side-slot');
		});
	}

	function tagAll() {
		var host = hostEl();
		if (!host) return;
		Array.prototype.forEach.call(host.children, function (el) {
			var btn = el.matches && el.matches('.ocis-layer-btn') ? el : (el.querySelector && el.querySelector('.ocis-layer-btn'));
			if (btn) el.classList.add('ocis-side-slot');
		});
	}

	function applyOrder() {
		var host = hostEl();
		if (!host || applying || drag) return;
		applying = true;
		tagAll();
		var saved = [];
		try { saved = JSON.parse(localStorage.getItem(KEY) || 'null') || []; } catch (e) { saved = []; }
		var order = saved.length ? saved : DEFAULTS;
		var ids = slots().map(function (el) { return el.id; });
		var expected = order.filter(function (id) { return ids.indexOf(id) >= 0; });
		var relevant = ids.filter(function (id) { return order.indexOf(id) >= 0; });
		if (relevant.join('|') !== expected.join('|')) {
			expected.forEach(function (id) {
				var el = document.getElementById(id);
				if (el && el.parentElement === host) host.appendChild(el);
			});
		}
		applying = false;
	}

	function save() {
		var ids = slots().map(function (el) { return el.id; }).filter(Boolean);
		try { localStorage.setItem(KEY, JSON.stringify(ids)); } catch (e) { /* ignore */ }
	}

	function translateY(el) {
		var match = /translateY\(([-\d.]+)px\)/.exec(el.style.transform || '');
		return match ? Number(match[1]) : 0;
	}

	function flipOthers(before, skip) {
		slots().forEach(function (el) {
			if (el === skip || !el.id || before[el.id] == null) return;
			var dy = before[el.id] - el.getBoundingClientRect().top;
			if (Math.abs(dy) < 0.5) return;
			el.style.transition = 'none';
			el.style.transform = 'translateY(' + dy + 'px)';
			requestAnimationFrame(function () {
				el.style.transition = '';
				el.style.transform = '';
			});
		});
	}

	function maybeSwap() {
		var host = hostEl();
		var list = slots();
		var idx = list.indexOf(drag.slot);
		if (!host || idx < 0) return;
		var box = drag.slot.getBoundingClientRect();
		var mid = box.top + box.height / 2;
		var target = -1;
		if (idx > 0) {
			var prev = list[idx - 1].getBoundingClientRect();
			if (mid < prev.top + prev.height / 2) target = idx - 1;
		}
		if (target < 0 && idx < list.length - 1) {
			var next = list[idx + 1].getBoundingClientRect();
			if (mid > next.top + next.height / 2) target = idx + 1;
		}
		if (target < 0) return;
		var tops = {};
		list.forEach(function (el) { if (el.id) tops[el.id] = el.getBoundingClientRect().top; });
		if (target < idx) host.insertBefore(drag.slot, list[target]);
		else host.insertBefore(drag.slot, list[target].nextSibling);
		placeDrag();
		flipOthers(tops, drag.slot);
	}

	function placeDrag() {
		if (!drag) return;
		var current = translateY(drag.slot);
		var layoutTop = drag.slot.getBoundingClientRect().top - current;
		drag.slot.style.transition = 'none';
		drag.slot.style.transform = 'translateY(' + (drag.pointerY - drag.offset - layoutTop) + 'px)';
	}

	function onMove(ev) {
		if (!drag) return;
		var dx = ev.clientX - drag.x;
		var dy = ev.clientY - drag.y;
		if (!drag.moved && Math.hypot(dx, dy) < 6) return;
		if (!drag.moved) {
			drag.moved = true;
			drag.offset = drag.y - drag.slot.getBoundingClientRect().top;
			drag.slot.classList.add('is-dragging');
		}
		drag.pointerY = ev.clientY;
		placeDrag();
		maybeSwap();
	}

	function onUp() {
		window.removeEventListener('pointermove', onMove);
		window.removeEventListener('pointerup', onUp);
		if (!drag) return;
		var moved = drag.moved;
		var slot = drag.slot;
		if (moved) {
			suppressClick = true;
			slot.style.transition = '';
			slot.style.transform = '';
			slot.classList.remove('is-dragging');
			save();
		}
		drag = null;
	}

	function onDown(ev) {
		if (ev.button !== 0 || drag) return;
		var btn = ev.target.closest && ev.target.closest('.ocis-layer-btn');
		var host = hostEl();
		if (!btn || !host || !host.contains(btn)) return;
		var slot = btn;
		while (slot.parentElement && slot.parentElement !== host) slot = slot.parentElement;
		drag = { slot: slot, x: ev.clientX, y: ev.clientY, moved: false };
		window.addEventListener('pointermove', onMove);
		window.addEventListener('pointerup', onUp);
	}

	document.addEventListener('pointerdown', onDown);
	document.addEventListener('click', function (ev) {
		if (!suppressClick) return;
		suppressClick = false;
		if (ev.target.closest && ev.target.closest('.ocis-side-slot')) {
			ev.preventDefault();
			ev.stopPropagation();
		}
	}, true);

	function boot() {
		applyOrder();
		var host = hostEl();
		if (!host && document.body) {
			var wait = new MutationObserver(function () {
				if (!hostEl()) return;
				wait.disconnect();
				boot();
			});
			wait.observe(document.body, { childList: true, subtree: true });
			return;
		}
		if (host && typeof MutationObserver === 'function' && !host.__ocisSideOrder) {
			host.__ocisSideOrder = true;
			new MutationObserver(function () { applyOrder(); }).observe(host, { childList: true });
		}
	}

	if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
	else boot();
})();
