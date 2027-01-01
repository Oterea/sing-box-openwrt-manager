'use strict';
'require baseclass';
'require uci';
'require ui';
'require tools.sing-box-openwrt-manager as wb';

function dateKey(date) {
	return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'),
		String(date.getDate()).padStart(2, '0')].join('-');
}

function timestamp(value) {
	if (!value) return '—';
	const now = new Date();
	const today = dateKey(now);
	now.setDate(now.getDate() - 1);
	const [day, time] = value.split(' ');
	if (!time) return day;
	const clock = time.slice(0, 5);
	if (day === today) return '今天 ' + clock;
	if (day === dateKey(now)) return '昨天 ' + clock;
	return day.slice(0, 4) === today.slice(0, 4) ? day.slice(5) + ' ' + clock : day;
}

// LuCI reuses a single modal. A slow read or save belongs to one opening only.
let dialogGeneration = 0, readGeneration = 0;
function closeDialog(session, owner) {
	if (session !== dialogGeneration || owner?.isConnected === false) return;
	++dialogGeneration;
	ui.hideModal();
}

function failureDialog(name, row) {
	const session = ++dialogGeneration;
	const fields = [
		['订阅名称', name],
		['最近尝试', row.attempt || '—'],
		['上次成功', row.update || '—']
	];
	const detail = row.detail || row.message || '未记录错误详情';
	const text = ['订阅更新失败', ...fields.map(([key, value]) => key + '  ' + value), '', '错误信息', detail].join('\n');
	ui.showModal('订阅更新失败', [
		wb.button('关闭', () => closeDialog(session), 'sbm-close'),
		E('dl', { class: 'sbm-failure-meta' }, fields.flatMap(([key, value]) =>
			[E('dt', {}, key), E('dd', {}, document.createTextNode(value))])),
		E('div', { class: 'sbm-failure-label' }, '错误信息'),
		E('pre', { class: 'sbm-failure-text', tabindex: 0 }, document.createTextNode(detail)),
		wb.row([wb.button('复制', () => wb.copyText(text, '错误详情'), 'sbm-primary')])
	], 'sbm-page', 'sbm-sub-dialog', 'sbm-failure-dialog');
}

async function local(op, id, data) {
	const r = await wb.profile(op, id, data || '');
	if (r.error || (op === 'read' ? r.data == null : !r.ok))
		throw new Error(r.error || '配置操作失败');
	return r.data;
}

const config = 'sing-box-openwrt-manager';

function subscriptionEditor(section, persist) {
	const session = ++dialogGeneration;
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
		if (!saving) closeDialog(session, name);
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
		form.inert = advanced.inert = true;
		try {
			await persist(id ? 'edit' : 'add', key, data);
			closeDialog(session, name);
		} catch (e) {
			error.textContent = e.message;
		} finally {
			saving = false;
			form.inert = advanced.inert = false;
		}
	}
	const form = E('div', { class: 'sbm-fields' }, [
		label('name', '订阅名称'), name,
		label('url', '订阅地址'), E('div', { class: 'sbm-secret' }, [address, reveal]),
		label('user_agent', 'User-Agent'), input('user_agent', 'sing-box'),
		label('prefer', '启动时'), prefer.render(),
		label('update_at', '每日更新时间'), input('update_at', 'HH:MM，留空关闭')
	]);
	ui.showModal(id ? '编辑订阅' : '添加订阅', [
		wb.button('关闭', cancel, 'sbm-close'), form,
		advanced, error,
		wb.row([wb.button('取消', cancel), wb.button('保存', save, 'sbm-primary')])
	], 'sbm-page', 'sbm-sub-dialog');
	(id ? address : name).focus();
}

async function editor(id, source, onCreate) {
	const session = ++dialogGeneration, read = readGeneration;
	const original = typeof source === 'string' ? source : await source();
	if (session !== dialogGeneration || read !== readGeneration) return;
	const name = E('input', { type: 'text', placeholder: '文件名（不含 .json）', maxlength: 64 });
	name.value = id;
	name.disabled = !!id;
	const area = E('textarea', { rows: 20, wrap: 'off', spellcheck: 'false', 'aria-label': '配置内容' });
	area.value = original;
	const initial = area.value;
	let saving = false;
	const cancel = () => closeDialog(session, name);
	ui.showModal(id ? '编辑本地配置' : '新建本地配置', [
		wb.button('关闭', cancel, 'sbm-close'),
		E('div', { class: 'sbm-editor' }, [name, area, wb.row([wb.button('取消', cancel),
			wb.button('保存文件', async () => {
				if (saving || session !== dialogGeneration) return;
				const filename = name.value;
				const data = area.value === initial ? original : area.value;
				if (!/^[a-zA-Z0-9_-]{1,64}$/.test(filename)) throw new Error('仅支持字母、数字、下划线和短横线');
				saving = name.readOnly = area.readOnly = true;
				try {
					if (!id && (await wb.files()).names.includes(filename)) throw new Error('同名文件已存在');
					await local('save', filename, data);
					cancel();
					if (!id) await onCreate();
				} finally {
					saving = name.readOnly = area.readOnly = false;
				}
			}, 'positive')])])
	], 'sbm-page', 'sbm-file-dialog');
}

return baseclass.extend({
	load: () => Promise.all([wb.files(), uci.load(config)]),
	render: async function([files]) {
		const summary = E('div', { class: 'sbm-sub-list' });
		let generation = 0, refreshing = null, previous, rows = {};
		let results = new Map();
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
				drawStatus();
				await wb.action('refresh', id, id && uci.get(config, id, 'label'));
			} finally {
				refreshing = null;
				await refreshStatus();
			}
		}
		function header(title, buttons) {
			return E('div', { class: 'sbm-sub-head' }, [
				E('h3', {}, title), wb.row(buttons)
			]);
		}
		const all = wb.managedButton('更新全部', () => update(''));
		function entry(section, row, nextResults) {
			const id = section['.name'];
			const running = refreshing === id || row.state === 'running';
			const state = running ? 'running' : row.state || 'idle';
			const labels = { ok: '更新成功', error: '更新失败', running: '更新中…', checked: '检查通过' };
			const label = labels[state] || '尚未更新';
			const name = section.label || id;
			const attempt = refreshing === id && row.state !== 'running' ? '' : row.attempt;
			const old = results.get(id);
			// A poll may change the attempt time without starting a new operation.
			// Keep the mounted ring, including its delay and current rotation.
			if (running && old?.result.classList.contains('is-running') && old.name === name) {
				old.section = section;
				old.time.title = attempt || '';
				old.time.textContent = timestamp(attempt);
				old.result.classList.toggle('sbm-progress', refreshing !== '');
				wb.progress(old.result, refreshing !== '');
				nextResults.set(id, old);
				return old.element;
			}
			const result = state === 'error'
				? E('button', { type: 'button', class: 'sbm-result is-error', title: '查看错误详情',
					'aria-haspopup': 'dialog', 'aria-label': name + ' 更新失败，查看错误详情',
					click: () => failureDialog(name, row) }, label)
				: E('span', { class: 'sbm-result is-' + state }, label);
			if (running && refreshing !== '') {
				result.classList.add('sbm-progress');
				wb.progress(result, true);
			}

			// Replacing the row can change a label into a details button. Carry over
			// just its visible color, leaving the new text and click target live.
			const prior = old?.result;
			if (prior && !prior.classList.contains('is-' + state) && result.animate &&
				window.matchMedia('(prefers-reduced-motion: no-preference)').matches && prior.getClientRects().length) {
				result.animate([{ color: getComputedStyle(prior).color, offset: 0 }], { duration: 180, easing: 'ease-out' });
			}
			const refresh = wb.managedButton('更新', () => update(id));
			refresh.disabled = running || refreshing !== null;
			const time = E('span', { class: 'sbm-sub-time', title: attempt || '' }, timestamp(attempt));
			const entry = { name, section, result, time };
			entry.element = E('div', { class: 'sbm-sub-entry' }, [
				E('span', { class: 'sbm-sub-name', title: name }, document.createTextNode(name)),
				result, time,
				wb.row([refresh, wb.button('编辑', () => subscriptionEditor(entry.section, persist)),
					wb.button('删除', () => remove(id, name), 'negative')])
			]);
			nextResults.set(id, entry);
			return entry.element;
		}
		async function refreshStatus() {
			const request = ++generation;
			try {
				const next = await wb.subscriptions();
				if (request === generation) rows = next.rows;
			} finally {
				// Restore the buttons even when the post-update status request fails.
				if (request === generation) drawStatus();
			}
		}
		function drawStatus() {
			const sections = uci.sections(config, 'subscription');
			all.hidden = sections.length < 2;
			all.disabled = !sections.length || refreshing !== null || sections.some(s => rows[s['.name']]?.state === 'running');
			all.setAttribute('aria-busy', String(refreshing === ''));
			wb.progress(all, refreshing === '');
			const snapshot = JSON.stringify([rows, refreshing, dateKey(new Date())]);
			if (snapshot === previous) return;
			previous = snapshot;
			const nextResults = new Map();
			const entries = sections.map(s => entry(s, rows[s['.name']] || {}, nextResults));
			for (const [id, old] of results)
				if (nextResults.get(id) !== old) wb.progress(old.result, false);
			// Replacing even an unchanged child restarts its CSS animation.
			if (entries.length && entries.length === results.size &&
				Array.from(results.keys()).every((id, i) => sections[i]['.name'] === id)) {
				entries.forEach((node, i) => {
					if (node !== summary.children[i]) summary.replaceChild(node, summary.children[i]);
				});
			} else {
				summary.replaceChildren(...(entries.length ? entries : [E('p', { class: 'sbm-empty' }, '暂无远程订阅。')]));
			}
			results = nextResults;
		}
		await refreshStatus();
		this.tick = refreshStatus;
		const upload = E('input', { type: 'file', hidden: true, accept: '.json,application/json', 'aria-label': '选择本地配置文件' });
		upload.addEventListener('change', wb.guard(async () => {
			const file = upload.files[0];
			upload.value = '';
			if (file) await editor('', () => file.text(), refreshFiles);
		}));
		const list = E('div', { class: 'sbm-file-list' }, []);
		function drawFiles(files) {
			list.replaceChildren(
				...(!files.names.length ? [E('p', { class: 'sbm-empty' }, '暂无本地配置。')] : []),
				...files.names.map(id => E('div', { class: 'sbm-file-entry' }, [
					E('span', { class: 'sbm-file-name' }, document.createTextNode(id + '.json')),
					wb.row([
						wb.button('编辑', () => editor(id, () => local('read', id))),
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
		// Cancel pending opens, but let an already open dialog keep its draft and close normally.
		this.suspend = () => { ++readGeneration; };
		this.resume = () => Promise.all([refreshFiles(), refreshStatus()]);
		drawFiles(files);
		return wb.page('配置管理', [
			wb.panel('', [
				header('远程订阅', [
					wb.button('添加订阅', () => subscriptionEditor(null, persist), 'sbm-primary'), all
				]), summary
			]),
			wb.panel('', [
				header('本地配置', [
					wb.button('新建配置', () => editor('', '{}', refreshFiles), 'sbm-primary'),
					wb.button('导入配置', () => upload.click())
				]), upload, list
			])
		]);
	}
});
