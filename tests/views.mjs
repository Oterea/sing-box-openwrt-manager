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
	info: { version:'sing-box version 1.0.0\nTags: example', ports: [{ port: 9696, title: 'Zashboard' }], controller: '0.0.0.0:9695' },
	files: { names: ['demo'] }, log: { data: 'ok' }, action: { ok: true, token: 'demo' },
	result: { done: true, ok: false, message: '失败测试' },
	diagnostics: {bytes: btoa('archive')},
	subscriptions: { rows: { demo: { state: 'ok', quota: {total:100,download:20,updated:'now'} } } }
};
function element(tag, attrs, children) {
	return { tag, attrs, children, value: '', id: attrs?.id, type: attrs?.type, addEventListener() {},
		focus() {}, contains(el) { return !!findElement(this, node => node === el); },
		setAttribute(name, value) { this.attrs[name] = value; },
		replaceChildren(...v) { this.children = v; }, append(...v) { this.children.push(...v); } };
}
const extend = obj => obj;
const updateOps = [];
const pkg = 'sing-box-openwrt-manager';
let confirmed = false, reloaded = false;
const output = { version: pkg + '-1.0.1-r1\nluci-app-' + pkg + '-1.0.0-r1', check: '' };
const deps = {
	window: { confirm: () => confirmed, setTimeout(fn, ms) { assert.equal(ms, 1800); fn(); },
		location: { reload() { reloaded = true; } } },
	fs: { async exec_direct(path, [op]) {
		assert.deepEqual(acl[op === 'version' ? 'read' : 'write'].file[path + ' ' + op], ['exec']);
		updateOps.push(op);
		return output[op] === false ? 'APK failed' : (output[op] || '') + '\nMANAGER_OK\n';
	} },
	_: text => text, E: element, L: { resource: path => '/luci-static/resources/' + path }, baseclass: { extend }, view: { extend }, location: { hostname: 'router' },
	document: { createTextNode: String }, poll: { add: fn => polls.push(fn) },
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
		return async (...args) => { calls.push([method, ...args]); return results[method]; };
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
		assert.equal(source.children.length, 4);
		for (const name of ['check', 'failure', 'core']) {
			source.value = name;
			await source['cbi-dropdown-change']();
			assert.deepEqual(calls.at(-1), ['log', name, 'tail']);
		}
	}
	if (id === 'profiles') {
		const button = (node, label) => findElement(node, el => el.tag === 'button' && el.children === label);
		const field = key => findElement(modal, el => el.id === 'sbm-' + key);
		assert(findElement(tree, el => el.tag === 'span' && el.children === '剩余 80 B'));
		const usage = findElement(tree, el => el.tag === 'progress');
		assert.equal(usage.attrs.value, 20);
		assert.equal(usage.attrs.max, 100);
		for (const title of ['远程订阅', '本地配置'])
			assert(findElement(tree, el => el.tag === 'h3' && el.children === title));
		assert(button(tree, '导入 JSON'));
		assert(button(tree, '更新全部').hidden);
		assert(findElement(tree, el => el.children === '总量 100 B'));
		await button(tree, '更新').attrs.click();
		assert(calls.some(c => c[0] === 'action' && c[1] === 'refresh' && c[2] === 'demo'));
		await button(tree, '新建').attrs.click();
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
		assert(findElement(tree, el => el.tag === 'span' && el.children === '剩余 80 B'));
		const originalRow = results.subscriptions.rows.demo;
		const refresh = polls.at(-1);
		results.subscriptions.rows.demo = { state: 'error', message: '下载超时', attempt: 'now',
			update: 'last', quota: { total: 100, upload: 30, download: 90, updated: 'last' } };
		await refresh();
		assert.equal(findElement(tree, el => el.tag === 'progress').attrs.value, 100);
		for (const text of ['更新失败', '下载超时', '上次成功 last', '用量更新于 last', '剩余 0 B'])
			assert(findElement(tree, el => el.children === text));
		results.subscriptions.rows.demo = { state: 'ok', attempt: 'now', quota: { download: 20, updated: 'now' } };
		await refresh();
		assert(!findElement(tree, el => el.tag === 'progress' || el.children === '用量更新于 now'));
		assert(findElement(tree, el => el.children === '已用 20 B'));
		const sections = deps.uci.sections;
		deps.uci.sections = () => [...sections(), { '.name': 'backup' }];
		const day = new Date();
		const stamp = () => day.toLocaleDateString('sv-SE') + ' 11:52:57';
		results.subscriptions.rows.demo = { state: 'ok', attempt: stamp() };
		day.setDate(day.getDate() - 1);
		results.subscriptions.rows.backup = { state: 'error', attempt: stamp() };
		await refresh();
		assert(!button(tree, '更新全部').hidden);
		assert(!findElement(tree, el => el.attrs?.class === 'sbm-quota'));
		for (const text of ['更新于 11:52:57', '最近尝试 昨天 11:52:57'])
			assert(findElement(tree, el => el.children === text));
		deps.uci.sections = sections;
		delete results.subscriptions.rows.backup;
		results.subscriptions.rows.demo = originalRow;
		await refresh();
		assert(button(tree, '更新全部').hidden);
		console.log('PASS plain section titles, bulk update visibility, relative dates and hidden quota');
		console.log('PASS quota overflow, missing total, cached usage and error details');
	}
	if (id === 'status') {
		assert(findElement(tree, el => el.attrs?.class === 'sbm-state'));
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
		assert(!findElement(tree, el => el.children === '停止').disabled);
		results.selectProfile = { error: '保存失败' };
		await saveChoice.attrs.click();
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
		assert.equal(findElement(tree, el => el.tag === 'a' && el.attrs.href).attrs.href, 'http://router:9696/dashboard/');
		const poll = polls.at(-1);
		results.info = { version: 'sing-box version 1.0.0\nTags: example', ports: [{port:8888,title:'New'}], controller:'localhost:8888' };
		results.status.revision = 'new';
		await poll();
		assert.equal(findElement(tree, el => el.tag === 'a' && el.attrs.href).attrs.href, 'http://router:8888/dashboard/');
		const state = findElement(tree, el => el.attrs?.class === 'sbm-state');
		const dot = state.children[0];
		assert.match(dot.attrs.class, /is-running/);
		const count = calls.length;
		await poll();
		assert.equal(calls.length, count + 1);
		assert.equal(state.children[0], dot);
		const row = findElement(tree, el => el.attrs?.class === 'sbm-actions sbm-controls');
		const labels = () => row.children.map(button => button.children);
		const runningButtons = ['停止', '重启', '检查配置', '应用变更'];
		const stoppedButtons = ['启动', '检查配置'];
		assert.deepEqual(labels(), runningButtons);
		for (const [kind, expected] of [['busy', []], ['unhealthy', ['停止','重启','检查配置']], ['failed', ['停止','启动','检查配置']]]) {
			results.status.state = kind;
			results.status.detail = '测试状态';
			await poll();
			assert.deepEqual(labels(), expected);
			assert.notEqual(state.children[1].children, '运行中');
			assert(!findElement(tree, el => el.tag === 'a' && el.attrs.href));
		}
		delete results.status.state;
		delete results.status.detail;
		await poll();
		assert.deepEqual(labels(), runningButtons);
		const originalAction = deps.wb.action;
		const originalStatus = deps.wb.status;
		deps.wb.action = async op => {
			assert.equal(op, 'stop');
			assert.match(state.children[0].attrs.class, /is-pending/);
			await poll();
			assert.equal(state.children[1].children, '停止中');
			assert.deepEqual(labels(), runningButtons);
			assert(row.children.every(button => button.disabled));
		};
		results.status.pid = 0;
		await findElement(tree, el => el.children === '停止').attrs.click();
		assert.match(state.children[0].attrs.class, /is-stopped/);
		assert.deepEqual(labels(), stoppedButtons);
		deps.wb.action = async op => {
			assert.equal(op, 'start');
			results.status.pid = 42;
			await poll();
			assert.deepEqual(labels(), stoppedButtons);
		};
		await findElement(tree, el => el.children === '启动').attrs.click();
		assert.deepEqual(labels(), runningButtons);
		deps.wb.action = originalAction;
		deps.wb.status = async () => { throw new Error('offline'); };
		await poll();
		assert.match(state.children[0].attrs.class, /is-unknown/);
		assert.deepEqual(labels(), ['检查配置']);
		deps.wb.status = originalStatus;
		results.status.pid = 42;
		await poll();
		assert.match(state.children[0].attrs.class, /is-running/);
		assert.deepEqual(labels(), runningButtons);
		console.log('PASS dynamic controls during start, stop, failed polls and recovery');
		console.log('PASS same-PID dashboard refresh without repeated info calls');
		await findElement(tree, el => el.tag === 'button' && el.children === '检查配置').attrs.click();
		assert.deepEqual(calls.at(-3), ['action','check','']);
		assert.deepEqual(calls.at(-2), ['result','demo']);
		assert.match(notices.at(-1)[0], /失败测试/);
		assert.equal(notices.at(-1)[1], 'danger');
		const btn = findElement(tree, el => el.children === '检查更新');
		const label = findElement(tree, el => el.children === '当前版本 · 管理器 1.0.1-r1 · LuCI 1.0.0-r1');
		assert(label);
		btn.classList = { toggle(key, value) { btn.primary = value; } };
		assert.deepEqual(updateOps, ['version']);
		await btn.attrs.click();
		assert.match(label.textContent, /已是最新/);
		output.check = 'luci-app-' + pkg + '-1.0.2-r1 noarch';
		await btn.attrs.click();
		assert.equal(btn.textContent, '立即更新');
		assert(btn.primary);
		assert.match(label.textContent, /可更新至 1.0.2-r1/);
		await btn.attrs.click();
		assert.deepEqual(updateOps, ['version','refresh','check','refresh','check']);
		confirmed = true;
		output.refresh = false;
		await btn.attrs.click();
		assert.equal(label.textContent, '失败 · apk update');
		assert(!btn.disabled && !btn.primary);
		assert.equal(updateOps.at(-1), 'refresh');
		output.refresh = '';
		await btn.attrs.click();
		output.upgrade = false;
		await btn.attrs.click();
		assert(!reloaded && !btn.disabled);
		assert.equal(label.textContent, '失败 · 安装包');
		output.upgrade = '';
		await btn.attrs.click();
		const running = btn.attrs.click();
		assert(row.children.every(button => button.disabled));
		await btn.attrs.click();
		await running;
		assert.deepEqual(updateOps.slice(-4), ['refresh','check','refresh','upgrade']);
		assert(reloaded);
		console.log('PASS manager version, refresh, check, cancel, retry, upgrade and reload');
	}
}
assert.equal(controls.policy.type, deps.form.RichListValue);
assert(!controls.profile);
assert(!controls.info_url && !controls._quota && !controls._sourceQuota && controls.fast_reload && controls.clear_cron && controls.restart_cron);
controls.rlimit_nofile_soft.testValue = '512';
assert.equal(controls.rlimit_nofile_hard.validate('main','1024'), true);
assert.notEqual(controls.rlimit_nofile_hard.validate('main','128'), true);
for (const fn of polls) await fn();
assert.deepEqual(calls.at(-1), ['log','core','tail']);
console.log('PASS five LuCI views, ACL mapping, dashboard URL, action and log polling');

assert.notEqual(controls.rlimit_nofile_soft.validate('main','2147483647'), true);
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
console.log('PASS passive usage display, removed quota controls and visible action errors');

// Exercise the LuCI entry point with controllable network latency and visibility.
const events = {}, ticks = [], scroll = { scrollTop: 0 };
const listen = (name, fn) => { events[name] = fn; };
let finish, timer, styles = 0;
const slow = new Promise(resolve => { finish = resolve; });
const env = {
	...deps, location: { hash: '#settings' }, history: { scrollRestoration: 'auto' },
	window: { addEventListener: listen },
	document: { scrollingElement: scroll, addEventListener: listen, head: { append(link) {
		assert.match(link.attrs.href, /style\.css$/);
		styles++;
		link.onload();
	} } },
	poll: { add(fn, interval) { assert(!timer); assert.equal(interval, 5); timer = fn; } },
	E(tag, attrs = {}, children = []) {
		return Object.assign(element(tag, attrs, children), {
			classList: { toggle() {} }, removeAttribute(name) { delete attrs[name]; }
		});
	}
};
const source = read('htdocs/luci-static/resources/view/' + pkg + '/app.js');
for (const [, id, alias] of source.matchAll(/require view\.sing-box-openwrt-manager\.(\w+) as (\w+)/g)) {
	env[alias] = {
		load: () => id === 'profiles' ? slow : null,
		render: () => ({ id }), tick: () => ticks.push(id),
		footer: () => ({ id: 'footer' })
	};
}
const app = Function(...Object.keys(env), source)(...Object.values(env));
await app.load();
const root = app.render();
app.addFooter();
await new Promise(resolve => setImmediate(resolve));
const [nav, ...panes] = root.children;
assert.deepEqual(nav.children[0].children.map(li => li.children[0].children), Object.values(titles));
const visible = () => panes.filter(p => !p.hidden).flatMap(p => p.children);
const go = id => { env.location.hash = '#' + id; return events.hashchange(); };
const formNode = visible()[0];
assert.deepEqual(visible().map(n => n.id), ['settings', 'footer']);
scroll.scrollTop = 123;
const loading = go('profiles');
await go('logs');
finish();
await loading;
assert.deepEqual(visible().map(n => n.id), ['logs']);
timer();
env.document.hidden = true;
timer();
env.document.hidden = false;
await go('status');
timer();
assert.deepEqual(ticks, ['logs', 'status']);
await go('settings');
assert.equal(visible()[0], formNode);
assert.equal(scroll.scrollTop, 123);
assert.equal(styles, 1);
console.log('PASS SPA navigation, delayed mounts, form retention, scrolling and foreground polling');
