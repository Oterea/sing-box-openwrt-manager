'use strict';
'require baseclass';
'require ui';
'require tools.sing-box-openwrt-manager as wb';

function describe({ manager, luci }) {
	if (!manager || !luci) return '版本待确认';
	if (manager !== luci) return '管理器 ' + manager + ' · LuCI ' + luci;
	return manager;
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

function setText(node, text) {
	if (node.textContent !== text) node.textContent = text;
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
			wb.progress(save, true);
			try {
				const result = await wb.selectProfile(value);
				if (!result.ok) throw new Error(result.error || '保存选择失败');
				saved = value;
				await settleStatus();
			} finally {
				save.removeAttribute('aria-busy');
				wb.progress(save, false);
				setBusy(false);
			}
		}, 'sbm-primary');
		const links = E('div', { class: 'sbm-actions sbm-links' });
		const version = E('strong', { class: 'sbm-active' });
		let last, identity, pending, deferredState, switching = false;
		let service = 'unknown';
		let request = 0, settling, retryService;
		let portKey = '';
		function renderLinks(ports = []) {
			const key = JSON.stringify(ports);
			if (key === portKey) return;
			portKey = key;
			links.replaceChildren(...ports.map(({ port, tls, title }) =>
				E('a', { class: 'btn sbm-action', target: '_blank', rel: 'noopener noreferrer',
					href: (tls ? 'https://' : 'http://') + location.hostname + ':' + port + '/dashboard/' }, title)));
		}

		function showState(kind, text) {
			// The manager panel already shows progress while its installer holds the service lock.
			const changing = kind === 'pending';
			deferredState = changing && message.classList.contains('sbm-progress') ? text : null;
			if (deferredState) text = '';
			setText(state, text);
			const checking = pending === 'check';
			if (checking) check.setAttribute('aria-busy', 'true');
			else check.removeAttribute('aria-busy');
			wb.progress(check, checking, state);
			if (changing && !deferredState) power.setAttribute('aria-busy', 'true');
			else power.removeAttribute('aria-busy');
			wb.progress(power, changing && !deferredState, state);
			if (power.dataset?.state !== kind) power.setAttribute('data-state', kind);
		}

		// Anchor to the latest sample, so delayed browser ticks never accumulate drift.
		this.updateClock = () => {
			if (last) setText(uptime, formatUptime(last.uptime + Math.round((performance.now() - last.time) / 1000)));
		};

		function clearMetrics() {
			last = null;
			for (const node of [uptime, cpu, memory]) setText(node, '—');
		}

		// Keep controls locked until the post-action snapshot is applied. A poll
		// or tab resume arriving meanwhile must not supersede this request.
		function settleStatus() {
			settling = refresh().finally(() => { settling = null; });
			return settling;
		}
		async function refresh(forceInfo = false) {
			if (settling) return settling;
			const current = ++request;
			let status;
			try { status = await wb.status(); }
			catch (error) {
				if (current === request && !pending) {
					clearMetrics();
					running = null;
					setText(active, '—');
					showControls('unknown', '状态获取失败');
					syncControls();
					renderLinks();
					identity = 'unknown';
				}
				return;
			}
			if (current !== request) return;
			await update(status, forceInfo);
			// Only follow an interrupted service job once a normal status read
			// succeeds. Keep polling independently while its result is pending.
			if (current === request && retryService && !busy && !switching)
				retryService();
		}

		async function control(op, label, retry) {
			if (busy || switching) return;
			pending = op;
			setBusy(true);
			showState(op === 'check' ? service : 'pending', label);
			retryService = null;
			try {
				const result = retry ? await retry() : await wb.action(op);
				if (result?.retry) retryService = wb.guard(() => control(op, '确认中', result.retry));
				return result;
			} finally {
				if (pending === op) {
					pending = null;
					try { await settleStatus(); }
					finally { setBusy(false); }
				}
			}
		}

		async function update(s, forceInfo) {
			// A restart may briefly report no PID. Keep the last settled layout until
			// the action finishes, including changes initiated outside this page.
			const kind = s.state || (s.pid ? 'running' : 'stopped');
			if (pending && kind !== service && kind !== 'busy') {
				if (!s.pid) clearMetrics();
				return;
			}
			const now = performance.now();
			if (s.pid) {
				setText(cpu, last && last.pid === s.pid && s.uptime >= last.uptime &&
					s.ticks >= last.ticks && now > last.time ?
					((s.ticks - last.ticks) * 1000 / (now - last.time)).toFixed(1) + '%' : '—');
				setText(memory, (s.rss / 1024).toFixed(1) + ' MiB');
				last = { pid: s.pid, ticks: s.ticks, time: now, uptime: s.uptime };
				setText(uptime, formatUptime(s.uptime));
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
			setText(active, !s.pid ? '未运行' : (options[s.active] || s.active || '识别中'));
			setText(recent, (!switching && s.detail ? s.detail + ' · ' : '') + '最近操作 · ' + (s.message || '暂无记录'));
			syncControls();
			const current = (kind === 'running' ? s.pid : kind) + '/' + (s.revision || '');
			if (forceInfo || identity !== current) {
				if (identity != null && !switching) {
					const seq = request;
					// Never leave an old dashboard usable after a stop or core change.
					if (kind !== 'running') renderLinks();
					identity = 'loading';
					links.inert = true;
					const next = await readInfo();
					if (seq !== request) return;
					info = next;
				}
				if (!info) {
					identity = 'unknown';
					setText(version, '版本获取失败');
					renderLinks();
					return;
				}
				identity = current;
				syncLinks();
				setText(version, wb.coreVersion(info));
				renderLinks(kind === 'running' && Array.isArray(info.ports) ? info.ports : []);
			}
		}

		const message = E('span', { role: 'status' }, '当前版本 · ' + describe(installed));
		let busy = false, target = '', retryUpdate, updated = false;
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
			const notice = {
				running: '', stopped: '', busy: detail || '正在切换',
				failed: '启动失败或异常退出', unhealthy: '核心未就绪', unknown: '状态未知'
			};
			showState(switching ? 'pending' : service, service === 'unknown' && detail ? detail : notice[service]);
			if (controls !== groups[service]) {
				const on = isOn();
				power.setAttribute('aria-checked', String(on));
				power.title = on ? '停止服务' : '启动服务';
				restart.hidden = !on;
				metrics.hidden = !on;
				controls = groups[service];
				controlRow.replaceChildren(...controls);
			}
		}
		const upgrade = wb.managedButton('检查更新', async () => {
			if (busy || switching) return;
			if (updated) {
				if (window.confirm('刷新页面会丢弃所有标签页中未保存的内容，确定刷新吗？')) window.location.reload();
				return;
			}
			const wanted = retryUpdate?.wanted || target;
			const install = !!wanted;
			if (!retryUpdate && install && !window.confirm('确定更新 sing-box manager 和 LuCI 软件包至 ' + wanted + ' 吗？更新后端时会重启正在托管的核心。')) return;
			target = '';
			setBusy(true);
			message.classList.add('sbm-progress');
			wb.progress(message, true);
			message.textContent = retryUpdate ? '正在读取任务结果' : install ? '正在下载并校验软件包' : '正在检查管理器软件源';
			try {
				let result;
				try {
					result = retryUpdate ? await retryUpdate.retry() : await wb.action(install ? 'manager-upgrade' : 'manager-check', wanted, null,
						progress => { message.textContent = progress; });
				} catch (error) {
					result = { ok: false, message: error.message };
				}
				retryUpdate = result?.retry ? { wanted, retry: result.retry } : null;
				// APK may have installed both packages even when service recovery failed.
				// Read both independently of the job outcome, without ever repeating the job.
				const [versions] = await Promise.all([
					wb.managerInfo().catch(() => null), install || switching || result?.uncertain ? settleStatus() : null
				]);
				if (!versions?.manager || !versions.luci) {
					message.textContent = '版本待确认 · 请核对更新日志';
					return;
				}
				const current = '当前版本 · ' + describe(versions);
				const matched = install && versions.manager === wanted && versions.luci === wanted;
				if (result?.uncertain || !result) {
					message.textContent = current + ' · ' + (result?.message || '结果待确认，请查看更新日志');
				} else if (!result.ok) {
					const failure = matched ? (result.message?.includes('核心重启失败')
						? '软件包已更新，核心重启失败' : '软件包已更新，请核对服务和更新日志')
						: (install ? '更新失败' : '检查失败') + ' · 请查看更新日志';
					message.textContent = current + ' · ' + failure;
					throw new Error(result.message || failure);
				} else if (!install && (!result.message || (result.message === '已是最新' && versions.manager !== versions.luci))) {
					message.textContent = current + ' · 版本待确认，请重新检查';
				} else if (!install) {
					target = result.message === '已是最新' ? '' : result.message;
					message.textContent = current + (target ? ' · 可更新至 ' + target : ' · 已是最新');
				} else if (!matched) {
					message.textContent = current + ' · 安装结果待确认，请查看更新日志';
				} else {
					// Other SPA panes can still have unsaved edits or running jobs.
					updated = true;
					message.textContent = current + ' · 已更新';
				}
			} finally {
				wb.progress(message, false);
				message.classList.remove('sbm-progress');
				if (deferredState) showState('pending', deferredState);
				upgrade.textContent = updated ? '刷新页面' : retryUpdate ? '重新读取' : target ? '立即更新' : '重新检查';
				upgrade.classList.toggle('sbm-primary', updated || !!target);
				setBusy(false);
			}
		});
		function syncLinks() {
			links.inert = switching || identity === 'loading' || (!!pending && pending !== 'check');
		}
		function syncControls() {
			const dirty = draft !== saved;
			const missing = !!sources && !options[saved];
			const blocked = busy || switching;
			upgrade.disabled = blocked;
			save.disabled = blocked || !sources || !dirty;
			picker.inert = blocked || !sources;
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
			setText(hint, text);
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
			const next = await Promise.all([wb.files(), wb.subscriptions()]).catch(() => null);
			if (n !== generation) return;
			const items = choices(next);
			sources = next;
			if (JSON.stringify(items) !== JSON.stringify(options)) {
				options = items;
				renderPicker();
			}
			// Pair the version and dashboard links with the latest service snapshot.
			await refresh(true);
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
