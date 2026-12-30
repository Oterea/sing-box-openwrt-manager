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
	subscription: { ok: true },
	status: { pid: 42, active: 'file:demo', ticks: 10, rss: 1024, uptime: 60 },
	info: { ports: [{ port: 9696, title: 'Zashboard' }], controller: '0.0.0.0:9695' },
	files: { names: ['demo'] }, log: { data: 'ok' }, action: { ok: true, token: 'demo' },
	result: { done: true, ok: false, message: '失败测试' },
	diagnostics: {bytes: btoa('archive')},
	subscriptions: { rows: { demo: { state: 'ok', quota: {total:100,download:20,updated:'now'} } } }
};
function element(tag, attrs, children) {
	return { tag, attrs, children, value: '', id: attrs?.id, type: attrs?.type, addEventListener() {},
		focus() {}, contains(el) { return !!findElement(this, node => node === el); },
		setAttribute(name, value) { this.attrs[name] = value; },
		replaceChildren(...v) { this.children = v; }, append(v) { this.children.push(v); } };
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
	E: element, L: { resource: path => '/luci-static/resources/' + path }, baseclass: { extend }, view: { extend }, location: { hostname: 'router' },
	document: { createTextNode: String }, poll: { add: fn => polls.push(fn) },
	uci: { load() {}, unload() {}, get() {}, sections: () => [{ '.name': 'demo', url: 'https://example.org/test' }] },
	ui: {
		showModal(title, children) { modal = element('dialog', {title}, children); },
		hideModal() { modal = null; },
		Dropdown: class {
			constructor(value, choices) {
				this.node = element('div', {class: 'cbi-dropdown'}, Object.values(choices));
				this.node.value = value;
				this.node.setAttribute = (name, val) => { this.node.attrs[name] = val; };
				this.node.addEventListener = (name, fn) => { this.node[name] = fn; };
			}
			render() { return this.node; }
			getValue() { return this.node.value; }
		},
		createHandlerFn: (_, fn) => fn, addNotification(_, body, style) { notices.push([body.children, style]); } },
	form: { RichListValue: Symbol('RichListValue'), Map: class {
		section() { const s = { handleAdd() { return true; }, handleRemove() { return true; }, tab() {}, taboption(_, ...args) { return this.option(...args); },
			option(type, key) { return controls[key] = { type, renderWidget: widget => widget, value() {}, formvalue() { return this.testValue; } }; } }; sections.push(s); return s; }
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
const pages = Object.values(menu).filter(m => m.action.type === 'view');
assert.equal(pages.length, 4);
for (const page of pages) {
	const view = load('view/' + page.action.path);
	const tree = await view.render(await view.load?.());
	assert.equal(tree.attrs.class, 'sbm-page');
	assert.match(findElement(tree, el => el.tag === 'link').attrs.href, /style\.css$/);
	assert.equal(tree.attrs['aria-label'], page.title);
	assert(!findElement(tree, el => el.children === 'sing-box manager'));
	if (page.action.path.endsWith('logs')) {
		const source = findElement(tree, el => el.attrs?.['aria-label'] === '日志类型');
		assert.equal(source.value, 'app');
		assert.equal(source.children.length, 4);
		for (const name of ['check', 'failure', 'core']) {
			source.value = name;
			await source['cbi-dropdown-change']();
			assert.deepEqual(calls.at(-1), ['log', name, 'tail']);
		}
	}
	if (page.action.path.endsWith('profiles')) {
		const button = (node, label) => findElement(node, el => el.tag === 'button' && el.children === label);
		const field = key => findElement(modal, el => el.id === 'sbm-' + key);
		assert(findElement(tree, el => el.tag === 'p' && /剩余 80.00 B/.test(el.children)));
		await button(tree, '更新').attrs.click();
		assert(calls.some(c => c[0] === 'action' && c[1] === 'refresh' && c[2] === 'demo'));
		await button(tree, '编辑').attrs.click();
		assert.equal(field('name').readOnly, true);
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
		field('name').value = 'a'.repeat(65);
		field('url').value = 'https://example.org/new';
		const save = button(modal, '保存');
		await save.attrs.click();
		assert.match(findElement(modal, el => el.attrs?.role === 'alert').textContent, /订阅名限/);
		field('name').value = 'newsub';
		field('update_cron').value = '*/0 * * * *';
		await save.attrs.click();
		assert(!calls.some(c => c[0] === 'subscription'));
		field('update_cron').value = '';
		await save.attrs.click();
		assert.equal(modal, null);
		const add = calls.find(c => c[0] === 'subscription');
		assert.deepEqual(add.slice(1,3), ['add', 'newsub']);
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
		const choice = controls.profile;
		assert.equal(choice.optional, true);
		const original = deps.uci.sections;
		deps.uci.sections = () => [{ '.name': 'newsub' }];
		assert.deepEqual(Object.keys(choice.transformChoices()), ['', 'file:demo', 'subscription:newsub']);
		deps.uci.sections = original;
		assert.deepEqual(Object.keys(choice.transformChoices()), ['', 'file:demo', 'subscription:demo']);
		console.log('PASS live subscription choices after add and remove');
		assert(findElement(tree, el => el.tag === 'p' && /剩余 80.00 B/.test(el.children)));
	}
	if (page.action.path.endsWith('status')) {
		assert(findElement(tree, el => el.attrs?.class === 'sbm-state'));
		let archive;
		deps.wb.download = (filename, data) => { archive = [filename, Buffer.from(data).toString()]; };
		await findElement(tree, el => el.children === '导出诊断包').attrs.click();
		assert.match(archive[0], /tar\.gz$/);
		assert.equal(archive[1], 'archive');
		assert.equal(findElement(tree, el => el.tag === 'a' && el.attrs.href).attrs.href, 'http://router:9696/dashboard/');
		const poll = polls.at(-1);
		results.info = { ports: [{port:8888,title:'New'}], controller:'localhost:8888' };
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
		const originalAction = deps.wb.action;
		const originalStatus = deps.wb.status;
		deps.wb.action = async op => {
			assert.equal(op, 'stop');
			assert.match(state.children[0].attrs.class, /is-pending/);
			await poll();
			assert.equal(state.children[1].children, '停止中');
		};
		results.status.pid = 0;
		await findElement(tree, el => el.children === '停止').attrs.click();
		assert.match(state.children[0].attrs.class, /is-stopped/);
		deps.wb.action = originalAction;
		deps.wb.status = async () => { throw new Error('offline'); };
		await poll();
		assert.match(state.children[0].attrs.class, /is-unknown/);
		deps.wb.status = originalStatus;
		results.status.pid = 42;
		await poll();
		assert.match(state.children[0].attrs.class, /is-running/);
		console.log('PASS indicator continuity, pending action, stop and polling recovery');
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
		assert(findElement(tree, el => el.children === '启动').disabled);
		await btn.attrs.click();
		await running;
		assert.deepEqual(updateOps.slice(-4), ['refresh','check','refresh','upgrade']);
		assert(reloaded);
		console.log('PASS manager version, refresh, check, cancel, retry, upgrade and reload');
	}
}
for (const key of ['profile', 'policy'])
	assert.equal(controls[key].type, deps.form.RichListValue);
assert(!controls.info_url && !controls._quota && !controls._sourceQuota && controls.fast_reload && controls.clear_cron && controls.restart_cron);
controls.rlimit_nofile_soft.testValue = '512';
assert.equal(controls.rlimit_nofile_hard.validate('main','1024'), true);
assert.notEqual(controls.rlimit_nofile_hard.validate('main','128'), true);
for (const fn of polls) await fn();
assert.deepEqual(calls.at(-1), ['log','core','tail']);
console.log('PASS four LuCI views, ACL mapping, dashboard URL, action and log polling');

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
