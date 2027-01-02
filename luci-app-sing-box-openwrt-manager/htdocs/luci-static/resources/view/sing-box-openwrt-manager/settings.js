'use strict';
'require baseclass';
'require dom';
'require form';
'require ui';
'require tools.sing-box-openwrt-manager as wb';

const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const pad = n => String(n).padStart(2, '0');
const validTime = value => /^([01]\d|2[0-3]):[0-5]\d$/.test(value);

function readPlan(cron, at) {
	const value = cron.trim();
	const parts = value.match(/^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+([0-7]|\*)$/);
	const plan = { enabled: value || at ? '1' : '0', mode: 'daily', time: at || '04:00', day: '1', cron };
	if (parts && wb.validateCron(value) === true) {
		plan.time = pad(parts[2]) + ':' + pad(parts[1]);
		if (parts[3] !== '*') {
			plan.mode = 'weekly';
			plan.day = String(+parts[3] % 7);
		}
	} else if (value) plan.mode = 'custom';
	return plan;
}

function describePlan(plan) {
	if (plan.enabled !== '1') return '';
	if (plan.mode === 'custom') {
		if (!plan.cron || wb.validateCron(plan.cron) !== true) return '';
		const simple = readPlan(plan.cron, '');
		if (simple.mode !== 'custom') return describePlan(simple);
		const range = plan.cron.trim().match(/^(\d+)\s+(\d+)\s+\*\s+\*\s+([0-7])-([0-7])$/);
		if (!range) {
			const step = plan.cron.trim().match(/^(\d+)\s+\*\/(\d+)\s+\*\s+\*\s+\*$/);
			if (!step) return '';
			const times = [];
			for (let h = 0; h < 24; h += +step[2]) times.push(pad(h) + ':' + pad(step[1]));
			return '每天 ' + times.join('、') + ' 执行';
		}
		return weekdays[range[3] % 7] + '至' + weekdays[range[4] % 7] + ' ' + pad(range[2]) + ':' + pad(range[1]) + ' 执行';
	}
	if (!validTime(plan.time)) return '';
	return (plan.mode === 'weekly' ? '每' + weekdays[plan.day] : '每天') + ' ' + plan.time + ' 执行';
}

// The controls are virtual. Only the existing *_cron and restart_at keys are persisted.
function schedule(main, key, title) {
	const enabled = '_' + key + '_enabled', mode = '_' + key + '_mode';
	const fields = {};
	function read(id) {
		const get = name => main.map.data.get(main.map.config, id, name) || '';
		return readPlan(get(key + '_cron'), key === 'restart' ? get('restart_at') : '');
	}
	function add(type, name, label) {
		const field = main.taboption('schedule', type, name === 'cron' ? key + '_cron' : '_' + key + '_' + name, label);
		field.load = id => read(id)[name];
		field.parse = () => Promise.resolve();
		fields[name] = field;
		return field;
	}
	const toggle = add(form.Flag, 'enabled', title);
	const choice = add(form.RichListValue, 'mode', '执行方式');
	choice.value('daily', '每天');
	choice.value('weekly', '每周');
	choice.value('custom', '自定义 Cron');
	choice.depends(enabled, '1');
	const day = add(form.RichListValue, 'day', '星期');
	for (const n of [1,2,3,4,5,6,0]) day.value(String(n), weekdays[n]);
	day.depends({ [enabled]: '1', [mode]: 'weekly' });
	const time = add(form.Value, 'time', '执行时间');
	time.placeholder = 'HH:MM';
	time.rmempty = false;
	time.validate = (_, v) => validTime(v) || '请输入有效时间，例如 04:00';
	for (const pick of ['daily', 'weekly']) time.depends({ [enabled]: '1', [mode]: pick });
	const cron = add(form.Value, 'cron', 'Cron 表达式');
	cron.placeholder = '0 4 * * 1-5';
	cron.rmempty = false;
	cron.validate = (_, v) => v?.trim() ? wb.validateCron(v) : '请填写 Cron 表达式';
	cron.depends({ [enabled]: '1', [mode]: 'custom' });

	const current = id => Object.fromEntries(Object.entries(fields).map(([k, f]) => [k, f.formvalue(id)]));
	toggle.parse = async id => {
		const plan = current(id);
		const on = plan.enabled === '1', custom = plan.mode === 'custom';
		const check = custom ? cron : time;
		if (on) {
			const valid = check.validate(id, custom ? plan.cron : plan.time);
			if (valid !== true) throw new Error(title + ' · ' + valid);
		}
		const initial = read(id);
		const keys = !on ? [] : custom ? ['mode', 'cron'] :
			plan.mode === 'weekly' ? ['mode', 'time', 'day'] : ['mode', 'time'];
		if (plan.enabled === initial.enabled && keys.every(k => plan[k] === initial[k])) return;
		const set = (name, value) => {
			const { data, config } = main.map;
			if (value) data.set(config, id, name, value);
			else data.unset(config, id, name);
		};
		const dailyRestart = on && key === 'restart' && plan.mode === 'daily';
		let spec = '';
		if (on && custom) spec = plan.cron.trim().replace(/\s+/g, ' ');
		else if (on && !dailyRestart) {
			const [hour, minute] = plan.time.split(':');
			spec = [+minute, +hour, '*', '*', plan.mode === 'weekly' ? plan.day : '*'].join(' ');
		}
		set(key + '_cron', spec);
		if (key === 'restart') set('restart_at', dailyRestart ? plan.time : '');
	};
	return () => fields.mode.formvalue('main') === 'custom' ? describePlan(current('main')) : '';
}

function themePicker() {
	const modes = [['system', '系统'], ['dark', '深色'], ['light', '浅色']];
	// This preference belongs to the browser, outside the LuCI form's change tracking.
	const group = E('div', {
		class: 'sbm-theme-switch', role: 'radiogroup', 'aria-label': '主题模式',
		input: ev => ev.stopPropagation(),
		change: ev => {
			ev.stopPropagation();
			wb.setThemeMode(ev.target.value);
		}
	}, modes.map(([value, text]) => E('label', {}, [
		E('input', { type: 'radio', name: 'sbm-theme', value, checked: wb.themeMode() === value ? '' : null }),
		E('span', {}, text)
	])));
	wb.addSlider(group, modes.map(([, title]) => title));
	return E('div', { class: 'cbi-value sbm-theme-picker' }, [
		E('span', { class: 'cbi-value-title' }, '主题模式'),
		E('div', { class: 'cbi-value-field' }, [group])
	]);
}

return baseclass.extend({
	load: () => wb.status(true),
	footer: function(owner) {
		const footer = owner.super('addFooter', []).querySelector('.cbi-page-actions');
		const reset = footer.querySelector('.cbi-button-reset');
		// Keep LuCI's reset handler and permissions, and always use checked apply.
		footer.replaceChildren(E('button', {
			type: 'button', class: 'btn cbi-button cbi-button-apply important',
			disabled: reset.disabled || null,
			click: ui.createHandlerFn(owner, ev => owner.handleSaveApply(ev, '0'))
		}, _('Save & Apply')), reset);
		return footer;
	},
	render: async function(status) {
		const m = new form.Map('sing-box-openwrt-manager', '');
		const main = m.section(form.NamedSection, 'main', 'settings');
		main.tab('general', '常规设置');
		main.tab('schedule', '定时任务');
		main.tab('limits', '资源限制');
		const general = (...args) => main.taboption('general', ...args);
		const resources = [];
		function number(tab, key, title, min, max, placeholder) {
			const field = main.taboption(tab, form.Value, key, title);
			field.datatype = 'range(' + min + ',' + max + ')';
			field.placeholder = placeholder;
			if (tab === 'limits') resources.push(field);
			return field;
		}
		general(form.Flag, 'enabled', '开机自动启动').default = '0';
		const delay = number('general', 'start_delay', '启动延迟', 0, 300, '0');
		delay.depends('enabled', '1');
		delay.retain = true;
		general(form.Flag, 'fast_reload', '快速重载').default = '0';
		const policy = general(form.RichListValue, 'policy', '配置完整性检查');
		policy.value('inbound', '至少一个入站（默认）');
		policy.value('transparent', '必须有透明代理入站');
		policy.value('basic', '允许无入站');
		policy.default = 'inbound';
		general(form.Flag, 'debug_log', '调试日志').default = '0';
		number('general', 'log_kib', '应用日志轮转大小', 64, 4096, '512');
		const restart = schedule(main, 'restart', '定时重启');
		const clear = schedule(main, 'clear', '定时清理日志');
		number('limits', 'memory_mib', '内存软限制', 16, 4096, '自动');
		number('limits', 'cpus', 'CPU 并行度', 1, 256, '自动');
		const rows = [];
		for (const [key, title] of Object.entries({ nofile: '文件描述符数', nproc: '进程数（按用户）',
			as: '虚拟地址空间（KiB）', data: '数据段（KiB）', stack: '栈（KiB）' })) {
			const soft = main.taboption('limits', form.Value, 'rlimit_' + key + '_soft', title + ' · 软限制');
			const hard = main.taboption('limits', form.Value, 'rlimit_' + key + '_hard', title + ' · 硬限制');
			const names = { nofile: 'open files', nproc: 'processes', as: 'address space', data: 'data size', stack: 'stack size' };
			const show = v => v === 'unlimited' || key === 'nofile' || key === 'nproc' ? v : String(+v / 1024);
			rows.push({ title, soft, hard, refresh() {
				const actual = status.limits?.[names[key]];
				const values = actual ? actual.map(show) : [];
				this.display.textContent = values.join(' / ') || '—';
				this.labels.forEach((label, i) => {
					const value = values[i] === 'unlimited' ? '不限' : values[i];
					label.textContent = (i ? '硬限制' : '软限制') + (value ? ' · 当前 ' + value : '');
				});
			} });
			resources.push(soft, hard);
			soft.placeholder = hard.placeholder = '继承';
			const max = key === 'nofile' ? status.nr_open || 1048576 : 2147483647;
			const valid = v => !v || (v === 'unlimited' && key !== 'nofile') ||
				(/^[1-9][0-9]*$/.test(v) && +v <= max);
			soft.validate = (id, v) => valid(v) && (!!v || !hard.formvalue(id)) || '请填写有效的软限制，上限 ' + max;
			hard.validate = (id, v) => {
				if (!v) return true;
				const low = soft.formvalue(id);
				return !!low && valid(v) && (v === 'unlimited' || +v >= +low) || '硬限制不得低于软限制或超过 ' + max;
			};
		}
		// Refresh live limits without replacing unsaved form fields.
		let request = 0;
		this.resume = async () => {
			const n = ++request;
			const next = await wb.status(true);
			if (n !== request) return;
			status = next;
			for (const row of rows) row.refresh();
		};
		// Map.save() redraws the fields. Decorate each render, retaining the native widgets.
		const render = m.renderContents;
		m.renderContents = async function() {
			const root = await render.call(this);
			root.classList.add('sbm-settings');
			const menu = root.querySelector('.cbi-tabmenu');
			if (menu) wb.addSlider(menu, Array.from(menu.querySelectorAll('a'), a => a.textContent));
			for (const node of root.querySelectorAll('.cbi-dropdown'))
				wb.prepareDropdown(dom.findClassInstance(node));
			for (const input of root.querySelectorAll('.cbi-checkbox input[type=checkbox]')) {
				input.setAttribute('role', 'switch');
				// LuCI forwards title clicks explicitly, even outside the switch.
				const label = input.closest('.cbi-value')?.querySelector('.cbi-value-title');
				if (label) {
					input.setAttribute('aria-label', label.textContent.trim());
					label.replaceWith(E('span', { class: 'cbi-value-title' }, Array.from(label.childNodes)));
				}
			}
			const field = key => root.querySelector('[data-name="' + key + '"]');
			for (const [key, title] of Object.entries({ memory_mib: 'Go 运行参数', rlimit_nofile_soft: '进程资源限制' }))
				field(key).before(E('h4', { class: 'sbm-group' }, title));
			for (const [key, unit] of Object.entries({ start_delay: '秒', log_kib: 'KiB', memory_mib: 'MiB' })) {
				const input = field(key).querySelector('input');
				input.inputMode = 'numeric';
				input.parentElement.classList.add('sbm-unit');
				input.after(E('span', {}, unit));
			}
			field('log_kib').after(themePicker());
			field('cpus').querySelector('input').inputMode = 'numeric';
			const plans = [];
			for (const [key, describe] of [['restart', restart], ['clear', clear]]) {
				const note = E('p', { class: 'sbm-plan', role: 'status' });
				field(key + '_cron').after(note);
				plans.push(() => { note.textContent = describe(); });
			}
			const limits = E('div', { class: 'sbm-limits' }, [
				E('div', { class: 'sbm-limit-head' }, ['资源类型', '当前软 / 硬限制', '软限制', '硬限制'].map(t => E('span', {}, t)))
			]);
			field('rlimit_nofile_soft').before(limits);
			for (const row of rows) {
				row.labels = [];
				const cells = [row.soft, row.hard].map(option => {
					const cell = field(option.option);
					row.labels.push(cell.querySelector('label'));
					cell.querySelector('input').setAttribute('aria-label', option.title);
					return cell;
				});
				row.display = E('span', { class: 'sbm-current' });
				row.refresh();
				limits.append(E('div', { class: 'sbm-limit-row' }, [
					E('span', {}, row.title), row.display, ...cells
				]));
			}
			const note = E('p', { class: 'sbm-restart-note', role: 'status' });
			root.append(note);
			const sync = () => {
				for (const update of plans) update();
				const changed = resources.some(o => (o.formvalue('main') || '') !== (o.cfgvalue('main') || ''));
				note.textContent = changed ? '应用后请重启核心。' : '';
			};
			const section = root.querySelector('.cbi-section');
			for (const event of ['input', 'change', 'cbi-dropdown-change'])
				section.addEventListener(event, sync);
			sync();
			return root;
		};
		return wb.page('插件设置', [wb.panel('', [await m.render()])]);
	}
});
