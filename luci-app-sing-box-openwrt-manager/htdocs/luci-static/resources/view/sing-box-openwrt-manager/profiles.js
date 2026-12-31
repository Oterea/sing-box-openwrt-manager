'use strict';
'require baseclass';
'require uci';
'require ui';
'require tools.sing-box-openwrt-manager as wb';

function dateKey(date) {
	return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'),
		String(date.getDate()).padStart(2, '0')].join('-');
}

function timestamp(label, value) {
	const now = new Date();
	const today = dateKey(now);
	now.setDate(now.getDate() - 1);
	const [day, time] = value.split(' ');
	const short = day === today ? time : day === dateKey(now) ? '昨天 ' + time : value;
	return E('p', { title: value }, label + short);
}

function showQuota(info, q, attempt) {
	if (!q) return;
	const bytes = n => {
		let unit = 0;
		while (n >= 1024 && unit < 4) { n /= 1024; unit++; }
		return Number(n.toFixed(2)) + ' ' + ['B', 'KiB', 'MiB', 'GiB', 'TiB'][unit];
	};
	const used = (q.upload || 0) + (q.download || 0);
	const measured = q.upload != null || q.download != null;
	const quota = E('div', { class: 'sbm-quota' }, []);
	if (measured) quota.append(E('span', {}, '已用 ' + bytes(used)));
	if (q.total > 0) {
		quota.append(E('span', { class: measured ? 'sbm-total' : '' }, '总量 ' + bytes(q.total)));
		if (measured) quota.append(
			E('span', { class: 'sbm-remaining' }, '剩余 ' + bytes(Math.max(0, q.total - used))),
			E('progress', { class: 'sbm-usage', 'aria-label': '流量用量',
				max: q.total, value: Math.min(used, q.total) }));
	}
	if (q.expire > 0) quota.append(E('span', { class: 'sbm-expiry' }, '到期 ' + dateKey(new Date(q.expire * 1000))));
	if (!measured && !(q.total > 0 || q.expire > 0)) return;
	info.append(quota);
	if (q.updated && q.updated !== attempt) info.append(timestamp('用量更新于 ', q.updated));
}

async function local(op, id, data) {
	const r = await wb.profile(op, id, data || '');
	if (r.error || (op === 'read' ? r.data == null : !r.ok))
		throw new Error(r.error || '配置操作失败');
	return r.data;
}

const config = 'sing-box-openwrt-manager';

function subscriptionEditor(section, persist) {
	const id = section?.['.name'];
	const fields = {};
	function input(key, placeholder, fallback = '', type = 'text') {
		const node = E('input', { id: 'sbm-' + key, type, placeholder, autocomplete: 'off' });
		node.value = section?.[key] ?? fallback;
		fields[key] = node;
		return node;
	}
	function label(key, text) {
		return E('label', { for: 'sbm-' + key }, text);
	}
	const name = input('name', '例如：香港 - 主力', section?.label || id || '');
	name.maxLength = 128;
	const address = input('url', 'https://…', '', 'password');
	address.spellcheck = false;
	const reveal = E('button', {
		type: 'button', class: 'sbm-action sbm-reveal',
		'aria-controls': address.id, 'aria-label': '显示订阅地址', 'aria-pressed': 'false',
		click: () => {
			const show = address.type === 'password';
			address.type = show ? 'text' : 'password';
			reveal.textContent = show ? '隐藏' : '显示';
			reveal.setAttribute('aria-pressed', String(show));
			reveal.setAttribute('aria-label', reveal.textContent + '订阅地址');
		}
	}, '显示');
	const prefer = new ui.Dropdown(section?.prefer || 'cache', {
		cache: '优先缓存', remote: '优先下载，失败时用缓存'
	}, { id: 'sbm-prefer', optional: false, sort: false });
	const auto = E('input', { id: 'sbm-auto', type: 'checkbox' });
	auto.checked = section?.auto_apply === '1';
	const advanced = E('details', {}, [
		E('summary', {}, '高级设置'),
		E('div', { class: 'sbm-fields' }, [
			label('timeout', '请求超时（秒）'), input('timeout', '1–120', '30'),
			label('retries', '重试次数'), input('retries', '0–3', '1'),
			label('update_cron', '更新 Cron'), input('update_cron', '优先于每日更新时间'),
			label('auto', '更新后自动应用'),
			E('div', { class: 'sbm-auto' }, [auto, E('span', {}, '仅在选用此订阅且服务运行时生效')])
		])
	]);
	const error = E('div', { class: 'sbm-form-error', role: 'alert' });
	let saving = false;
	function cancel() {
		if (!saving) ui.hideModal();
	}
	function invalid(key, message) {
		if (advanced.contains(fields[key])) advanced.open = true;
		error.textContent = message;
		fields[key].focus();
	}
	async function save() {
		if (saving) return;
		const title = name.value.trim();
		if (!title || Array.from(title).length > 64 || /[\x00-\x1f\x7f<>]/.test(title))
			return invalid('name', '订阅名限 1 至 64 个字符，不能包含尖括号或控制字符');
		if (uci.sections(config, 'subscription').some(s => s['.name'] !== id && (s.label || s['.name']) === title))
			return invalid('name', '名称已被使用');
		const key = id || (/^[a-zA-Z0-9_]+$/.test(title) && !uci.get(config, title) ? title : '');
		const data = { label: title, prefer: prefer.getValue(), auto_apply: auto.checked ? '1' : '0' };
		for (const field of ['url', 'user_agent', 'timeout', 'retries', 'update_at', 'update_cron'])
			data[field] = fields[field].value.trim();
		if (!/^https?:\/\/[^\s\x22\\]+$/.test(data.url)) return invalid('url', '需要 HTTP 或 HTTPS 地址');
		if (data.update_at && !/^([01]\d|2[0-3]):[0-5]\d$/.test(data.update_at))
			return invalid('update_at', '请输入 HH:MM');
		if (!/^\d+$/.test(data.timeout) || +data.timeout < 1 || +data.timeout > 120)
			return invalid('timeout', '请求超时范围为 1 至 120 秒');
		if (!/^[0-3]$/.test(data.retries)) return invalid('retries', '重试次数范围为 0 至 3');
		data.timeout = String(+data.timeout);
		data.update_cron = data.update_cron.replace(/\s+/g, ' ');
		const valid = wb.validateCron(data.update_cron);
		if (valid !== true) return invalid('update_cron', valid);
		saving = true;
		try {
			await persist(id ? 'edit' : 'add', key, data);
			ui.hideModal();
		} catch (e) {
			error.textContent = e.message;
		} finally {
			saving = false;
		}
	}
	ui.showModal(id ? '编辑订阅' : '添加订阅', [
		wb.button('关闭', cancel, 'sbm-close'),
		E('div', { class: 'sbm-fields' }, [
			label('name', '订阅名称'), name,
			label('url', '订阅地址'), E('div', { class: 'sbm-secret' }, [address, reveal]),
			label('user_agent', 'User-Agent'), input('user_agent', 'sing-box'),
			label('prefer', '启动时'), prefer.render(),
			label('update_at', '每日更新时间'), input('update_at', 'HH:MM，留空关闭')
		]),
		advanced, error,
		wb.row([wb.button('取消', cancel), wb.button('保存', save, 'sbm-primary')])
	], 'sbm-page', 'sbm-sub-dialog');
	(id ? address : name).focus();
}

function editor(id, original, onCreate) {
	const name = E('input', { type: 'text', placeholder: '文件名（不含 .json）', maxlength: 64 });
	name.value = id;
	name.disabled = !!id;
	const area = E('textarea', { rows: 20, wrap: 'off', spellcheck: 'false', 'aria-label': '配置内容' });
	area.value = original;
	const initial = area.value;
	const cancel = () => ui.hideModal();
	ui.showModal(id ? '编辑本地配置' : '新建本地配置', [
		wb.button('关闭', cancel, 'sbm-close'),
		E('div', { class: 'sbm-editor' }, [name, area, wb.row([wb.button('取消', cancel),
			wb.button('保存文件', async () => {
				if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name.value)) throw new Error('仅支持字母、数字、下划线和短横线');
				if (!id && (await wb.files()).names.includes(name.value)) throw new Error('同名文件已存在');
				await local('save', name.value, area.value === initial ? original : area.value);
				ui.hideModal();
				if (!id) await onCreate();
			}, 'positive')])])
	], 'sbm-page', 'sbm-file-dialog');
}

return baseclass.extend({
	load: () => Promise.all([wb.files(), uci.load(config)]),
	render: async function([files]) {
		const summary = E('div', { class: 'sbm-sub-list' });
		let generation = 0, refreshing = null, previous;
		async function persist(op, id, data) {
			const result = await wb.subscription(op, id, JSON.stringify(data || {}));
			if (!result.ok) throw new Error(result.error || '保存订阅失败');
			uci.unload(config);
			await uci.load(config);
			previous = null;
			await refreshStatus();
		}
		async function remove(id, title) {
			const state = await wb.status();
			if ([state.selected, state.active].includes('subscription:' + id))
				throw new Error('请先在「运行状态」切换配置并应用，再删除此订阅');
			if (window.confirm('确定删除订阅 ' + title + ' 吗？')) await persist('delete', id);
		}
		async function update(id) {
			if (refreshing !== null) return;
			refreshing = id;
			try {
				await refreshStatus();
				await wb.action('refresh', id, id && uci.get(config, id, 'label'));
			} finally {
				refreshing = null;
				await refreshStatus();
			}
		}
		const count = E('span', { class: 'sbm-count' });
		function header(title, total, buttons) {
			return E('div', { class: 'sbm-sub-head' }, [
				E('h3', {}, [title, total]), wb.row(buttons)
			]);
		}
		const all = wb.button('更新全部', () => update(''));
		function entry(section, row) {
			const id = section['.name'];
			const running = refreshing === id || row.state === 'running';
			const state = running ? 'running' : row.state || 'idle';
			const labels = { ok: '更新成功', error: '更新失败', running: '更新中…', checked: '检查通过' };
			const label = labels[state] || '尚未更新';
			const title = E('div', { class: 'sbm-sub-name' }, [
				E('strong', {}, document.createTextNode(section.label || id)),
				E('span', { class: 'sbm-result is-' + state }, label)
			]);
			const info = E('div', { class: 'sbm-sub-info' }, []);
			if (row.message && !running && state !== 'ok' && row.message !== label && state !== 'checked')
				info.append(E('p', { class: state === 'error' ? 'sbm-error' : '' }, document.createTextNode(row.message)));
			if (row.attempt && !(refreshing === id && row.state !== 'running'))
				info.append(timestamp(state === 'ok' ? '更新于 ' : '最近尝试 ', row.attempt));
			if (row.update && state !== 'ok') info.append(timestamp('上次成功 ', row.update));
			showQuota(info, row.quota, row.attempt);
			const refresh = wb.button('更新', () => update(id));
			refresh.disabled = running || refreshing !== null;
			return E('div', { class: 'sbm-sub-entry' }, [
				title, info, wb.row([refresh, wb.button('编辑', () => subscriptionEditor(section, persist)),
					wb.button('删除', () => remove(id, section.label || id), 'negative')])
			]);
		}
		async function refreshStatus() {
			const request = ++generation;
			const { rows } = await wb.subscriptions();
			if (request !== generation) return;
			const sections = uci.sections(config, 'subscription');
			count.textContent = '(' + sections.length + ')';
			all.hidden = sections.length < 2;
			all.disabled = !sections.length || refreshing !== null || sections.some(s => rows[s['.name']]?.state === 'running');
			all.textContent = refreshing === '' ? '更新中…' : '更新全部';
			const snapshot = JSON.stringify([rows, refreshing, dateKey(new Date())]);
			if (snapshot === previous) return;
			previous = snapshot;
			const entries = sections.map(s => entry(s, rows[s['.name']] || {}));
			summary.replaceChildren(...(entries.length ? entries : [E('p', { class: 'sbm-empty' }, '暂无远程订阅。')]));
		}
		await refreshStatus();
		this.tick = refreshStatus;
		const upload = E('input', { type: 'file', hidden: true, accept: '.json,application/json', 'aria-label': '选择本地配置文件' });
		upload.addEventListener('change', wb.guard(async () => {
			const file = upload.files[0];
			if (file) editor('', await file.text(), refreshFiles);
			upload.value = '';
		}));
		const fileCount = E('span', { class: 'sbm-count' });
		const list = E('div', {}, []);
		function drawFiles(files) {
			fileCount.textContent = '(' + files.names.length + ')';
			list.replaceChildren(
				...(!files.names.length ? [E('p', { class: 'sbm-empty' }, '暂无本地配置。')] : []),
				...files.names.map(id => E('div', { class: 'sbm-file-entry' }, [
					E('span', { class: 'sbm-file-name' }, document.createTextNode(id + '.json')),
					wb.row([
						wb.button('编辑', async () => editor(id, await local('read', id))),
						wb.button('下载', async () => wb.download(id + '.json', await local('read', id))),
						wb.button('删除', async () => {
							if (confirm('删除 ' + id + '.json？')) {
								await local('delete', id);
								await refreshFiles();
							}
						}, 'negative')
					])
				]))
			);
		}
		let fileRequest = 0;
		async function refreshFiles() {
			const n = ++fileRequest;
			const next = await wb.files();
			if (n === fileRequest) drawFiles(next);
		}
		this.resume = () => Promise.all([refreshFiles(), refreshStatus()]);
		drawFiles(files);
		return wb.page('配置管理', [
			wb.panel('', [
				header('远程订阅', count, [
					wb.button('添加订阅', () => subscriptionEditor(null, persist), 'sbm-primary'), all
				]), summary
			]),
			wb.panel('', [
				header('本地配置', fileCount, [
					wb.button('新建', () => editor('', '{}', refreshFiles), 'sbm-primary'),
					wb.button('导入 JSON', () => upload.click())
				]), upload, list
			])
		]);
	}
});
