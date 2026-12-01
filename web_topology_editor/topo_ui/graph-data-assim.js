/**
 * 拓扑页「数据同化」与三维菜单同一窗口（js/nvDataAssimUi.js）。
 */
(function ocisDataAssimButton() {
	'use strict';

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
		var btn = document.getElementById('ocisDataAssimBtn');
		if (!btn) {
			btn = document.createElement('button');
			btn.type = 'button';
			btn.id = 'ocisDataAssimBtn';
			btn.title = '打开与三维界面相同的数据同化窗口';
			btn.textContent = '数据同化';
		}
		btn.className = 'ocis-min-supply-chip ocis-layer-btn';
		var host = sideHost();
		if (btn.parentElement !== host) host.appendChild(btn);
	}

	function boot() {
		ensureButton();
		document.addEventListener('click', function (ev) {
			var t = ev.target;
			if (!t || !t.closest || !t.closest('#ocisDataAssimBtn')) return;
			ev.preventDefault();
			if (!window.NVDataAssimUi || typeof window.NVDataAssimUi.show !== 'function') {
				window.alert('数据同化窗口没有加载');
				return;
			}
			if (window.OcisSidePop) {
				window.OcisSidePop.toggle('#dataAssimDlg', 'ocisDataAssimBtn', function () {
					window.NVDataAssimUi.show();
				});
				return;
			}
			window.NVDataAssimUi.show();
		});
	}

	if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
	else boot();
})();
