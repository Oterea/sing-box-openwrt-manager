'use strict';
'require baseclass';
'require ui';
'require tools.sing-box-openwrt-manager as wb';

function describe({ manager, luci }) {
	if (manager && luci && manager !== luci) return '管理器 ' + manager + ' · LuCI ' + luci;
	return manager || luci || '未知';
}

function formatUptime(seconds) {
	if (!Number.isFinite(seconds) || seconds < 0) return '—';
	const parts = [];
	if (seconds >= 86400) parts.push(Math.floor(seconds / 86400) + 'd');
	if (seconds >= 3600) parts.push(Math.floor(seconds / 3600) % 24 + 'h');
	if (seconds >= 60) parts.push(Math.floor(seconds / 60) % 60 + 'm');
	parts.push(Math.floor(seconds) % 60 + 's');
	return parts.join(' ');
}

function readInfo() {
	return wb.info().catch(() => null);
}

return baseclass.extend({
	load: () => Promise.all([wb.status(), readInfo(), wb.managerInfo().catch(() => ({})),
		Promise.all([wb.files(), wb.subscriptions()]).catch(() => null)]),
	render: function([initial, info, installed, sources]) {
		const state = E('span', { class: 'sbm-state', role: 'status', 'aria-atomic': 'true' });
		const uptime = E('dd'), cpu = E('dd'), memory = E('dd');
		const metrics = E('dl', { class: 'sbm-metrics' }, [
			['运行时长', uptime], ['CPU', cpu], ['内存', memory]
		].map(([label, value]) => E('div', {}, [E('dt', {}, label), value])));
		const active = E('strong', { class: 'sbm-active' });
		const recent = E('p', { class: 'sbm-recent' });
		const hint = E('p', { role: 'status', class: 'sbm-selection-hint' });
		function choices(sources) {
			const items = { none: '未选择' };
			if (sources) {
				for (const id of sources[0].names) items['file:' + id] = '本地 · ' + id;
				for (const [id, row] of Object.entries(sources[1].rows)) items['subscription:' + id] = '订阅 · ' + (row.label || id);
			}
			return items;
		}
		let options = choices(sources);
		let saved = initial.selected || '', draft = saved, running;
		const picker = E('div', { class: 'sbm-picker' });
		function renderPicker() {
			const items = { ...options };
			if (draft && !items[draft]) items[draft] = '当前选择 · ' + draft;
			const choice = new ui.Dropdown(draft || 'none', items, { optional: false, sort: false });
			const node = choice.render();
			node.setAttribute('aria-label', '选用配置');
			node.addEventListener('cbi-dropdown-change', () => {
				const value = choice.getValue();
				draft = value === 'none' ? '' : value;
				syncControls();
			});
			picker.replaceChildren(node);
		}
		const save = wb.managedButton('保存选择', async () => {
			if (busy || draft === saved || !sources) return;
			const value = draft;
			setBusy(true);
			save.setAttribute('aria-busy', 'true');
			try {
				const result = await wb.selectProfile(value);
				if (!result.ok) throw new Error(result.error || '保存选择失败');
				saved = value;
				await refresh();
			} finally {
				save.removeAttribute('aria-busy');
				setBusy(false);
			}
		}, 'sbm-primary');
		const links = E('div', { class: 'sbm-actions sbm-links' });
		const version = E('strong', { class: 'sbm-active' });
		let last, identity, pending, switching = false;
		let service = 'unknown';
		let request = 0;

		function showState(kind, text) {
			if (state.textContent !== text) state.textContent = text;
			// A manager upgrade can also report a busy service. Show only its own progress.
			const changing = kind === 'pending' && !message.classList.contains('sbm-progress');
			if (changing) power.setAttribute('aria-busy', 'true');
			else power.removeAttribute('aria-busy');
			power.setAttribute('data-state', kind);
		}

		// Anchor to the latest sample, so delayed browser ticks never accumulate drift.
		this.updateClock = () => {
			if (last) uptime.textContent = formatUptime(last.uptime + Math.round((performance.now() - last.time) / 1000));
		};

		function clearMetrics() {
			last = null;
			uptime.textContent = cpu.textContent = memory.textContent = '—';
		}

		async function refresh() {
			const current = ++request;
			let status;
			try { status = await wb.status(); }
			catch (error) {
				if (current === request && !pending) {
					clearMetrics();
					running = null;
					active.textContent = '—';
					showControls('unknown', '状态获取失败');
					links.replaceChildren();
					identity = 'unknown';
				}
				return;
			}
			if (current === request) await update(status);
		}

		async function control(op, label) {
			if (busy || switching) return;
			pending = op;
			setBusy(true);
			if (op === 'check') check.setAttribute('aria-busy', 'true');
			showState(op === 'check' ? service : 'pending', label);
			try { return await wb.action(op); }
			finally {
				if (pending === op) {
					pending = null;
					try { await refresh(); }
					finally {
						if (op === 'check') check.removeAttribute('aria-busy');
						setBusy(false);
					}
				}
			}
		}

		async function update(s) {
			// A restart may briefly report no PID. Keep the last settled layout until
			// the action finishes, including changes initiated outside this page.
			const kind = s.state || (s.pid ? 'running' : 'stopped');
			if (pending && kind !== service && kind !== 'busy') {
				if (!s.pid) clearMetrics();
				return;
			}
			const now = performance.now();
			if (s.pid) {
				cpu.textContent = last && last.pid === s.pid && s.uptime >= last.uptime &&
					s.ticks >= last.ticks && now > last.time ?
					((s.ticks - last.ticks) * 1000 / (now - last.time)).toFixed(1) + '%' : '—';
				memory.textContent = (s.rss / 1024).toFixed(1) + ' MiB';
				last = { pid: s.pid, ticks: s.ticks, time: now, uptime: s.uptime };
				uptime.textContent = formatUptime(s.uptime);
			} else {
				clearMetrics();
			}
			if (kind === 'busy' && controls) {
				switching = true;
				if (!pending) showState('pending', s.detail || '正在切换');
				syncControls();
				return;
			}
			switching = kind === 'busy';
			if (!pending) showControls(kind, s.detail);
			const selected = s.selected || '';
			if (selected !== saved) {
				if (draft === saved) {
					draft = selected;
					renderPicker();
				}
				saved = selected;
			}
			running = s.pid ? s.active || null : '';
			active.textContent = !s.pid ? '未运行' : (options[s.active] || s.active || '识别中');
			recent.textContent = (!switching && s.detail ? s.detail + ' · ' : '') + '最近操作 · ' + (s.message || '暂无记录');
			syncControls();
			const current = (kind === 'running' ? s.pid : kind) + '/' + (s.revision || '');
			if (identity !== current) {
				if (identity != null && !switching) {
					const seq = request;
					// Never leave an old dashboard usable after a stop or core change.
					if (kind !== 'running') links.replaceChildren();
					identity = 'loading';
					links.inert = true;
					const next = await readInfo();
					if (seq !== request) return;
					info = next;
				}
				if (!info) {
					identity = 'unknown';
					version.textContent = '版本获取失败';
					links.replaceChildren();
					return;
				}
				identity = current;
				syncLinks();
				version.replaceChildren(document.createTextNode(wb.coreVersion(info)));
				links.replaceChildren(...(kind === 'running' && Array.isArray(info.ports) ? info.ports : []).map(({ port, tls, title }) =>
					E('a', { class: 'btn sbm-action', target: '_blank', rel: 'noopener noreferrer',
						href: (tls ? 'https://' : 'http://') + location.hostname + ':' + port + '/dashboard/' },
					title)));
			}
		}

		const current = '当前版本 · ' + describe(installed);
		const message = E('span', { role: 'status' }, current);
		let busy = false, target = '';
		const power = E('button', {
			type: 'button', class: 'sbm-power', role: 'switch', 'aria-label': 'sing-box 服务',
			click: wb.guard(() => {
				if (power.disabled) return;
				return isOn() ? control('stop', '停止中') : control('start', '启动中');
			})
		}, [E('span', { class: 'sbm-power-ring', 'aria-hidden': 'true' })]);
		const cleanup = wb.managedButton('清理状态', () => control('stop', '清理中'));
		const restart = wb.managedButton('重启', () => control('restart', '重启中'));
		const check = wb.managedButton('检查配置', () => control('check', '检查中'));
		const apply = wb.managedButton('应用变更', () => control('reload', '应用中'));
		const controlRow = E('div', { class: 'sbm-actions sbm-controls' });
		const groups = {
			running: [check, apply],
			stopped: [check],
			busy: [],
			unhealthy: [check],
			failed: [check, cleanup],
			unknown: [check]
		};
		function isOn() {
			return service === 'running' || service === 'unhealthy';
		}
		let controls;
		function showControls(kind, detail) {
			service = Object.hasOwn(groups, kind) ? kind : 'unknown';
			switching = service === 'busy';
			const on = isOn();
			power.setAttribute('aria-checked', String(on));
			power.title = on ? '停止服务' : '启动服务';
			restart.hidden = !on;
			metrics.hidden = !on;
			const notice = {
				running: '', stopped: '', busy: detail || '正在切换',
				failed: '启动失败或异常退出', unhealthy: '核心未就绪', unknown: '状态未知'
			};
			showState(switching ? 'pending' : service, service === 'unknown' && detail ? detail : notice[service]);
			if (controls !== groups[service]) {
				controls = groups[service];
				controlRow.replaceChildren(...controls);
			}
			syncControls();
		}
		const upgrade = wb.managedButton('检查更新', async () => {
			if (busy) return;
			const install = !!target;
			if (install && !window.confirm('确定更新 sing-box manager 和 LuCI 软件包至 ' + target + ' 吗？更新后端时会重启正在托管的核心。')) return;
			const prefix = install ? '更新' : '检查';
			setBusy(true);
			message.classList.add('sbm-progress');
			message.textContent = install ? '正在下载并校验软件包' : '正在检查管理器软件源';
			try {
				const result = await wb.action(install ? 'manager-upgrade' : 'manager-check', target, null,
					progress => { message.textContent = progress; });
				if (result?.uncertain) {
					target = '';
					message.textContent = result.message;
					return;
				}
				if (!result?.ok) throw new Error(result?.message || '未收到更新结果，请查看更新日志');
				if (install) {
					upgrade.textContent = '已更新';
					message.textContent = '完成 · 页面刷新';
					window.setTimeout(() => window.location.reload(), 1800);
					return;
				}
				target = result.message === '已是最新' ? '' : result.message;
				message.textContent = current + (target ? ' · 可更新至 ' + target : ' · 已是最新');
			} catch (error) {
				target = '';
				message.textContent = prefix + '失败 · 请查看更新日志';
				throw error;
			} finally {
				message.classList.remove('sbm-progress');
				if (!install || !target) {
					upgrade.textContent = target ? '立即更新' : '重新检查';
					upgrade.classList.toggle('sbm-primary', !!target);
					setBusy(false);
				}
			}
		});
		function syncLinks() {
			links.inert = switching || identity === 'loading' || (!!pending && pending !== 'check');
		}
		function syncControls() {
			const dirty = draft !== saved;
			const missing = !!sources && !options[saved];
			upgrade.disabled = busy || switching;
			save.disabled = busy || switching || !sources || !dirty;
			picker.inert = busy || switching || !sources;
			const blocked = busy || switching;
			syncLinks();
			const needsConfig = dirty || !saved || missing;
			power.disabled = blocked || service === 'unknown' || (!isOn() && needsConfig);
			restart.disabled = blocked || !isOn() || needsConfig;
			for (const button of controls)
				button.disabled = blocked || (button !== cleanup && needsConfig);
			let text = '';
			if (!sources) text = '配置列表读取失败，请刷新页面。';
			else if (dirty) text = '尚未保存。已保存的选择为「' + (options[saved] || saved || '未选择') + '」。';
			else if (Object.keys(options).length === 1) text = '请先在「配置管理」添加订阅或本地配置。';
			else if (!saved) text = '选择配置并保存后即可检查或启动。';
			else if (missing) text = '已保存的配置不存在，请重新选择。';
			else if (running === '') text = '下次启动将使用此配置。';
			else if (running && saved !== running) text = '已保存。点击「应用变更」切换运行配置。';
			if (hint.textContent !== text) hint.textContent = text;
		}
		function setBusy(value) {
			busy = value;
			syncControls();
		}

		renderPicker();
		update(initial);
		this.tick = refresh;
		let generation = 0;
		this.resume = async () => {
			const n = ++generation;
			const [next, details] = await Promise.all([
				Promise.all([wb.files(), wb.subscriptions()]).catch(() => null), readInfo()
			]);
			if (n !== generation) return;
			const items = choices(next);
			sources = next;
			if (JSON.stringify(items) !== JSON.stringify(options)) {
				options = items;
				renderPicker();
			}
			info = details;
			identity = null;
			await refresh();
		};
		return wb.page('运行状态', [
			wb.panel('', [
				E('div', { class: 'sbm-service sbm-service-head' }, [
					E('h3', {}, '服务状态'), state, restart, power
				]),
				E('div', { class: 'sbm-runtime sbm-profile' }, [E('span', {}, '运行配置'), active]),
				E('div', { class: 'sbm-runtime' }, [E('span', {}, '核心版本'), version]),
				metrics, links
			]),
			wb.panel('选用配置', [
				E('div', { class: 'sbm-selection' }, [picker, save]), hint,
				controlRow, recent
			]),
			wb.panel('管理器更新', [
				E('div', { class: 'sbm-service sbm-update' }, [message, upgrade])
			]),
			wb.panel('', [
				E('p', {}, '导出版本、资源用量、服务状态、操作摘要和日志计数，不含日志原文、订阅地址或配置。'),
				wb.row([wb.button('导出诊断包', async () => {
					const r = await wb.diagnostics();
					if (!r.bytes) throw new Error(r.error || '诊断导出失败');
					wb.download('sing-box-openwrt-manager-diagnostics-' + Date.now() + '.tar.gz',
						Uint8Array.from(atob(r.bytes), c => c.charCodeAt(0)));
				})])
			])
		]);
	}
});
