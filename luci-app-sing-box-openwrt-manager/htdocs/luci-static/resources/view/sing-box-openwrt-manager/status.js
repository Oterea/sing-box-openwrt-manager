'use strict';
'require view';
'require poll';
'require fs';
'require tools.sing-box-openwrt-manager as wb';

function readings(items) {
	return items.map(([label, value]) => E('div', {}, [
		E('dt', {}, label), E('dd', {}, document.createTextNode(value))
	]));
}

async function packages(op) {
	// Use cgi-io so APK can refresh indexes outside the ubus request timeout.
	const output = (await fs.exec_direct('/usr/libexec/sing-box-openwrt-manager-update',
		[op], 'text', false, true)).trim().split('\n');
	if (output.at(-1) !== 'MANAGER_OK')
		throw new Error(output.slice(-3).join('\n') || '未收到 APK 执行结果');
	const versions = {};
	for (const line of output) {
		const match = line.match(/^(luci-app-)?sing-box-openwrt-manager-([0-9][^\s]*)/);
		if (match) versions[match[1] ? 'luci' : 'manager'] = match[2];
	}
	return versions;
}

function describe({ manager, luci }) {
	if (manager && luci && manager !== luci) return '管理器 ' + manager + ' · LuCI ' + luci;
	return manager || luci || '未知';
}

return view.extend({
	load: () => Promise.all([wb.status(), wb.info(), packages('version').catch(() => ({}))]),
	render: function([initial, info, installed]) {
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
			if (busy) return;
			setBusy(true);
			pending = op;
			showState('pending', label);
			try { return await wb.action(op); }
			finally {
				if (pending === op) {
					pending = null;
					setBusy(false);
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

		const current = '当前版本 · ' + describe(installed);
		const message = E('span', { role: 'status' }, current);
		let busy = false, target = '';
		const controls = [
			wb.button('启动', () => control('start', '启动中'), 'sbm-primary'),
			wb.button('停止', () => control('stop', '停止中'), 'negative'),
			wb.button('重启', () => control('restart', '重启中')),
			wb.button('检查配置', () => control('check', '检查中')),
			wb.button('应用变更', () => control('reload', '正在应用变更'))
		];
		const upgrade = wb.button('检查更新', async () => {
			if (busy) return;
			const install = !!target;
			if (install && !window.confirm('确定更新 sing-box manager 和 LuCI 软件包至 ' + target + ' 吗？管理器正在托管的核心会重启。')) return;
			let stage = 'apk update';
			const prefix = install ? '更新' : '检查';
			setBusy(true);
			upgrade.textContent = prefix + '中…';
			message.textContent = prefix + ' · ' + stage;
			try {
				await packages('refresh');
				stage = install ? '安装包' : '软件包';
				message.textContent = prefix + ' · ' + stage;
				if (install) {
					await packages('upgrade');
					message.textContent = '完成 · 页面刷新';
					window.setTimeout(() => window.location.reload(), 1800);
					return;
				}
				const next = await packages('check');
				target = next.manager || next.luci ? describe(next) : '';
				message.textContent = current + (target ? ' · 可更新至 ' + target : ' · 已是最新');
			} catch (error) {
				target = '';
				message.textContent = '失败 · ' + stage;
				throw error;
			} finally {
				if (!install || !target) {
					upgrade.textContent = target ? '立即更新' : '重新检查';
					upgrade.classList.toggle('sbm-primary', !!target);
					setBusy(false);
				}
			}
		});
		function setBusy(value) {
			busy = value;
			for (const button of [...controls, upgrade]) button.disabled = value;
		}

		update(initial);
		poll.add(refresh, 5);
		return wb.page('运行状态', [
			wb.panel('', [
				E('div', { class: 'sbm-service' }, [
					E('div', { class: 'sbm-actions sbm-controls' }, controls),
					state
				]),
				links
			]),
			wb.panel('', [metrics, details]),
			wb.panel('版本与更新', [
				E('div', { class: 'sbm-service sbm-update' }, [message, upgrade])
			]),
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
