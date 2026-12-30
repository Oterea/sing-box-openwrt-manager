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
		if (q.total > 0) parts.push('剩余 ' + bytes(Math.max(0, q.total - used)));
	}
	if (q.total > 0) parts.push('总量 ' + bytes(q.total));
	if (q.expire > 0) parts.push('到期 ' + new Date(q.expire * 1000).toLocaleString());
	parts.push('用量更新于 ' + q.updated);
	return parts.join(' · ');
}

async function local(op, id, data) {
	const r = await wb.profile(op, id, data || '');
	if (r.error || (op === 'read' ? r.data == null : !r.ok))
		throw new Error(r.error || '配置操作失败');
	return r.data;
}

// Keep LuCI's bound field and validation, replacing only the reveal control.
function subscriptionWidget(render) {
	return function(...args) {
		const widget = render.apply(this, args);
		const input = widget.querySelector('input.cbi-input-password');
		const button = widget.querySelector('button');
		if (!input || !button) return widget;
		input.type = 'password';
		input.autocomplete = 'off';
		input.spellcheck = false;
		input.parentElement.classList.add('sbm-secret');
		const toggle = E('button', {
			type: 'button', class: 'sbm-action sbm-reveal',
			'aria-controls': input.id, 'aria-label': '显示订阅地址', 'aria-pressed': 'false',
			click: () => {
				const show = input.type === 'password';
				input.type = show ? 'text' : 'password';
				toggle.textContent = show ? '隐藏' : '显示';
				toggle.setAttribute('aria-pressed', String(show));
				toggle.setAttribute('aria-label', toggle.textContent + '订阅地址');
			}
		}, '显示');
		button.replaceWith(toggle);
		return widget;
	};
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
	load: () => Promise.all([wb.files(), uci.load('sing-box-openwrt-manager')]),
	render: async function([files]) {
		const m = new form.Map('sing-box-openwrt-manager', '',
			'请使用完整的 JSON 配置。保存并应用后，到「运行状态」检查配置并启动。');
		const main = m.section(form.NamedSection, 'main', 'settings');
		const choice = main.option(form.RichListValue, 'profile', '选用配置');
		// LuCI redraws the form after adding/removing sections without
		// rerunning view.render(). Read the current UCI sections on each draw.
		choice.transformChoices = function() {
			const options = { '': '未选择' };
			for (const id of files.names) options['file:' + id] = '本地 · ' + id;
			for (const s of uci.sections('sing-box-openwrt-manager', 'subscription'))
				options['subscription:' + s['.name']] = '订阅 · ' + s['.name'];
			this.keylist = Object.keys(options);
			return options;
		};

		const section = m.section(form.TypedSection, 'subscription', '远程订阅',
			'订阅名限 1–64 个字母、数字或下划线。请先保存，再选择或更新订阅。');
		section.anonymous = false;
		section.addremove = true;
		const renderAdd = section.renderSectionAdd;
		section.renderSectionAdd = function(...args) {
			const row = renderAdd.apply(this, args);
			const name = row.querySelector('.cbi-section-create-name');
			if (name) {
				name.placeholder = '订阅名称';
				name.setAttribute('aria-label', '订阅名称');
			}
			return row;
		};
		const add = section.handleAdd, remove = section.handleRemove;
		section.handleAdd = wb.guard(function(ev, name) {
			if (!/^[a-zA-Z0-9_]{1,64}$/.test(name || ''))
				throw new Error('订阅名限 1 至 64 位字母、数字和下划线');
			return add.call(this, ev, name);
		});
		section.handleRemove = wb.guard(async function(id, ev) {
			const state = await wb.status();
			const key = 'subscription:' + id;
			if ([state.selected, state.active, choice.formvalue('main')].includes(key))
				throw new Error('请先切换配置并应用，再删除此订阅');
			return remove.call(this, id, ev);
		});
		const url = section.option(form.Value, 'url', '订阅地址');
		url.placeholder = 'https://…';
		url.password = true;
		url.renderWidget = subscriptionWidget(url.renderWidget);
		url.rmempty = false;
		url.validate = (_, v) => /^https?:\/\/[^\s\x22\\]+$/.test(v) || '需要 HTTP 或 HTTPS 地址';
		section.option(form.Value, 'user_agent', 'User-Agent').placeholder = 'sing-box';
		const pref = section.option(form.RichListValue, 'prefer', '启动时');
		pref.value('cache', '优先缓存');
		pref.value('remote', '优先下载，失败时用缓存');
		pref.default = 'cache';
		for (const [key, title, range, def] of [
			['timeout', '请求超时（秒）', '1,120', '30'], ['retries', '重试次数', '0,3', '1']
		]) {
			const o = section.option(form.Value, key, title);
			o.datatype = 'range(' + range + ')';
			o.default = def;
		}
		const time = section.option(form.Value, 'update_at', '每日更新时间（留空关闭）');
		time.placeholder = '03:00';
		time.validate = (_, v) => !v || /^([01]\d|2[0-3]):[0-5]\d$/.test(v) || '请输入 HH:MM';
		wb.cron(section, form, 'update_cron', '更新 Cron（优先）', '0 */6 * * *');
		section.option(form.Flag, 'auto_apply', '更新后自动应用', '仅在选用此订阅且服务运行时生效。').default = '0';
		const update = section.option(form.Button, '_refresh', '手动更新');
		update.inputtitle = '立即更新';
		update.onclick = wb.guard((_, id) => wb.action('refresh', id));
		const summary = E('div', {});
		async function refreshStatus() {
			const { rows } = await wb.subscriptions();
			const entries = Object.entries(rows);
			if (!entries.length) {
				summary.replaceChildren(E('p', { class: 'sbm-empty' }, '暂无更新记录'));
				return;
			}
			summary.replaceChildren(...entries.map(([id, row]) => {
				const text = [id, row.attempt || '尚未更新', row.message,
					row.update && '上次成功 ' + row.update, quotaText(row.quota)].filter(Boolean).join(' · ');
				return E('p', { style: row.state === 'error' ? 'color:var(--error-color,#c44)' : '' },
					document.createTextNode(text));
			}));
		}
		await refreshStatus();
		poll.add(refreshStatus, 5);
		const upload = E('input', { type: 'file', accept: '.json,application/json' });
		upload.addEventListener('change', wb.guard(async () => {
			const file = upload.files[0];
			if (file) editor('', await file.text());
			upload.value = '';
		}));
		return wb.page('配置管理', [
			wb.panel('', [await m.render()]),
			wb.panel('订阅更新状态', [
				summary, wb.row([wb.button('更新全部订阅', () => wb.action('refresh'))])
			]),
			wb.panel('本地配置', [
				E('p', {}, '新增或删除文件会刷新页面，请先保存其他更改。'),
				wb.row([wb.button('新建', () => editor('', '{}')), upload]),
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
