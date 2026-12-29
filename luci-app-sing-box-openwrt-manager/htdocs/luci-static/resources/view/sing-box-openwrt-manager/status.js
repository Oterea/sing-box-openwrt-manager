'use strict';
'require view';
'require poll';
'require tools.sing-box-openwrt-manager as wb';

return view.extend({
	load: () => Promise.all([wb.status(), wb.info()]),
	render: function([initial, info]) {
		const table = E('table', { class: 'table' });
		const links = wb.row([]);
		let last, identity;
		async function update(s) {
			const now = performance.now();
			const cpu = s.pid && last && last.pid === s.pid && s.ticks >= last.ticks ?
				((s.ticks - last.ticks) * 1000 / (now - last.time)).toFixed(1) + '%' : '—';
			last = { pid: s.pid, ticks: s.ticks, time: now };
			const rows = [
				['核心', s.pid ? '运行中 · PID ' + s.pid : '已停止'],
				['运行时长', s.pid ? '%t'.format(s.uptime) : '—'],
				['CPU（单核 100%）', cpu],
				['常驻内存', s.pid ? (s.rss / 1024).toFixed(1) + ' MiB' : '—'],
				['已选择', s.selected || '未选择'], ['运行中', s.active || '—'],
				['最近操作', s.message || '—']
			];
			table.replaceChildren(...rows.map(([key, value]) =>
				E('tr', { class: 'tr' }, [E('td', { class: 'td' }, key),
					E('td', { class: 'td' }, document.createTextNode(value))])));
			const current = s.pid + '/' + (s.revision || '');
			if (identity !== current) {
				if (identity != null) info = await wb.info();
				identity = current;
				links.replaceChildren(...(s.pid ? info.ports : []).map(({port, tls, title}) =>
					E('a', { class: 'btn', target: '_blank', rel: 'noopener noreferrer',
						href: (tls ? 'https://' : 'http://') + location.hostname + ':' + port + '/dashboard/' }, title + ' · ' + port)));
				if (s.pid && info.controller)
					links.append(document.createTextNode('Clash API · ' + info.controller));
			}
		}
		update(initial);
		poll.add(async () => update(await wb.status()), 5);
		return E('div', {}, [E('h2', {}, 'sing-box 管理器 · 运行状态'), table,
			wb.row(Object.entries({ check: '检查配置', start: '启动', reload: '应用变更',
				restart: '重启', stop: '停止' }).map(([op, text]) =>
				wb.button(text, () => wb.action(op), op === 'stop' ? 'negative' : ''))),
			links, E('h3', {}, '诊断'),
			E('p', {}, '仅包含系统与核心版本、资源、服务状态和日志计数。不会导出原始日志、订阅地址或配置。'),
			wb.button('一键导出诊断包', async () => {
				const r = await wb.diagnostics();
				if (!r.bytes) throw new Error(r.error || '诊断导出失败');
				wb.download('sing-box-openwrt-manager-diagnostics-' + Date.now() + '.tar.gz',
					Uint8Array.from(atob(r.bytes), c => c.charCodeAt(0)));
			}),
			E('h3', {}, '核心版本与构建标签'),
			E('pre', { style: 'white-space:pre-wrap;overflow-wrap:anywhere' },
				document.createTextNode(info.version || '未检测到 sing-box'))]);
	},
	handleSaveApply: null, handleSave: null, handleReset: null
});
