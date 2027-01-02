'use strict';
'require view';
'require poll';
'require tools.sing-box-openwrt-manager as wb';
'require view.sing-box-openwrt-manager.status as runtime';
'require view.sing-box-openwrt-manager.profiles as profiles';
'require view.sing-box-openwrt-manager.core as core';
'require view.sing-box-openwrt-manager.settings as settings';
'require view.sing-box-openwrt-manager.logs as logs';

const tabs = [
	['status', '运行状态', '状态', runtime],
	['profiles', '配置管理', '配置', profiles],
	['core', '核心管理', '核心', core],
	['settings', '插件设置', '设置', settings],
	['logs', '运行日志', '日志', logs]
];

function scrollContainer(node) {
	for (let p = node.parentElement; p && p !== document.body; p = p.parentElement)
		if (/auto|scroll/.test(getComputedStyle(p).overflowY)) return p;
	return document.scrollingElement;
}

return view.extend({
	load: () => new Promise((resolve, reject) => {
		const css = E('link', { rel: 'stylesheet', href: L.resource('sing-box-openwrt-manager/style.css') });
		css.onload = () => resolve();
		css.onerror = () => reject(new Error('管理器样式加载失败，请刷新页面'));
		document.head.append(css);
	}),

	render: function() {
		wb.initTheme();
		const list = E('ul', { class: 'sbm-tabs' });
		const nav = E('nav', { class: 'sbm-nav', 'aria-label': 'sing-box manager' }, [list]);
		const card = E('div', { class: 'sbm-card' }, [nav]);
		const root = E('div', { class: 'sbm-app' }, [card]);
		// LuCI owns .spinning on ordinary buttons. Track only the clicked
		// button until LuCI clears it, including while its pane is hidden.
		root.addEventListener('click', ev => {
			const button = ev.target.closest('.sbm-action.spinning, .cbi-button.spinning');
			if (!button) return;
			wb.progress(button, true);
			const watch = new MutationObserver(() => {
				if (button.classList.contains('spinning')) return;
				watch.disconnect();
				wb.progress(button, false);
			});
			watch.observe(button, { attributes: true, attributeFilter: ['class'] });
		});
		const pages = tabs.map(([id, title, shortTitle, module]) => {
			const link = E('a', { href: '#' + id, 'aria-label': title }, [
				E('span', { class: 'sbm-tab-full' }, title),
				E('span', { class: 'sbm-tab-short' }, shortTitle)
			]);
			const item = E('li', {}, [link]);
			const pane = E('div', { class: 'sbm-pane' });
			pane.hidden = true;
			list.append(item);
			card.append(pane);
			return { id, module, link, item, pane, top: 0 };
		});
		wb.addSlider(list, tabs.map(([, title]) => title), tabs.map(([, , short]) => short));

		let active;
		const resume = wb.guard(() => {
			if (!document.hidden && active?.ready) return active.module.resume?.();
		});
		const mount = async (page, height) => {
			const { module, pane } = page;
			// Reserve the previous pane's space while the next view loads.
			const loading = E('div', {
				class: 'sbm-loading', role: 'status', 'aria-label': _('Loading view…'),
				style: height ? 'min-height: ' + height + 'px' : null
			});
			wb.progress(loading, true);
			pane.replaceChildren(loading);
			try {
				const data = await module.load?.();
				const content = await module.render(data);
				pane.replaceChildren(content);
				// LuCI checks permissions on the mounted map. Keep its actions in the same pane.
				if (module === settings) content.append(settings.footer(this));
				page.ready = true;
			} catch (error) {
				pane.replaceChildren(wb.page('加载失败', [wb.panel(null, [
					E('div', { class: 'sbm-form-error', role: 'alert' }, document.createTextNode(error.message || '加载失败')),
					wb.button('重试', () => open(page))
				])]));
			} finally {
				wb.progress(loading, false);
				page.loading = null;
			}
		};

		async function open(page) {
			const scroll = scrollContainer(root);
			const height = !page.ready && active?.pane.offsetHeight;
			if (active && active !== page) {
				active.top = scroll.scrollTop;
				active.module.suspend?.();
			}
			active = page;
			for (const p of pages) {
				p.pane.hidden = p !== page;
				p.item.classList.toggle('active', p === page);
				if (p === page) p.link.setAttribute('aria-current', 'page');
				else p.link.removeAttribute('aria-current');
			}
			if (!page.ready) {
				page.loading ||= mount(page, height);
				await page.loading;
			} else {
				resume();
			}
			if (active === page && page.ready) scroll.scrollTop = page.top;
		}

		this.start = () => {
			const route = () => open(pages.find(p => '#' + p.id === location.hash) || pages[0]);
			if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
			window.addEventListener('hashchange', route);
			document.addEventListener('visibilitychange', resume);
			// Keep the local clock independent of slow status RPCs.
			const visible = () => !document.hidden && active?.ready;
			poll.add(() => {
				if (visible() && active.module === runtime) runtime.updateClock();
			}, 1);
			poll.add(() => {
				if (visible() && active.module === runtime) return runtime.tick();
			}, 3);
			poll.add(() => {
				if (visible() && active.module !== runtime) return active.module.tick?.();
			}, 5);
			route();
		};
		return root;
	},

	addFooter: function() {
		this.start();
		return null;
	}
});
