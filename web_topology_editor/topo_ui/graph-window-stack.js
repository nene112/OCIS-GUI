/**
 * 浮动窗口置顶：鼠标点击 / 拖动哪个窗口，就把哪个窗口提到最前。
 *
 * 适配两类窗口：
 *   - jQuery UI 对话框（.ui-dialog，实测质量检查、结果预览、网络管理、AI lab 等）
 *   - 带 data-ocis-window 属性的自定义浮动面板
 *
 * 只调整 z-index，不改窗口位置/尺寸；弹层菜单（z-index 13050+）仍在其上。
 */
(function () {
	'use strict';
	var BASE_Z = 11000;
	var topZ = BASE_Z;

	function isWindowEl(el) {
		if (!el || el.nodeType !== 1) return false;
		if (el.classList && el.classList.contains('ui-dialog')) return true;
		if (el.hasAttribute && el.hasAttribute('data-ocis-window')) return true;
		return false;
	}
	function windowOf(node) {
		var n = node;
		while (n && n !== document.body) {
			if (isWindowEl(n)) return n;
			n = n.parentElement;
		}
		return null;
	}
	function raise(el) {
		if (!el) return;
		var cur = parseInt(el.style.zIndex, 10);
		if (isFinite(cur) && cur > topZ) topZ = cur;
		topZ += 1;
		el.style.zIndex = String(topZ);
	}

	// 捕获阶段：比窗口内部控件更早拿到事件，点击/拖动都能置顶
	document.addEventListener('pointerdown', function (ev) {
		var el = windowOf(ev.target);
		if (el) raise(el);
	}, true);
	document.addEventListener('mousedown', function (ev) {
		var el = windowOf(ev.target);
		if (el) raise(el);
	}, true);

	// 冒泡阶段再抬一次：jQuery UI 的 _moveToTop 会在自己的处理里把 z-index 改小，
	// 冒泡到 document 时再抬才能保证「点击的窗口在最前」。
	document.addEventListener('pointerdown', function (ev) {
		var el = windowOf(ev.target);
		if (el) raise(el);
	});
	document.addEventListener('mousedown', function (ev) {
		var el = windowOf(ev.target);
		if (el) raise(el);
	});

	// jQuery UI：打开时也放到最前
	var jq = window.jQuery;
	if (jq && jq.fn && jq.fn.dialog) {
		jq(document).on('dialogopen', function (ev) {
			var el = ev.target;
			try {
				var widget = jq(el).dialog('widget');
				if (widget && widget[0]) raise(widget[0]);
			} catch (e) { /* ignore */ }
		});
	}
})();
