// Smoke-test LuCI view wiring without a router or a browser.
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const read = path => readFileSync(new URL('../luci-app-sing-box-openwrt-manager/' + path, import.meta.url), 'utf8');
const acl = JSON.parse(read('root/usr/share/rpcd/acl.d/luci-app-sing-box-openwrt-manager.json'))['luci-app-sing-box-openwrt-manager'];
const menu = JSON.parse(read('root/usr/share/luci/menu.d/luci-app-sing-box-openwrt-manager.json'));
const methods = [...acl.read.ubus['luci.sing-box-openwrt-manager'], ...acl.write.ubus['luci.sing-box-openwrt-manager']];
const controls = {}, sections = [];
const calls = [];
const notices = [];
const polls = [];
let modal;
const results = {
	coreInfo: { Arch:'x86_64', Installed:'1.0.0-r1', Channel:'stable', Mode:'auto', Compare:'<', Token:'abc', Available:'1.1.0-r1' },
	subscription: { ok: true },
	status: { selected: 'file:demo', pid: 42, active: 'file:demo', ticks: 10, rss: 1024, uptime: 60 },
	info: { version:'sing-box version 1.0.0\nTags: example', ports: [{ port: 9696, title: 'Zashboard' }, { port: 9697, tls: true, title: 'Dashboard' }], controller: '0.0.0.0:9695' },
	files: { names: ['demo'] }, log: { data: 'ok' }, action: { ok: true, token: 'demo' },
	result: { done: true, ok: false, message: '失败测试' },
	diagnostics: {bytes: btoa('archive')},
	subscriptions: { rows: { demo: { state: 'ok', quota: {total:100,download:20,updated:'now'} } } }
};
function element(tag, attrs, children) {
	const classes = new Set((attrs?.class || '').split(' ').filter(Boolean));
	const classList = {
		contains: key => classes.has(key),
		toggle(key, on) {
			if (on) classes.add(key);
			else classes.delete(key);
			attrs.class = [...classes].join(' ');
		},
		add(key) { this.toggle(key, true); },
		remove(key) { this.toggle(key, false); }
	};
	return { tag, attrs, children, classList, value: '', id: attrs?.id, type: attrs?.type, addEventListener() {},
		animate(frames, timing) { this.animation = { frames, timing }; },
		getClientRects() { return [{}]; },
		focus() {}, contains(el) { return !!findElement(this, node => node === el); },
		hasAttribute(name) { return Object.hasOwn(this.attrs, name); },
		setAttribute(name, value) { this.attrs[name] = value; }, removeAttribute(name) { delete this.attrs[name]; },
		replaceChild(node, old) { this.children[this.children.indexOf(old)] = node; },
		replaceChildren(...v) { this.children = v; }, append(...v) { this.children.push(...v); } };
}
const extend = obj => obj;
const updateOps = [];
const pkg = 'sing-box-openwrt-manager';
let confirmed = false, reloaded = false;
const output = { check: '' };
let now = 0, reducedMotion = false;
const deps = {
	getComputedStyle: el => ({ color: el.color }),
	performance: { now: () => now },
	navigator: { clipboard: {} },
	window: { matchMedia: query => ({ matches: query === '(prefers-reduced-motion: no-preference)' && !reducedMotion }),
		confirm: () => confirmed, setTimeout(fn, ms) { assert.equal(ms, 1800); fn(); },
		location: { reload() { reloaded = true; } } },
	_: text => text, E: element, L: { resource: path => '/luci-static/resources/' + path }, baseclass: { extend }, view: { extend }, location: { hostname: 'router' },
	document: { documentElement: { dataset: {} }, createTextNode: String }, poll: { add: fn => polls.push(fn) },
	uci: { load() {}, unload() {}, get() {}, sections: () => [{ '.name': 'demo', url: 'https://example.org/test' }] },
	ui: {
		showModal(title, children, ...classes) { modal = element('dialog', {title, classes}, children); },
		hideModal() { modal = null; },
		Dropdown: class {
			constructor(value, choices) {
				this.node = element('div', {class: 'cbi-dropdown'}, Object.values(choices));
				this.node.value = value;
				this.node.setAttribute = (name, val) => { this.node.attrs[name] = val; };
				this.node.addEventListener = (name, fn) => { this.node[name] = fn; };
			}
			render() { this.mounted = true; return this.node; }
			getValue() { assert(this.mounted); return this.node.value; }
		},
		createHandlerFn: (_, fn) => fn, addNotification(_, body, style) { notices.push([body.children, style]); } },
	form: { RichListValue: Symbol('RichListValue'), Map: class {
		section() { const s = { map: this, handleAdd() { return true; }, handleRemove() { return true; }, tab() {}, taboption(_, ...args) { return this.option(...args); },
			option(type, key) { return controls[key] = { type, option: key, depends() {}, renderWidget: widget => widget, value() {}, formvalue() { return this.testValue; } }; } }; sections.push(s); return s; }
		render() { return element('form'); }
	} },
	rpc: { declare({method}) {
		assert(methods.includes(method));
		return async (...args) => { calls.push([method, ...args]);
			if (method === 'managerInfo') {
				updateOps.push('version');
				return output.installed || { manager: '1.0.1-r1', luci: '1.0.0-r1' };
			}
			if (method === 'action' && args[0].startsWith('manager-')) {
				const op = args[0].slice(8);
				if (op === 'upgrade') assert.equal(args[1], output.check);
				updateOps.push(op);
				return { ok: true, token: op };
			}
			if (method === 'result' && ['upgrade', 'check'].includes(args[0])) {
				if (args[0] === 'check' && output.check === '') output.installed = { manager: '1.0.1-r1', luci: '1.0.1-r1' };
				return { done: true, ok: output[args[0]] !== false, message: output[args[0]] || '已是最新' };
			}
			return results[method]; };
	} }
};
String.prototype.format = function(v) { return String(v); };
function load(path) {
	const src = read('htdocs/luci-static/resources/' + path + '.js');
	return Function(...Object.keys(deps), src)(...Object.values(deps));
}
deps.wb = load('tools/sing-box-openwrt-manager');
const cron = deps.wb.cron({option: () => ({})}, deps.form, 'test', 'test', '0 3 * * *');
assert.equal(cron.validate('main', '0 */6 * * 1-5'), true);
assert.notEqual(cron.validate('main', '0 */0 * * *'), true);
assert.notEqual(cron.validate('main', '0 4 * * * command'), true);
function findElement(node, predicate) {
	if (!node || typeof node !== 'object') return;
	if (predicate(node)) return node;
	for (const child of Array.isArray(node.children) ? node.children : []) {
		const match = findElement(child, predicate);
		if (match) return match;
	}
}
assert.equal(Object.keys(menu).length, 1);
assert.deepEqual(Object.values(menu)[0].action, { type: 'view', path: pkg + '/app' });
const titles = { status: '运行状态', profiles: '配置管理', core: '核心管理', settings: '插件设置', logs: '运行日志' };
for (const [id, title] of Object.entries(titles)) {
	const view = load('view/' + pkg + '/' + id);
	const tree = await view.render(await view.load?.());
	assert.equal(tree.attrs.class, 'sbm-page');
	assert(!findElement(tree, el => el.tag === 'link'));
	if (view.tick) polls.push(view.tick);
	assert.equal(tree.attrs['aria-label'], title);
	assert(!findElement(tree, el => el.children === 'sing-box manager'));
	if (id === 'core') {
		const button = title => findElement(tree, n => n.tag === 'button' && n.children === title);
		assert(button('更新核心') && button('复制'));
		assert(!findElement(tree, n => n.tag === 'details'));
		assert(findElement(tree, n => n.tag === 'pre').children.includes('Tags: example'));
		assert(button('保存并刷新').disabled);
		const picker = findElement(tree, n => n.attrs?.['aria-label'] === '核心频道');
		assert.deepEqual(picker.children, ['stable', 'beta', 'michongs']);
		assert(findElement(tree, n => n.tag === 'strong' && n.children === 'stable'));
		const mode = findElement(tree, n => n.attrs?.['aria-label'] === '下载方式');
		assert.deepEqual(mode.children, ['自动选择', 'GitHub 代理', 'GitHub 直连', '服务器']);
		picker.value = 'michongs';
		picker['cbi-dropdown-change']();
		assert(!button('保存并刷新').disabled && !button('更新核心'));
		await view.resume();
		assert.equal(findElement(tree, n => n.attrs?.['aria-label'] === '核心频道'), picker);
		const originalCore = results.coreInfo;
		results.coreInfo = { ...originalCore, Token: '', Available: '' };
		const saving = button('保存并刷新').attrs.click();
		const progress = findElement(tree, n => n.classList?.contains('sbm-progress'));
		assert(progress.classList.contains('sbm-core-note') && button('保存并刷新').disabled);
		assert(!findElement(tree, n => n.children?.includes('请先保存软件源设置')));
		await saving;
		assert(!findElement(tree, n => n.classList?.contains('sbm-progress')));
		const retryChannel = findElement(tree, n => n.attrs?.['aria-label'] === '核心频道');
		assert.equal(retryChannel.value, 'michongs');
		assert(!button('保存并刷新').disabled);
		retryChannel.value = 'stable';
		retryChannel['cbi-dropdown-change']();
		assert(button('检查更新') && !button('更新核心'));
		results.coreInfo = originalCore;
		await button('检查更新').attrs.click();
		assert(button('更新核心'));
		console.log('PASS failed feed save keeps draft and discards invalid candidate');
		const unsupported = view.render([{ Problem: 'unsupported' }, {}]);
		assert(!findElement(unsupported, n => n.tag === 'button'));
		console.log('PASS core settings, dirty state, expanded build and unsupported devices');
	}
	if (id === 'settings') {
		const config = { restart_at: '03:15', restart_cron: '5 6 * * 7', clear_cron: '0 4 * * 1-5' };
		const section = sections.at(-1);
		section.map.data = {
			get: (_, id, key) => config[key],
			set: (_, id, key, value) => { config[key] = value; },
			unset: (_, id, key) => { delete config[key]; }
		};
		const loadPlan = () => {
			for (const field of Object.values(controls))
				if (field.load) field.testValue = field.load('main');
		};
		loadPlan();
		assert.equal(controls.start_delay.retain, true);
		assert.equal(controls._restart_mode.testValue, 'weekly');
		assert.equal(controls._restart_day.testValue, '0');
		assert.equal(controls._restart_time.testValue, '06:05');
		assert.equal(controls._clear_mode.testValue, 'custom');
		await controls._restart_enabled.parse('main');
		assert.equal(config.restart_cron, '5 6 * * 7');
		assert.equal(config.restart_at, '03:15');
		controls._restart_mode.testValue = 'daily';
		controls._restart_time.testValue = '24:01';
		await assert.rejects(controls._restart_enabled.parse('main'), /有效时间/);
		controls._restart_time.testValue = '00:01';
		await controls._restart_enabled.parse('main');
		assert.equal(config.restart_at, '00:01');
		assert(!config.restart_cron);
		controls.clear_cron.testValue = '*/0 * * * *';
		await assert.rejects(controls._clear_enabled.parse('main'), /Cron/);
		assert.equal(config.clear_cron, '0 4 * * 1-5');
		controls._clear_mode.testValue = 'weekly';
		controls._clear_day.testValue = '0';
		controls._clear_time.testValue = '08:09';
		await controls._clear_enabled.parse('main');
		assert.equal(config.clear_cron, '9 8 * * 0');
		loadPlan();
		assert.equal(controls._restart_mode.testValue, 'daily');
		assert.equal(controls._restart_time.testValue, '00:01');
		controls._restart_enabled.testValue = '0';
		await controls._restart_enabled.parse('main');
		assert(!config.restart_at && !config.restart_cron);
		console.log('PASS legacy schedules, Sunday, daily and weekly changes, invalid input and disable');
		let apply, mode;
		const save = { disabled: false, previousElementSibling: { replaceWith(node) { apply = node; } } };
		view.super = (key, args) => {
			assert.equal(key, 'addFooter');
			assert.deepEqual(args, []);
			return { querySelector(selector) { assert.equal(selector, '.cbi-button-save'); return save; } };
		};
		view.handleSaveApply = (_, value) => { mode = value; };
		view.footer(view);
		assert.equal(apply.tag, 'button');
		assert(!apply.attrs.disabled);
		await apply.attrs.click({});
		assert.equal(mode, '0');
		save.disabled = true;
		view.footer(view);
		assert.equal(apply.attrs.disabled, true);
		console.log('PASS single checked apply button and read-only permissions');
	}
	if (id === 'logs') {
		const source = findElement(tree, el => el.attrs?.['aria-label'] === '日志类型');
		assert.equal(source.value, 'app');
		assert.equal(source.children.length, 5);
		const output = findElement(tree, el => el.classList?.contains('sbm-log-output'));
		const warning = findElement(tree, el => el.attrs?.class === 'sbm-log-warning');
		const pause = findElement(tree, el => el.children === '暂停');
		const last = findElement(tree, el => el.children === '最近失败');
		const severity = findElement(tree, el => el.attrs?.['aria-label'] === '日志级别');
		const search = findElement(tree, el => el.attrs?.['aria-label'] === '搜索日志');
		for (const name of ['check', 'update', 'subscription', 'core']) {
			source.value = name;
			await source['cbi-dropdown-change']();
			assert.deepEqual(calls.at(-1).slice(0, 3), ['log', name, 'tail']);
			if (name === 'check') {
				await last.attrs.click();
				assert.equal(calls.at(-1)[1], 'failure');
				assert.equal(modal.attrs.title, '最近一次检查失败');
				modal = null;
			}
		}
		const log = deps.wb.log;
		let finish;
		deps.wb.log = () => new Promise(resolve => { finish = resolve; });
		const pending = view.tick();
		assert(!output.hasAttribute('aria-busy'));
		await pause.attrs.click();
		finish({ data: 'late' });
		await pending;
		assert.equal(output.children[0].children, 'ok');
		assert.equal(view.tick(), null);
		assert.equal(view.resume(), null);
		deps.wb.log = async () => ({ data: 'latest' });
		await pause.attrs.click();
		assert.equal(output.children[0].children, 'latest');
		source.value = 'update';
		const event = { time: '2027-01-01T10:01:20+08:00', level: 'ERROR', stage: 'install', job: 'abc',
			op: 'manager-upgrade', message: '升级失败', detail: '<broken>', exit: 4, attempt: 2 };
		deps.wb.log = async () => ({ data: JSON.stringify(event) + '\n', offset: 180, cursor: 'a', reset: true });
		await source['cbi-dropdown-change']();
		assert.equal(output.children.length, 1);
		assert.equal(output.children[0].attrs['data-level'], 'ERROR');
		output.children[0].attrs.click();
		assert.equal(modal.attrs.title, '错误详情');
		assert(findElement(modal, el => el.tag === 'pre' && el.children.includes('<broken>')));
		let copied;
		const copy = deps.wb.copyText;
		deps.wb.copyText = async text => { copied = text; };
		await findElement(modal, el => el.children === '复制').attrs.click();
		assert(copied.includes('退出码  4') && copied.includes('<broken>') && copied.includes('abc'));
		deps.wb.copyText = copy;
		await last.attrs.click();
		assert.equal(modal.attrs.title, '最近一次操作失败');
		modal = null;
		deps.wb.log = async (...args) => {
			assert.deepEqual(args, ['update', 'tail', 180, 'a']);
			return { data: 'next\n', offset: 185, cursor: 'a', reset: false };
		};
		await view.tick();
		assert.equal(output.children.length, 2);
		severity.value = 'INFO';
		await severity['cbi-dropdown-change']();
		assert.equal(output.children[0].children, 'next');
		severity.value = 'all';
		search.value = 'abc';
		search.oninput();
		assert.equal(output.children.length, 1);
		search.value = '';
		search.oninput();
		output.scrollHeight = 100;
		output.scrollTop = 1;
		output.clientHeight = 50;
		assert.equal(view.tick(), null);
		output.scrollTop = 50;
		deps.wb.log = async () => ({ data: 'rotated', offset: 7, cursor: 'b', reset: true });
		await view.tick();
		assert.equal(output.children.length, 1);
		assert.equal(output.children[0].children, 'rotated');
		const kept = output.children[0], noticeCount = notices.length;
		deps.wb.log = async () => { throw new Error('rpcd restarting'); };
		await view.tick();
		assert(!warning.hidden && /上次成功于 .*:/.test(warning.textContent));
		assert.match(warning.textContent, /正在重试/);
		await pause.attrs.click();
		assert.match(warning.textContent, /已暂停/);
		assert.equal(view.tick(), null);
		await pause.attrs.click();
		assert.match(warning.textContent, /正在重试/);
		const firstWarning = warning.textContent;
		deps.wb.log = async () => ({ error: '无法读取' });
		await view.tick();
		assert.equal(warning.textContent, firstWarning);
		assert.equal(notices.length, noticeCount);
		assert.equal(output.children[0], kept);
		let resumed;
		deps.wb.log = async (...args) => {
			resumed = args;
			return { data: '', offset: 7, cursor: 'b', reset: false };
		};
		await view.tick();
		assert.deepEqual(resumed, ['update', 'tail', 7, 'b']);
		assert(warning.hidden && output.children[0] === kept);
		for (const [stage, text] of [['core-validate', '新核心配置检查'], ['rollback-validate', '回滚核心配置检查']]) {
			deps.wb.log = async () => ({ data: JSON.stringify({ ...event, failed_stage: stage }), reset: true });
			await last.attrs.click();
			assert(findElement(modal, el => el.tag === 'dd' && el.children === text));
			modal = null;
		}
		const switchSource = value => {
			source.value = value;
			return source['cbi-dropdown-change']();
		};
		const reads = [];
		deps.wb.log = () => new Promise(resolve => reads.push(resolve));
		const first = switchSource('app'), second = switchSource('core');
		assert.equal(view.tick(), null);
		reads[0]({data: 'stale'});
		await first;
		assert.equal(output.attrs['aria-busy'], 'true');
		reads[1]({error: '无法读取'});
		await second;
		assert(!output.hasAttribute('aria-busy'));
		assert(!warning.hidden && !warning.textContent.includes('上次成功于'));
		const third = switchSource('update');
		assert(warning.hidden);
		await pause.attrs.click();
		assert(!output.hasAttribute('aria-busy'));
		reads[2]({data: 'late'});
		await third;
		assert(warning.hidden);
		deps.wb.log = log;
		await pause.attrs.click();
		source.value = 'core';
		await source['cbi-dropdown-change']();
		console.log('PASS log severity and search, safe detail and copy, incremental cursors, rotation and scroll');
		console.log('PASS log pause ignores pending reads and continue reloads immediately');
		console.log('PASS log poll failure preserves rows and cursor, recovery and source switch hide warning');
	}
	if (id === 'profiles') {
		const button = (node, label) => findElement(node, el => el.tag === 'button' && el.children === label);
		const field = key => findElement(modal, el => el.id === 'sbm-' + key);
		assert(!findElement(tree, el => el.tag === 'progress' || el.attrs?.class === 'sbm-quota'));
		assert(!button(tree, '更新成功'));
		for (const title of ['远程订阅', '本地配置'])
			assert(findElement(tree, el => el.tag === 'h3' && el.children === title));
		assert(button(tree, '导入配置'));
		assert(button(tree, '更新全部').hidden);
		assert(!findElement(tree, el => el.children === '总量 100 B'));
		const statusLabel = () => findElement(tree, el => el.classList?.contains('sbm-result'));
		assert(!statusLabel().animation);
		statusLabel().color = 'rgb(22, 117, 71)';
		const beforeUpdate = calls.length;
		const update = button(tree, '更新').attrs.click();
		assert.deepEqual(statusLabel().animation.frames, [{ color: 'rgb(22, 117, 71)', offset: 0 }]);
		assert.equal(statusLabel().animation.timing.duration, 180);
		assert(findElement(tree, el => el.children === '更新中…').classList.contains('sbm-progress'));
		assert.equal(button(tree, '更新全部').attrs['aria-busy'], 'false');
		assert.equal(calls[beforeUpdate][0], 'action');
		await update;
		assert(!button(tree, '更新').disabled);
		assert(calls.some(c => c[0] === 'action' && c[1] === 'refresh' && c[2] === 'demo'));
		const subscriptions = deps.wb.subscriptions;
		deps.wb.subscriptions = async () => { throw new Error('读取更新结果失败'); };
		await button(tree, '更新').attrs.click();
		assert.match(notices.at(-1)[0], /读取更新结果失败/);
		assert(!button(tree, '更新').disabled);
		deps.wb.subscriptions = subscriptions;
		console.log('PASS immediate subscription submission and recovery after failed status read');
		await button(tree, '新建配置').attrs.click();
		assert.deepEqual(modal.attrs.classes, ['sbm-page', 'sbm-file-dialog']);
		assert.match(button(modal, '关闭').attrs.class, /sbm-action sbm-close/);
		await button(modal, '关闭').attrs.click();
		assert.equal(modal, null);
		await button(tree, '编辑').attrs.click();
		assert.deepEqual(modal.attrs.classes, ['sbm-page', 'sbm-sub-dialog']);
		assert(!field('name').readOnly);
		const input = field('url');
		assert.equal(input.type, 'password');
		const reveal = button(modal, '显示');
		reveal.attrs.click();
		assert.equal(input.type, 'text');
		reveal.attrs.click();
		assert.equal(input.type, 'password');
		assert.equal(input.value, 'https://example.org/test');
		input.value = 'https://example.org/unsaved';
		await button(modal, '取消').attrs.click();
		assert(!calls.some(c => c[0] === 'subscription'));
		await button(tree, '添加订阅').attrs.click();
		assert.equal(modal.attrs.title, '添加订阅');
		assert.match(button(modal, '关闭').attrs.class, /sbm-action sbm-close/);
		await button(modal, '关闭').attrs.click();
		assert.equal(modal, null);
		assert(!calls.some(c => c[0] === 'subscription'));
		await button(tree, '添加订阅').attrs.click();
		field('name').value = 'a'.repeat(65);
		field('url').value = 'https://example.org/new';
		const save = button(modal, '保存');
		await save.attrs.click();
		assert.match(findElement(modal, el => el.attrs?.role === 'alert').textContent, /订阅名限/);
		field('name').value = '香港 - 主力 (01)';
		field('update_cron').value = '*/0 * * * *';
		await save.attrs.click();
		assert(!calls.some(c => c[0] === 'subscription'));
		field('update_cron').value = '';
		await save.attrs.click();
		assert.equal(modal, null);
		const add = calls.find(c => c[0] === 'subscription');
		assert.deepEqual(add.slice(1,3), ['add', '']);
		assert.equal(JSON.parse(add[3]).label, '香港 - 主力 (01)');
		assert.equal(JSON.parse(add[3]).prefer, 'cache');
		results.status.selected = 'subscription:demo';
		await button(tree, '删除').attrs.click();
		assert.match(notices.at(-1)[0], /切换/);
		results.status.selected = '';
		results.status.active = 'subscription:demo';
		await button(tree, '删除').attrs.click();
		assert.match(notices.at(-1)[0], /切换/);
		results.status.active = 'file:demo';
		console.log('PASS subscription add, reveal, validation, cancel, update and delete protection');
		assert(!view.footer);
		assert(!findElement(tree, el => el.children === '使用中' || el.children === '选用配置'));
		const originalRow = results.subscriptions.rows.demo;
		const refresh = polls.at(-1);
		const detail = '失败阶段  下载订阅\n第 1 次  下载失败，HTTP 500\n第 2 次  下载超时';
		results.subscriptions.rows.demo = { state: 'error', message: '下载超时', attempt: '2026-01-02 12:34:56',
			update: '2026-01-01 12:00:00', detail, quota: { total: 100, upload: 30, download: 90 } };
		await refresh();
		assert(!findElement(tree, el => el.tag === 'progress' || el.children === detail || el.children === '下载超时'));
		const failed = button(tree, '更新失败');
		assert(failed.animation);
		assert.equal(failed.attrs['aria-haspopup'], 'dialog');
		failed.attrs.click();
		assert.equal(modal.attrs.title, '订阅更新失败');
		assert.deepEqual(modal.attrs.classes, ['sbm-page', 'sbm-sub-dialog', 'sbm-failure-dialog']);
		assert.equal(findElement(modal, el => el.tag === 'pre').children, detail);
		let copied;
		deps.window.isSecureContext = true;
		deps.navigator.clipboard.writeText = async value => { copied = value; };
		await button(modal, '复制').attrs.click();
		for (const value of [detail, 'demo', '2026-01-01 12:00:00', '2026-01-02 12:34:56']) assert(copied.includes(value));
		assert(!copied.includes('https://'));
		await button(modal, '关闭').attrs.click();
		assert.equal(modal, null);
		results.subscriptions.rows.demo = { state: 'error', message: '旧版简短错误' };
		await refresh();
		assert(!statusLabel().animation); // Same state with a new message.
		button(tree, '更新失败').attrs.click();
		assert.equal(findElement(modal, el => el.tag === 'pre').children, '旧版简短错误');
		await button(modal, '关闭').attrs.click();
		const sections = deps.uci.sections;
		deps.uci.sections = () => [...sections(), { '.name': 'backup' }];
		const day = new Date();
		const stamp = () => day.toLocaleDateString('sv-SE') + ' 11:52:57';
		results.subscriptions.rows.demo = { state: 'ok', attempt: stamp() };
		day.setDate(day.getDate() - 1);
		results.subscriptions.rows.backup = { state: 'error', attempt: stamp() };
		reducedMotion = true;
		await refresh();
		assert(!statusLabel().animation);
		reducedMotion = false;
		console.log('PASS subscription color transitions, unchanged states and reduced motion');
		assert(!button(tree, '更新全部').hidden);
		assert(!findElement(tree, el => el.attrs?.class === 'sbm-quota'));
		for (const text of ['今天 11:52', '昨天 11:52'])
			assert(findElement(tree, el => el.children === text));
		const bulk = button(tree, '更新全部');
		const updating = bulk.attrs.click();
		assert.equal(bulk.attrs['aria-busy'], 'true');
		assert(bulk.disabled);
		await updating;
		assert.equal(bulk.attrs['aria-busy'], 'false');
		assert(!bulk.disabled);
		deps.uci.sections = sections;
		delete results.subscriptions.rows.backup;
		results.subscriptions.rows.demo = originalRow;
		await refresh();
		assert(button(tree, '更新全部').hidden);
		console.log('PASS plain section titles, bulk update visibility, relative dates and hidden quota');
		console.log('PASS compact subscription rows, failure dialog, copy, close and legacy errors');
	}
	if (id === 'status') {
		const power = findElement(tree, el => el.attrs?.role === 'switch');
		const restart = findElement(tree, el => el.children === '重启');
		const header = findElement(tree, el => el.attrs?.class === 'sbm-service sbm-service-head');
		assert.deepEqual(header.children.slice(-2), [restart, power]);
		assert(!header.attrs.click && !restart.hidden && !power.disabled);
		assert.equal(power.attrs['aria-checked'], 'true');
		const picker = findElement(tree, el => el.attrs?.['aria-label'] === '选用配置');
		assert.deepEqual(picker.children, ['未选择', '本地 · demo', '订阅 · demo']);
		const saveChoice = findElement(tree, el => el.children === '保存选择');
		const apply = findElement(tree, el => el.children === '应用变更');
		const hint = findElement(tree, el => el.attrs?.class === 'sbm-selection-hint');
		assert.equal(picker.value, 'file:demo');
		assert(saveChoice.disabled);
		picker.value = 'subscription:demo';
		picker['cbi-dropdown-change']();
		await polls.at(-1)();
		assert(apply.disabled && !saveChoice.disabled);
		assert(!power.disabled && restart.disabled);
		results.selectProfile = { error: '保存失败' };
		const saving = saveChoice.attrs.click();
		assert.equal(saveChoice.attrs['aria-busy'], 'true');
		await saving;
		assert(!saveChoice.hasAttribute('aria-busy'));
		assert.match(notices.at(-1)[0], /保存失败/);
		assert(!saveChoice.disabled && apply.disabled);
		results.selectProfile = { ok: true };
		results.status.selected = picker.value;
		await saveChoice.attrs.click();
		assert.deepEqual(calls.at(-2), ['selectProfile','subscription:demo']);
		assert(!calls.some(c => c[0] === 'action' && c[1] === 'reload'));
		assert.match(hint.textContent, /应用变更/);
		assert.equal(findElement(tree, el => el.attrs?.class === 'sbm-active').textContent, '本地 · demo');
		assert(!apply.disabled && saveChoice.disabled);
		picker.value = 'none';
		picker['cbi-dropdown-change']();
		results.status.selected = '';
		await saveChoice.attrs.click();
		assert.deepEqual(calls.at(-2), ['selectProfile','']);
		assert(apply.disabled);
		results.status.selected = 'file:demo';
		await polls.at(-1)();
		assert(!apply.disabled);
		console.log('PASS runtime selection, save failure, clear and active profile separation');
		let archive;
		deps.wb.download = (filename, data) => { archive = [filename, Buffer.from(data).toString()]; };
		await findElement(tree, el => el.children === '导出诊断包').attrs.click();
		assert.match(archive[0], /tar\.gz$/);
		assert.equal(archive[1], 'archive');
		const links = findElement(tree, el => el.attrs?.class === 'sbm-actions sbm-links');
		assert.deepEqual(links.children.map(a => [a.children, a.attrs.href]), [
			['Zashboard', 'http://router:9696/dashboard/'], ['Dashboard', 'https://router:9697/dashboard/']
		]);
		const metrics = findElement(tree, el => el.attrs?.class === 'sbm-metrics');
		assert.deepEqual(metrics.children.map(d => d.children[0].children), ['运行时长', 'CPU', '内存']);
		const poll = polls.at(-1);
		const values = () => metrics.children.map(d => d.children[1].textContent);
		assert.deepEqual(values(), ['1m 0s', '—', '1.0 MiB']);
		const beforeClock = calls.length;
		now = 1000;
		view.updateClock();
		assert.deepEqual(values(), ['1m 1s', '—', '1.0 MiB']);
		now = 2000;
		view.updateClock();
		assert.equal(values()[0], '1m 2s');
		assert.equal(calls.length, beforeClock);
		now = 3000;
		Object.assign(results.status, { ticks: 40, uptime: 63, rss: 2048 });
		await poll();
		assert.deepEqual(values(), ['1m 3s', '10.0%', '2.0 MiB']);
		now = 8000;
		view.updateClock();
		assert.equal(values()[0], '1m 8s');
		Object.assign(results.status, { pid: 99, ticks: 45, uptime: 1 });
		await poll();
		assert.deepEqual(values(), ['1s', '—', '2.0 MiB']);
		for (const [seconds, before, after] of [
			[59, '59s', '1m 0s'],
			[3599, '59m 59s', '1h 0m 0s'],
			[86399, '23h 59m 59s', '1d 0h 0m 0s']
		]) {
			results.status.uptime = seconds;
			await poll();
			assert.equal(values()[0], before);
			now += 1000;
			view.updateClock();
			assert.equal(values()[0], after);
		}
		results.status.uptime = 1;
		results.status.pid = 42;
		results.status.revision = 'no-panels';
		results.info = { ...results.info, ports: [] };
		await poll();
		assert.equal(links.children.length, 0);
		results.info = { version: 'sing-box version 1.0.0\nTags: example', ports: [{port:8888,title:'New'}], controller:'localhost:8888' };
		results.status.revision = 'new';
		await poll();
		assert.deepEqual(links.children.map(a => a.children), ['New']);
		assert.equal(links.children[0].attrs.href, 'http://router:8888/dashboard/');
		const state = findElement(tree, el => el.attrs?.class === 'sbm-state');
		assert.equal(state.textContent, '');
		const ring = findElement(power, el => el.attrs?.class === 'sbm-power-ring');
		assert.equal(ring.attrs['aria-hidden'], 'true');
		function assertSwitchBusy(on) {
			assert(power.disabled);
			assert.equal(power.attrs['aria-busy'], 'true');
			assert.equal(power.attrs['aria-checked'], String(on));
			assert.equal(power.attrs['data-state'], 'pending');
			assert(!state.classList.contains('sbm-progress'));
		}
		const count = calls.length;
		await poll();
		assert.equal(calls.length, count + 1);
		assert.equal(power, findElement(tree, el => el.attrs?.role === 'switch'));
		const row = findElement(tree, el => el.attrs?.class === 'sbm-actions sbm-controls');
		const labels = () => row.children.map(button => button.children);
		const runningButtons = ['检查配置', '应用变更'];
		const stoppedButtons = ['检查配置'];
		assert.deepEqual(labels(), runningButtons);
		for (const [kind, expected] of [['busy', runningButtons], ['unhealthy', ['检查配置']], ['failed', ['检查配置','清理状态']]]) {
			results.status.state = kind;
			results.status.detail = '测试状态';
			await poll();
			assert.deepEqual(labels(), expected);
			assert(state.textContent);
			assert.equal(power.disabled, kind === 'busy');
			assert.equal(restart.hidden, kind === 'failed');
			assert.equal(links.inert, kind === 'busy');
			assert.equal(links.children.length, kind === 'busy' ? 1 : 0);
			if (kind === 'busy') {
				assertSwitchBusy(true);
				assert(row.children.every(button => button.disabled));
			} else assert(!power.hasAttribute('aria-busy'));
		}
		delete results.status.state;
		delete results.status.detail;
		await poll();
		assert.deepEqual(labels(), runningButtons);
		const originalAction = deps.wb.action;
		const originalStatus = deps.wb.status;
		deps.wb.action = async op => {
			assert.equal(op, 'restart');
			deps.wb.status = async () => ({ state: 'busy', pid: 0, detail: '正在重启核心' });
			await poll();
			assert.equal(state.textContent, '重启中');
			assertSwitchBusy(true);
			assert.deepEqual(values(), ['—', '—', '—']);
			assert(!metrics.hidden && !restart.hidden && links.inert);
			assert.equal(links.children.length, 1);
			assert.deepEqual(labels(), runningButtons);
			deps.wb.status = originalStatus;
		};
		await restart.attrs.click();
		assert(!links.inert && !power.disabled);
		assert.equal(state.textContent, '');
		deps.wb.action = async op => {
			assert.equal(op, 'stop');
			assertSwitchBusy(true);
			await poll();
			assert.equal(state.textContent, '停止中');
			assertSwitchBusy(true);
			assert.equal(links.children.length, 1);
			assert(!metrics.hidden && !restart.hidden);
			assert.deepEqual(labels(), runningButtons);
			assert(row.children.every(button => button.disabled));
		};
		results.status.pid = 0;
		await power.attrs.click();
		now += 1000;
		view.updateClock();
		assert.deepEqual(values(), ['—', '—', '—']);
		assert.equal(power.attrs['aria-checked'], 'false');
		assert.equal(state.textContent, '');
		assert(!power.hasAttribute('aria-busy'));
		assert(restart.hidden && metrics.hidden && !power.disabled);
		assert.deepEqual(labels(), stoppedButtons);
		deps.wb.action = async op => {
			assert.equal(op, 'start');
			assertSwitchBusy(false);
			results.status.state = 'failed';
			return { ok: false };
		};
		await power.attrs.click();
		assert.equal(power.attrs['aria-checked'], 'false');
		assert(!power.disabled && !power.hasAttribute('aria-busy'));
		assert.equal(power.attrs['data-state'], 'failed');
		deps.wb.action = async op => {
			assert.equal(op, 'stop');
			assert.equal(state.textContent, '清理中');
			assertSwitchBusy(false);
			delete results.status.state;
		};
		await findElement(row, el => el.children === '清理状态').attrs.click();
		assert.equal(power.attrs['data-state'], 'stopped');
		assert(!power.hasAttribute('aria-busy'));
		deps.wb.action = async op => {
			assert.equal(op, 'start');
			assertSwitchBusy(false);
			results.status.pid = 42;
			await poll();
			assert.deepEqual(labels(), stoppedButtons);
		};
		await power.attrs.click();
		assert.deepEqual(labels(), runningButtons);
		assert(!restart.hidden && !metrics.hidden);
		deps.wb.action = async op => {
			assert.equal(op, 'restart');
			assert.equal(state.textContent, '重启中');
			assert(power.disabled && restart.disabled);
		};
		await restart.attrs.click();
		deps.wb.action = async op => {
			assert.equal(op, 'reload');
			assertSwitchBusy(true);
			return { ok: false };
		};
		await apply.attrs.click();
		assert(!power.hasAttribute('aria-busy'));
		assert.equal(power.attrs['aria-checked'], 'true');
		deps.wb.action = originalAction;
		deps.wb.status = async () => { throw new Error('offline'); };
		await poll();
		view.updateClock();
		assert.deepEqual(values(), ['—', '—', '—']);
		assert(power.disabled && restart.hidden);
		assert.equal(state.textContent, '状态获取失败');
		assert.deepEqual(labels(), ['检查配置']);
		deps.wb.status = originalStatus;
		results.status.pid = 42;
		await poll();
		assert.equal(power.attrs['aria-checked'], 'true');
		assert(!power.disabled && !metrics.hidden && !restart.hidden);
		assert.deepEqual(labels(), runningButtons);
		console.log('PASS dynamic controls during start, stop, failed polls and recovery');
		console.log('PASS same-PID dashboard refresh without repeated info calls');
		const originalInfo = deps.wb.info;
		const version = findElement(tree, el => el.children?.[0]?.children === '核心版本').children[1];
		assert.equal(links.children.length, 1);
		deps.wb.info = async () => { throw new Error('unavailable'); };
		results.status.pid = 0;
		await poll();
		assert.equal(links.children.length, 0);
		assert.equal(version.textContent, '版本获取失败');
		assert.equal(power.attrs['aria-checked'], 'false');
		results.status.pid = 42;
		await view.resume();
		assert.equal(power.attrs['aria-checked'], 'true');
		assert.equal(links.children.length, 0);
		deps.wb.info = originalInfo;
		await poll();
		assert.equal(links.children.length, 1);
		assert(!links.inert);
		let finishInfo;
		const delayed = new Promise(resolve => { finishInfo = resolve; });
		deps.wb.info = () => delayed;
		results.status.revision = 'pending-info';
		const stale = poll();
		await new Promise(resolve => setImmediate(resolve));
		assert(links.inert);
		deps.wb.info = originalInfo;
		results.status.pid = 0;
		await poll();
		finishInfo(results.info);
		await stale;
		assert.equal(links.children.length, 0);
		results.status.pid = 42;
		await poll();
		assert.equal(links.children.length, 1);
		console.log('PASS dashboard removal and recovery with failed or stale version lookups');
		const checkButton = findElement(tree, el => el.tag === 'button' && el.children === '检查配置');
		const checkingConfig = checkButton.attrs.click();
		assert.equal(checkButton.attrs['aria-busy'], 'true');
		assert(!power.hasAttribute('aria-busy'));
		assert.equal(power.attrs['data-state'], 'running');
		assert(!state.classList.contains('sbm-progress'));
		await checkingConfig;
		assert(!checkButton.hasAttribute('aria-busy'));
		console.log('PASS power switch progress, rollback and separate configuration checks');
		assert.deepEqual(calls.at(-3), ['action','check','']);
		assert.deepEqual(calls.at(-2), ['result','demo']);
		assert.match(notices.at(-1)[0], /失败测试/);
		assert.equal(notices.at(-1)[1], 'danger');
		const btn = findElement(tree, el => el.children === '检查更新');
		const label = findElement(tree, el => el.children === '当前版本 · 管理器 1.0.1-r1 · LuCI 1.0.0-r1');
		assert(label);
		assert.deepEqual(updateOps, ['version']);
		const checking = btn.attrs.click();
		assert(label.classList.contains('sbm-progress') && btn.disabled);
		await checking;
		assert(!label.classList.contains('sbm-progress'));
		assert.match(label.textContent, /已是最新/);
		output.check = '1.0.2-r1';
		await btn.attrs.click();
		assert.equal(btn.textContent, '立即更新');
		assert(btn.classList.contains('sbm-primary'));
		assert.match(label.textContent, /可更新至 1.0.2-r1/);
		await btn.attrs.click();
		assert.deepEqual(updateOps, ['version','check','version','check','version']);
		confirmed = true;
		output.upgrade = false;
		await btn.attrs.click();
		assert.match(label.textContent, /更新失败 · 请查看更新日志$/);
		assert(!btn.disabled && !btn.classList.contains('sbm-primary'));
		output.check = false;
		await btn.attrs.click();
		assert.match(label.textContent, /检查失败 · 请查看更新日志$/);
		output.check = '1.0.2-r1';
		await btn.attrs.click();
		output.upgrade = false;
		await btn.attrs.click();
		assert(!reloaded && !btn.disabled);
		assert.match(label.textContent, /更新失败 · 请查看更新日志$/);
		output.upgrade = '';
		await btn.attrs.click();
		output.installed = { manager: output.check, luci: output.check };
		const running = btn.attrs.click();
		assert(row.children.every(button => button.disabled));
		await btn.attrs.click();
		await running;
		assert.deepEqual(updateOps.slice(-8), ['check','version','upgrade','version','check','version','upgrade','version']);
		assert(reloaded && btn.disabled);
		assert(!label.classList.contains('sbm-progress'));
		console.log('PASS manager version, refresh, check, cancel, retry, upgrade and reload');
	}
}
// Isolate delayed requests from the normal polling fixtures.
{
	const original = deps.wb;
	const button = (root, label) => findElement(root, el => el.tag === 'button' && el.children === label);
	const waiting = node => node.classList.contains('sbm-waiting');
	const delayed = () => {
		let finish;
		const promise = new Promise(resolve => { finish = resolve; });
		return { promise, finish };
	};
	const timers = new Set();
	deps.setTimeout = (fn, ms) => { assert.equal(ms, 150); timers.add(fn); return fn; };
	deps.clearTimeout = fn => timers.delete(fn);
	const timed = load('tools/' + pkg);
	delete deps.setTimeout;
	delete deps.clearTimeout;
	const wb = deps.wb = { ...original, progress: timed.progress };
	function advance() {
		assert.equal(timers.size, 1);
		for (const timer of timers) timer();
		timers.clear();
	}
	let status = { selected: 'file:demo', state: 'running', pid: 42 };
	let version = '2.2.11-r1', answer;
	wb.status = async () => status;
	wb.managerInfo = async () => ({ manager: version, luci: version });
	wb.action = async () => answer;
	const runtime = load('view/' + pkg + '/status');
	const panel = await runtime.render(await runtime.load());
	const power = findElement(panel, el => el.attrs?.role === 'switch');
	const state = findElement(panel, el => el.classList?.contains('sbm-state'));
	const check = button(panel, '检查配置');
	const nextFiles = delayed();
	wb.files = () => nextFiles.promise;
	const restoring = runtime.resume();
	status = { ...status, pid: 100 };
	wb.info = async () => ({ version: 'sing-box version 2.0', ports: [{ port: 8988, title: 'Dashboard' }] });
	await runtime.tick();
	nextFiles.finish(results.files);
	await restoring;
	await runtime.tick();
	assert.equal(findElement(panel, el => el.tag === 'a').attrs.href, 'http://router:8988/dashboard/');
	wb.files = original.files;
	for (const control of [power, check, button(panel, '重启')]) {
		const ring = control === check ? check : power;
		const work = delayed();
		answer = work.promise;
		const running = control.attrs.click();
		assert(control.disabled && waiting(ring) && waiting(state));
		await runtime.tick();
		advance();
		assert(!waiting(ring) && !waiting(state) && state.textContent);
		work.finish({ ok: true });
		await running;
		assert(!state.textContent && !ring.hasAttribute('aria-busy'));
	}
	answer = { ok: true };
	await power.attrs.click();
	assert.equal(timers.size, 0);
	assert(!waiting(state) && !waiting(power));
	const readback = delayed();
	let reads = 0;
	wb.status = () => { ++reads; return readback.promise; };
	const stopping = power.attrs.click();
	await new Promise(resolve => setImmediate(resolve));
	const overlapping = runtime.tick();
	assert.equal(reads, 1);
	assert(power.disabled && waiting(state));
	readback.finish(status);
	await Promise.all([stopping, overlapping]);
	assert(!power.disabled && !waiting(state));
	wb.status = async () => status;
	console.log('PASS one 150ms deadline for action feedback, fast completion cancels both');
	const upgrade = button(panel, '检查更新');
	const message = findElement(panel, el => el.children === '当前版本 · 2.2.11-r1');
	confirmed = true;
	reloaded = false;
	answer = { ok: true, message: '2.2.12-r1' };
	await upgrade.attrs.click();
	const installing = delayed();
	answer = installing.promise;
	const attempt = upgrade.attrs.click();
	assert(waiting(message));
	status = { state: 'busy', detail: '正在安装管理器' };
	await runtime.tick();
	advance();
	assert(!power.hasAttribute('aria-busy') && power.disabled);
	version = '2.2.12-r1';
	status = { selected: 'file:demo', state: 'failed' };
	installing.finish({ ok: false, message: '软件包已更新，核心重启失败' });
	await attempt;
	assert.match(message.textContent, /2\.2\.12-r1.*软件包已更新，核心重启失败/);
	assert(!power.disabled && !reloaded && !state.textContent.includes('正在安装'));
	answer = { ok: true, message: '已是最新' };
	await upgrade.attrs.click();
	assert.equal(message.textContent, '当前版本 · 2.2.12-r1 · 已是最新');
	wb.managerInfo = async () => { throw new Error('rpcd'); };
	answer = { ok: true, message: '2.2.13-r1' };
	await upgrade.attrs.click();
	assert.match(message.textContent, /版本待确认/);
	assert.equal(upgrade.textContent, '重新检查');
	assert(!upgrade.disabled && !reloaded);
	const delayedVersions = delayed();
	wb.managerInfo = () => delayedVersions.promise;
	answer = { uncertain: true, message: '结果待确认' };
	status = { state: 'busy', detail: '正在重启并检查核心' };
	const unknown = upgrade.attrs.click();
	await new Promise(resolve => setImmediate(resolve));
	assert(!power.hasAttribute('aria-busy') && !state.textContent);
	delayedVersions.finish({ manager: version, luci: version });
	await unknown;
	assert(power.disabled && power.hasAttribute('aria-busy') && waiting(state));
	status = { state: 'running', selected: 'file:demo', pid: 54 };
	await runtime.tick();
	assert(!power.disabled && !waiting(state) && !state.textContent && !reloaded);
	console.log('PASS installed Manager with failed restart, stale service feedback and unreadable versions');

	const core = load('view/' + pkg + '/core');
	const page = core.render(await core.load());
	let writes = 0;
	wb.action = async () => { ++writes; return { ok: true }; };
	wb.info = async () => { throw new Error('rpcd'); };
	await button(page, '更新核心').attrs.click();
	assert(!button(page, '更新核心') && button(page, '重新读取'));
	assert(findElement(page, el => el.children?.includes('安装结果待确认')));
	await core.resume();
	assert.equal(writes, 1);
	wb.info = original.info;
	await button(page, '重新读取').attrs.click();
	assert.equal(writes, 1);
	assert(!button(page, '更新核心') && button(page, '检查更新'));
	const channel = () => findElement(page, el => el.attrs?.['aria-label'] === '核心频道');
	channel().value = 'beta';
	channel()['cbi-dropdown-change']();
	wb.action = async () => { ++writes; return { uncertain: true }; };
	wb.coreInfo = async () => ({ Problem: '读取核心信息失败' });
	await button(page, '保存并刷新').attrs.click();
	wb.coreInfo = original.coreInfo;
	await core.resume();
	assert.equal(channel().value, 'beta');
	assert.equal(writes, 2);
	console.log('PASS read-only core recovery without stale install tokens or lost feed drafts');

	const profiles = load('view/' + pkg + '/profiles');
	const list = await profiles.render(await profiles.load());
	const request = delayed();
	wb.action = () => request.promise;
	const updating = button(list, '更新').attrs.click();
	const active = findElement(list, el => el.classList?.contains('is-running'));
	assert(waiting(active));
	advance();
	wb.subscriptions = async () => ({ rows: { demo: { state: 'running', attempt: '2027-01-01 13:00:00' } } });
	await profiles.tick();
	assert.equal(findElement(list, el => el.classList?.contains('is-running')), active);
	assert(!waiting(active) && timers.size === 0);
	wb.subscriptions = original.subscriptions;
	request.finish({ ok: true });
	await updating;
	assert(!findElement(list, el => el.classList?.contains('sbm-progress')));
	console.log('PASS subscription polling preserves its running node and does not restart the delay');

	const save = delayed();
	wb.profile = () => save.promise;
	await button(list, '新建配置').attrs.click();
	const fileName = findElement(modal, el => el.tag === 'input');
	fileName.value = 'new_file';
	const saving = button(modal, '保存文件').attrs.click();
	assert(fileName.readOnly && findElement(modal, el => el.tag === 'textarea').readOnly);
	await button(modal, '关闭').attrs.click();
	await button(list, '添加订阅').attrs.click();
	const draft = modal;
	save.finish({ ok: true });
	await saving;
	assert.equal(modal, draft);
	await button(modal, '关闭').attrs.click();
	const read = delayed();
	wb.profile = () => read.promise;
	const local = findElement(list, el => el.classList?.contains('sbm-file-list'));
	const loading = button(local, '编辑').attrs.click();
	await button(list, '新建配置').attrs.click();
	const latest = modal;
	read.finish({ data: 'old' });
	await loading;
	assert.equal(modal, latest);
	profiles.suspend();
	await button(modal, '关闭').attrs.click();
	assert.equal(modal, null);
	const staleRead = button(local, '编辑').attrs.click();
	profiles.suspend();
	await staleRead;
	assert.equal(modal, null);
	assert.equal(timers.size, 0);
	deps.wb = original;
	console.log('PASS closed editor and stale reads leave new drafts intact, tab switch cancels open');
}
assert(controls.debug_log);
assert(!acl.read['cgi-io'] && !acl.read.file && !acl.write.file);
assert.equal(controls.policy.type, deps.form.RichListValue);
assert(!controls.profile);
assert(!controls.info_url && !controls._quota && !controls._sourceQuota && controls.fast_reload && controls.clear_cron && controls.restart_cron);
controls.rlimit_nofile_soft.testValue = '512';
assert.equal(controls.rlimit_nofile_hard.validate('main','1024'), true);
assert.notEqual(controls.rlimit_nofile_hard.validate('main','128'), true);
for (const fn of polls) await fn();
assert.deepEqual(calls.at(-1).slice(0, 3), ['log','core','tail']);
console.log('PASS five LuCI views, ACL mapping, dashboard URL, action and log polling');

assert.notEqual(controls.rlimit_nofile_soft.validate('main','2147483647'), true);
{
	const before = deps.rpc.declare;
	let polls = 0, submitted = 0;
	const reports = [], progress = [];
	deps.rpc.declare = ({ method }) => async (...args) => {
		if (method === 'action') { submitted++; return {ok:true,token:'audit-job'}; }
		if (method === 'report') { reports.push(args); return {ok:true}; }
		if (method === 'result') {
			if (++polls === 1) throw new Error('rpcd restarting');
			if (polls === 2) return {done:false,progress:'正在离线安装管理器'};
			return {done:true,ok:true};
		}
		if (method === 'log') {
			const bytes = Buffer.from(args[1] === 'previous' ? '轮转前' : '最新内容');
			return {bytes:bytes.toString('base64'),size:bytes.length};
		}
	};
	const client = load('tools/sing-box-openwrt-manager');
	assert((await client.action('manager-upgrade', '2.2.9-r1', null, text => progress.push(text))).ok);
	assert.equal(submitted, 1);
	assert.deepEqual(reports, [['reconnect','audit-job']]);
	assert.deepEqual(progress, ['正在离线安装管理器']);
	assert.equal((await client.log('app','tail')).data, '最新内容');
	assert.equal(await (await client.log('app','full')).data.text(), '轮转前最新内容');
	const chunks = [];
	let rotateTwice = false;
	deps.rpc.declare = ({ method }) => async (name, op, offset, cursor) => {
		assert.equal(method, 'log');
		chunks.push([op, offset, cursor]);
		if (op === 'previous')
			return { size: 1, bytes: btoa(chunks.length === 1 ? 'a' : 'b'), cursor: 'pair' };
		if (!offset) return { size: 2, bytes: btoa('c'), cursor: 'next' };
		if (chunks.length === 3 || rotateTwice) return { changed: true, error: '日志已轮转或截断，请重新下载' };
		return { size: 2, bytes: btoa('d'), cursor: 'done' };
	};
	const download = load('tools/sing-box-openwrt-manager');
	assert.equal(await (await download.log('core', 'full')).data.text(), 'bcd');
	const onePass = [['previous', 0, ''], ['part', 0, 'pair'], ['part', 1, 'next']];
	assert.deepEqual(chunks, [...onePass, ...onePass]);
	chunks.length = 0;
	rotateTwice = true;
	await assert.rejects(download.log('core', 'full'), /轮转或截断/);
	assert.equal(chunks.length, 6);
	deps.rpc.declare = before;
	console.log('PASS RPC reconnect, job progress, UTF-8 tail and rotated log download');
}
const large = '{"tag":"' + ' '.repeat(49143) + '中文'.repeat(180000) + '"}';
const original = Buffer.from(large);
let blocks = [];
deps.rpc.declare = ({method}) => async (op, id, data, offset, token) => {
	if (op === 'begin') return {token: 'chunk-test'};
	if (op === 'part') return {bytes: original.subarray(offset, offset + 49152).toString('base64'), size: original.length};
	assert.equal(token, 'chunk-test');
	assert.equal(offset, blocks.length * 49152);
	assert(data.length <= 65536);
	blocks.push(Buffer.from(data, 'base64'));
	return {ok:true};
};
const transfer = load('tools/sing-box-openwrt-manager');
await transfer.profile('save','demo',large);
assert.deepEqual(Buffer.concat(blocks), original);
assert.equal((await transfer.profile('read','demo')).data, large);
console.log('PASS multi-block Unicode upload/download and nofile bounds');

await deps.wb.button('测试', async () => { throw new Error('下载失败'); }).attrs.click();
assert.deepEqual(notices.at(-1), ['下载失败','danger']);
console.log('PASS hidden quota controls and visible action errors');

// Exercise the LuCI entry point with controllable network latency and visibility.
const events = {}, ticks = [], scroll = { scrollTop: 0 };
const listen = (name, fn) => { events[name] = fn; };
const timers = new Map();
let finish, styles = 0;
const slow = new Promise(resolve => { finish = resolve; });
const env = {
	...deps, location: { hash: '#settings' }, history: { scrollRestoration: 'auto' },
	window: { addEventListener: listen },
	document: { createTextNode: String, scrollingElement: scroll, addEventListener: listen, head: { append(link) {
		assert.match(link.attrs.href, /style\.css$/);
		styles++;
		link.onload();
	} } },
	poll: { add(fn, interval) { assert(!timers.has(interval)); timers.set(interval, fn); } },
	E: (tag, attrs = {}, children = []) => element(tag, attrs, children)
};
const source = read('htdocs/luci-static/resources/view/' + pkg + '/app.js');
for (const [, id, alias] of source.matchAll(/require view\.sing-box-openwrt-manager\.(\w+) as (\w+)/g)) {
	env[alias] = {
		load: () => id === 'profiles' ? slow : null,
		render: () => ({ id }), tick: () => ticks.push(id), updateClock: () => ticks.push("clock"),
		footer: () => ({ id: 'footer' })
	};
}
const app = Function(...Object.keys(env), source)(...Object.values(env));
await app.load();
const themeKey = 'sing-box-openwrt-manager.theme';
const preferences = new Map([[themeKey, 'light']]);
deps.window.localStorage = {
	getItem: key => preferences.get(key) ?? null,
	setItem: (key, value) => preferences.set(key, value)
};
const dataset = deps.document.documentElement.dataset;
dataset.argonMode = 'dark';
const root = app.render();
assert.equal(dataset.sbmTheme, 'light'); // Applied before the first tab mounts.
app.addFooter();
await new Promise(resolve => setImmediate(resolve));
const [nav, ...panes] = root.children;
assert.deepEqual(nav.children[0].children.map(li => li.children[0].children), Object.values(titles));
const visible = () => panes.filter(p => !p.hidden).flatMap(p => p.children);
const go = id => { env.location.hash = '#' + id; return events.hashchange(); };
const formNode = visible()[0];
assert.deepEqual(visible().map(n => n.id), ['settings', 'footer']);
scroll.scrollTop = 123;
panes[3].offsetHeight = 480;
const loading = go('profiles');
assert.equal(visible()[0].attrs.style, 'min-height: 480px');
assert(visible()[0].classList.contains('sbm-loading') && visible()[0].classList.contains('sbm-waiting'));
assert.equal(visible()[0].attrs.role, 'status');
assert.equal(visible()[0].attrs['aria-label'], 'Loading view…');
assert(!findElement(visible()[0], n => n.classList?.contains('spinning')));
await go('logs');
finish();
await loading;
assert.deepEqual(visible().map(n => n.id), ['logs']);
assert.deepEqual([...timers.keys()].sort(), [1, 3, 5]);
const advance = seconds => {
	for (let i = 1; i <= seconds; i++)
		for (const [interval, fn] of timers) if (i % interval === 0) fn();
};
advance(5);
assert.deepEqual(ticks, ['logs']);
env.document.hidden = true;
advance(5);
env.document.hidden = false;
await go('status');
advance(6);
assert.deepEqual(ticks, ['logs', 'clock', 'clock', 'clock', 'status', 'clock', 'clock', 'clock', 'status']);
env.document.hidden = true;
advance(6);
assert.equal(ticks.length, 9);
env.document.hidden = false;
await go('profiles');
advance(5);
assert.deepEqual(ticks.slice(9), ['profiles']);
await go('settings');
assert.equal(visible()[0], formNode);
assert.equal(scroll.scrollTop, 123);
assert.equal(styles, 1);
console.log('PASS SPA navigation, delayed mounts, form retention, scrolling and foreground polling');

env.core.load = async () => { throw new Error('连接失败'); };
await go('core');
const failure = visible()[0];
assert.equal(failure.attrs.class, 'sbm-page');
assert.equal(findElement(failure, n => n.attrs?.role === 'alert').children, '连接失败');
env.core.load = async () => null;
await findElement(failure, n => n.children === '重试').attrs.click();
assert.equal(visible()[0].id, 'core');
console.log('PASS themed load failure and retry');

// This preference belongs to the browser, even when LuCI forces another theme.
for (const mode of ['dark', 'system', 'light']) {
	deps.wb.setThemeMode(mode);
	assert.equal(preferences.get(themeKey), mode);
	delete dataset.sbmTheme;
	deps.wb.initTheme();
	assert.equal(deps.wb.themeMode(), mode);
}
preferences.set(themeKey, 'invalid');
deps.wb.initTheme();
assert.equal(deps.wb.themeMode(), 'system');
Object.defineProperty(deps.window, 'localStorage', { get() { throw new Error('storage blocked'); } });
deps.wb.initTheme();
assert.equal(deps.wb.themeMode(), 'system');
deps.wb.setThemeMode('light');
assert.deepEqual(dataset, { argonMode: 'dark', sbmTheme: 'light' });
assert(!controls.theme && !controls._theme);
console.log('PASS browser theme initialization, persistence and blocked storage');

// Forced and system dark mode should use the same palette. Check text and
// white switch thumbs separately so a brighter dark-mode accent stays legible.
const css = read('htdocs/luci-static/resources/' + pkg + '/style.css');
const palettes = [...css.matchAll(/\{[^{}]*color-scheme:\s*(light|dark);[^{}]*\}/g)];
assert.deepEqual(palettes.map(m => m[1]), ['light', 'dark', 'dark']);
const [light, dark, automatic] = palettes.map(([block]) => Object.fromEntries(
	[...block.matchAll(/--sbm-([\w-]+):\s*([^;]+);/g)].map(([, key, value]) => [key, value])));
assert.deepEqual(automatic, dark);
function luminance(hex) {
	const rgb = hex.slice(1).replace(/^(.)(.)(.)$/, '$1$1$2$2$3$3');
	const [r, g, b] = rgb.match(/../g).map(v => parseInt(v, 16) / 255)
		.map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
	return r * 0.2126 + g * 0.7152 + b * 0.0722;
}
for (const palette of [light, { ...light, ...dark }]) {
	function contrast(key, backgrounds, minimum = 4.5) {
		for (const bg of backgrounds) {
			const a = luminance(palette[key]), b = luminance(palette[bg] || bg);
			assert((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) >= minimum, key + ' on ' + bg);
		}
	}
	for (const key of ['ink', 'muted']) contrast(key, ['surface', 'field', 'action', 'stripe', 'stripe-alt']);
	contrast('accent', ['surface', 'soft', 'field', 'stripe', 'stripe-alt']);
	contrast('red', ['surface', 'danger', 'field', 'stripe', 'stripe-alt']);
	contrast('success-text', ['stripe', 'stripe-alt']);
	contrast('power-ring', ['#fff']);
	contrast('control-line', ['surface', 'field', 'action', 'soft', 'danger'], 3);
	for (const key of ['switch-on', 'switch-off', 'power-on', 'power-off', 'power-pending', 'power-error'])
		contrast(key, ['surface', '#fff'], 3);
}
console.log('PASS light and dark text, controls and switch contrast');
