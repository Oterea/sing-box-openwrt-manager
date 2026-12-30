'use strict';
'require view';
'require form';
'require uci';
'require ui';
'require poll';
'require tools.sing-box-openwrt-manager as wb';

function quotaText(q) {
	if (!q) return '';
	const bytes = n => {
		let unit = 0;
		while (n >= 1024 && unit < 4) { n /= 1024; unit++; }
		return n.toFixed(2) + ' ' + ['B', 'KiB', 'MiB', 'GiB', 'TiB'][unit];
	};
	const parts = [];
	const used = (q.upload || 0) + (q.download || 0);
	if (q.upload != null || q.download != null) {
		parts.push('已用 ' + bytes(used));
		if (q.total > 0) parts[0] += ' / ' + bytes(q.total);
		if (q.total > 0) parts.push('剩余 ' + bytes(Math.max(0, q.total - used)));
	} else if (q.total > 0) parts.push('总量 ' + bytes(q.total));
	if (q.expire > 0) parts.push('到期 ' + new Date(q.expire * 1000).toLocaleString());
	if (q.updated) parts.push('用量更新于 ' + q.updated);
	return parts.join(' · ');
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
	const name = input('name', '字母、数字或下划线', id || '');
	name.readOnly = !!id;
	name.maxLength = 64;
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
		const key = id || name.value.trim();
		if (!/^[a-zA-Z0-9_]{1,64}$/.test(key)) return invalid('name', '订阅名限 1 至 64 位字母、数字和下划线');
		if (!id && uci.get(config, key)) return invalid('name', '名称已被使用');
		const data = { prefer: prefer.getValue(), auto_apply: auto.checked ? '1' : '0' };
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
		E('button', { type: 'button', class: 'sbm-close', 'aria-label': '关闭', click: cancel }, '×'),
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

function editor(id, original) {
	const name = E('input', { type: 'text', placeholder: '文件名（不含 .json）', maxlength: 64 });
	name.value = id;
	name.disabled = !!id;
	const area = E('textarea', { rows: 20, wrap: 'off', spellcheck: 'false',
		style: 'width:100%;font-family:monospace' });
	area.value = original;
	const initial = area.value;
	ui.showModal(id ? '编辑本地配置' : '新建本地配置', [
		E('div', { class: 'sbm-editor' }, [name, area, wb.row([wb.button('取消', () => ui.hideModal()),
			wb.button('保存文件', async () => {
				if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name.value)) throw new Error('仅支持字母、数字、下划线和短横线');
				if (!id && (await wb.files()).names.includes(name.value)) throw new Error('同名文件已存在');
				await local('save', name.value, area.value === initial ? original : area.value);
				ui.hideModal();
				if (!id) location.reload();
			}, 'positive')])])
	]);
}

return view.extend({
	load: () => Promise.all([wb.files(), uci.load(config)]),
	render: async function([files]) {
		const m = new form.Map(config);
		const main = m.section(form.NamedSection, 'main', 'settings');
		const choice = main.option(form.RichListValue, 'profile', '选用配置');
		choice.optional = true;
		// LuCI redraws the form after adding/removing sections without
		// rerunning view.render(). Read the current UCI sections on each draw.
		choice.transformChoices = function() {
			const options = { '': '未选择' };
			for (const id of files.names) options['file:' + id] = '本地 · ' + id;
			for (const s of uci.sections(config, 'subscription'))
				options['subscription:' + s['.name']] = '订阅 · ' + s['.name'];
			this.keylist = Object.keys(options);
			return options;
		};

		const summary = E('div', { class: 'sbm-sub-list' });
		let generation = 0, refreshing = null, previous;
		async function persist(op, id, data) {
			const result = await wb.subscription(op, id, JSON.stringify(data || {}));
			if (!result.ok) throw new Error(result.error || '保存订阅失败');
			const selected = choice.formvalue('main');
			uci.unload(config);
			await uci.load(config);
			previous = null;
			await m.render();
			if (selected != null) choice.getUIElement('main').setValue(selected);
			await refreshStatus();
		}
		async function remove(id) {
			const state = await wb.status();
			if ([state.selected, state.active, choice.formvalue('main')].includes('subscription:' + id))
				throw new Error('请先切换配置并应用，再删除此订阅');
			if (window.confirm('确定删除订阅 ' + id + ' 吗？')) await persist('delete', id);
		}
		async function update(id) {
			if (refreshing !== null) return;
			refreshing = id;
			try {
				await refreshStatus();
				await wb.action('refresh', id);
			} finally {
				refreshing = null;
				await refreshStatus();
			}
		}
		const all = wb.button('更新全部', () => update(''));
		function entry(section, row, active) {
			const id = section['.name'];
			const running = refreshing === id || row.state === 'running';
			const state = running ? 'running' : row.state || 'idle';
			const title = E('div', { class: 'sbm-sub-name' }, [
				E('i', { class: 'sbm-dot is-' + state, 'aria-hidden': 'true' }),
				E('span', {}, document.createTextNode(id))
			]);
			if (active === 'subscription:' + id) title.append(E('span', { class: 'sbm-tag' }, '使用中'));
			const info = E('div', { class: 'sbm-sub-info' }, [title]);
			const quota = quotaText(row.quota);
			if (quota) info.append(E('p', {}, document.createTextNode(quota)));
			const last = state === 'error' && row.update ? '上次成功 ' + row.update : '';
			const message = running ? '更新中…' :
				[row.attempt, row.message || '尚未更新', last].filter(Boolean).join(' · ');
			info.append(E('p', { class: state === 'error' ? 'sbm-error' : '' }, document.createTextNode(message)));
			const refresh = wb.button('更新', () => update(id));
			refresh.disabled = running || refreshing !== null;
			return E('div', { class: 'sbm-sub-entry' }, [
				info, wb.row([refresh, wb.button('编辑', () => subscriptionEditor(section, persist)),
					wb.button('删除', () => remove(id), 'negative')])
			]);
		}
		async function refreshStatus() {
			const request = ++generation;
			const [{ rows }, state] = await Promise.all([wb.subscriptions(), wb.status()]);
			if (request !== generation) return;
			const sections = uci.sections(config, 'subscription');
			all.disabled = !sections.length || refreshing !== null;
			all.textContent = refreshing === '' ? '更新中…' : '更新全部';
			const snapshot = JSON.stringify([rows, state.active, refreshing]);
			if (snapshot === previous) return;
			previous = snapshot;
			const entries = sections.map(s => entry(s, rows[s['.name']] || {}, state.active));
			summary.replaceChildren(...(entries.length ? entries : [E('p', {}, '暂无订阅')]));
		}
		await refreshStatus();
		poll.add(refreshStatus, 5);
		const upload = E('input', { type: 'file', accept: '.json,application/json', 'aria-label': '选择本地配置文件' });
		upload.addEventListener('change', wb.guard(async () => {
			const file = upload.files[0];
			if (file) editor('', await file.text());
			upload.value = '';
		}));
		return wb.page('配置管理', [
			wb.panel('', [await m.render()]),
			wb.panel('', [
				E('div', { class: 'sbm-sub-head' }, [
					E('h3', {}, '远程订阅'),
					wb.row([wb.button('添加订阅', () => subscriptionEditor(null, persist), 'sbm-primary'), all])
				]), summary
			]),
			wb.panel('', [
				E('div', { class: 'sbm-sub-head' }, [
					E('h3', {}, '本地配置'), wb.row([wb.button('新建', () => editor('', '{}')), upload])
				]),
				...files.names.map(id => wb.row([E('span', { class: 'sbm-file-name' }, id + '.json'),
					wb.button('编辑', async () => editor(id, await local('read', id))),
					wb.button('下载', async () => wb.download(id + '.json', await local('read', id))),
					wb.button('删除', async () => {
						if (confirm('删除 ' + id + '.json？')) {
							await local('delete', id);
							location.reload();
						}
					}, 'negative')]))
			])
		]);
	}
});
