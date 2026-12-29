'use strict';
'require view';
'require poll';
'require tools.sing-box-openwrt-manager as wb';

function readings(items) {
	return items.map(([label, value]) => E('div', {}, [
		E('dt', {}, label), E('dd', {}, document.createTextNode(value))
	]));
}

return view.extend({
	load: () => Promise.all([wb.status(), wb.info()]),
	render: function([initial, info]) {
		const state = E('span', { class: 'sbm-state', role: 'status', 'aria-atomic': 'true' });
		const metrics = E('dl', { class: 'sbm-metrics' });
		const details = E('dl', { class: 'sbm-details' });
		const links = E('div', { class: 'sbm-actions sbm-links' });
		const version = E('pre', { class: 'sbm-version' });
		let last, identity, pending, displayed;
		let request = 0;

		function showState(kind, text) {
			// Keep the same dot across polls so its animation never restarts.
			if (displayed === text) return;
			displayed = text;
			state.replaceChildren(
				E('span', { class: 'sbm-state-dot is-' + kind, 'aria-hidden': 'true' }),
				E('span', {}, text));
		}

		async function refresh() {
			const current = ++request;
			let status;
			try { status = await wb.status(); }
			catch (error) {
				if (current === request && !pending) showState('unknown', '状态获取失败');
				return;
			}
			if (current === request) await update(status);
		}

		async function control(op, label) {
			pending = op;
			showState('pending', label);
			try { return await wb.action(op); }
			finally {
				if (pending === op) {
					pending = null;
					await refresh();
				}
			}
		}

		async function update(s) {
			const now = performance.now();
			const cpu = s.pid && last && last.pid === s.pid && s.ticks >= last.ticks ?
				((s.ticks - last.ticks) * 1000 / (now - last.time)).toFixed(1) + '%' : '—';
			last = { pid: s.pid, ticks: s.ticks, time: now };
			if (!pending) {
				if (s.pid) showState('running', '运行中 · PID ' + s.pid);
				else showState('stopped', '已停止');
			}
			metrics.replaceChildren(...readings([
				['运行时长', s.pid ? '%t'.format(s.uptime) : '—'],
				['CPU（单核 100%）', cpu],
				['常驻内存', s.pid ? (s.rss / 1024).toFixed(1) + ' MiB' : '—']
			]));
			details.replaceChildren(...readings([
				['已选配置', s.selected || '未选择'], ['运行配置', s.active || '—'],
				['最近操作', s.message || '—']
			]));
			const current = s.pid + '/' + (s.revision || '');
			if (identity !== current) {
				if (identity != null) info = await wb.info();
				identity = current;
				version.replaceChildren(document.createTextNode(info.version || '未检测到 sing-box'));
				links.replaceChildren(...(s.pid ? info.ports : []).map(({ port, tls, title }) =>
					E('a', { class: 'btn sbm-action', target: '_blank', rel: 'noopener noreferrer',
						href: (tls ? 'https://' : 'http://') + location.hostname + ':' + port + '/dashboard/' },
					title + ' · ' + port)));
				if (s.pid && info.controller)
					links.append(E('span', {}, 'Clash API · ' + info.controller));
			}
		}

		update(initial);
		poll.add(refresh, 5);
		return wb.page('运行状态', [
			wb.panel('', [
				E('div', { class: 'sbm-service' }, [
					E('div', { class: 'sbm-actions sbm-controls' }, [
						wb.button('启动', () => control('start', '启动中'), 'sbm-primary'),
						wb.button('停止', () => control('stop', '停止中'), 'negative'),
						wb.button('重启', () => control('restart', '重启中')),
						wb.button('检查配置', () => wb.action('check')),
						wb.button('应用变更', () => control('reload', '正在应用变更'))
					]),
					state
				]),
				links
			]),
			wb.panel('', [metrics, details]),
			wb.panel('核心版本与构建信息', [version]),
			wb.panel('', [
				E('p', {}, '导出版本、资源用量、服务状态和日志计数，不含日志原文、订阅地址或配置。'),
				wb.row([wb.button('导出诊断包', async () => {
					const r = await wb.diagnostics();
					if (!r.bytes) throw new Error(r.error || '诊断导出失败');
					wb.download('sing-box-openwrt-manager-diagnostics-' + Date.now() + '.tar.gz',
						Uint8Array.from(atob(r.bytes), c => c.charCodeAt(0)));
				})])
			])
		]);
	},
	handleSaveApply: null, handleSave: null, handleReset: null
});
