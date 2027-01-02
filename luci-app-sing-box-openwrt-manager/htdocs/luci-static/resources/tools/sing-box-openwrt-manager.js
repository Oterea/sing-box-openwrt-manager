'use strict';
'require baseclass';
'require rpc';
'require ui';

function method(name, params) {
	return rpc.declare({ object: 'luci.sing-box-openwrt-manager', method: name, params: params || [], reject: true });
}
const result = method('result', ['token']);
const report = method('report', ['code', 'token', 'op']);
function clientEvent(code, token = '', op = '') {
	// Logging is best effort during a lost connection. Never send the exception or form data.
	report(code, token, op).catch(() => {});
}
const submit = method('action', ['op', 'id']);

const profile = method('profile', ['op', 'id', 'data', 'offset', 'token', 'revision']);
const log = method('log', ['name', 'op', 'offset', 'cursor']);
const chunk = 49152;
const progressTimers = new WeakMap();

function actionButton(text, click, style) {
	return E('button', { type: 'button', class: 'btn sbm-action ' + (style || ''), click }, text);
}

async function readParts(fetch) {
	let size, offset = 0;
	const parts = [];
	do {
		const r = await fetch(offset);
		if (r.error || typeof r.bytes !== 'string') throw new Error(r.error || '读取失败');
		if (size == null) size = r.size;
		const bytes = Uint8Array.from(atob(r.bytes), c => c.charCodeAt(0));
		if (r.size < size || (!bytes.length && offset < size)) throw new Error('文件已变化，请重试');
		parts.push(bytes.subarray(0, size - offset));
		offset += bytes.length;
	} while (offset < size);
	return new Blob(parts);
}

// Manager updates have their own inline feedback and version verification.
function reportResult(caption, state) {
	if (caption) {
		const suffix = state.uncertain ? ' · ' : state.ok ? '成功 · ' : '失败 · ';
		const text = caption + suffix + state.message;
		ui.addNotification(null, E('p', {}, document.createTextNode(text)),
			state.uncertain ? 'warning' : state.ok ? 'info' : 'danger');
	}
	return state;
}

// A retry only observes the original job. A lost reply never repeats a write.
async function watchJob(token, op, caption, onProgress) {
	function unconfirmed(code, message) {
		clientEvent(code, token, op);
		return reportResult(caption, { uncertain: true, message,
			retry: () => watchJob(token, op, caption, onProgress) });
	}
	let errors = 0;
	for (let i = 0; i < 305; i++) {
		let state;
		try {
			state = await result(token);
			if (typeof state?.done !== 'boolean') throw new Error('任务响应无效');
			if (errors) clientEvent('reconnect', token, op);
			errors = 0;
		} catch (_) {
			if (++errors > 5) return unconfirmed('poll', '暂时无法确认任务结果，请核对状态和日志');
			await new Promise(resolve => setTimeout(resolve, 1500));
			continue;
		}
		if (state.progress && onProgress) onProgress(state.progress);
		if (state.done) return reportResult(caption, state);
		await new Promise(resolve => setTimeout(resolve, i < 4 ? 125 : i < 7 ? 300 : i < 15 ? 1000 : 2000));
	}
	return unconfirmed('timeout', '等待结果超时，请核对状态和日志');
}

// Account for the visible viewport as well as scrolling LuCI shells and dialogs.
function positionMenu(box, menu, resized) {
	const viewport = window.visualViewport;
	let top = viewport?.offsetTop || 0;
	let bottom = top + (viewport?.height || window.innerHeight);
	for (let p = box.parentElement; p && p !== document.body; p = p.parentElement) {
		if (getComputedStyle(p).overflowY === 'visible') continue;
		const start = p.getBoundingClientRect().top + p.clientTop;
		top = Math.max(top, start);
		bottom = Math.min(bottom, start + p.clientHeight);
	}

	let rect = box.getBoundingClientRect();
	if (resized && (rect.top < top || rect.bottom > bottom)) {
		// Rotation can move the anchor off screen. Leave ordinary page scroll alone.
		box.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
		rect = box.getBoundingClientRect();
	}
	// Allow for the 4px menu gap and 8px of clearance at the viewport edge.
	const above = rect.top - top - 12, below = bottom - rect.bottom - 12;
	const full = menu.scrollHeight, up = below < full && above > below;
	let height = Math.max(0, Math.floor(up ? above : below));
	// Single-line options match the field height. Avoid cutting a label in half.
	const row = box.offsetHeight;
	if (height < full && height >= row && full === row * menu.childElementCount)
		height -= height % row;
	menu.toggleAttribute('data-sbm-up', up);
	menu.style.setProperty('--sbm-menu-height', height + 'px');

	const item = menu.querySelector('li:focus') || menu.querySelector('li[selected]');
	if (!item) return;
	if (item.offsetTop < menu.scrollTop) menu.scrollTop = item.offsetTop;
	else if (item.offsetTop + item.offsetHeight > menu.scrollTop + menu.clientHeight)
		menu.scrollTop = item.offsetTop + item.offsetHeight - menu.clientHeight;
}

function watchMenu(box) {
	const menu = box.querySelector('ul.dropdown');
	if (!menu) return;
	const events = new AbortController();
	const { signal } = events;
	const observer = new ResizeObserver(update);
	function stop() {
		events.abort();
		observer.disconnect();
		menu.removeAttribute('data-sbm-up');
		menu.style.removeProperty('--sbm-menu-height');
	}
	function update(ev) {
		if (!box.hasAttribute('open') || !box.isConnected) return stop();
		if (!box.getClientRects().length) {
			box.dispatchEvent(new CustomEvent('cbi-dropdown-close'));
			return;
		}
		positionMenu(box, menu, ev?.type === 'resize');
	}
	// Internal scrolling must never snap back to the selected item.
	window.addEventListener('scroll', ev => {
		if (ev.target === window || ev.target.contains(box)) update();
	}, { capture: true, signal });
	window.addEventListener('resize', update, { signal });
	window.visualViewport?.addEventListener('resize', update, { signal });
	window.visualViewport?.addEventListener('scroll', update, { signal });
	box.addEventListener('cbi-dropdown-change', stop, { signal });
	observer.observe(box);
	update();
}

function prepareDropdown(widget) {
	const open = widget.openDropdown;
	// LuCI centers touch dropdowns by scrolling their parent. Keep the field
	// stationary and let only the options scroll, without changing other views.
	if ('ontouchstart' in window) widget.getScrollParent = box => box;
	widget.openDropdown = function(box) {
		open.call(this, box);
		watchMenu(box);
	};
	return widget;
}

// LuCI places dialogs outside #view. Only Manager's styles read this attribute.
const themeKey = 'sing-box-openwrt-manager.theme';
const systemDark = window.matchMedia('(prefers-color-scheme: dark)');
let themeMode = 'system';
function syncTheme() {
	document.documentElement.dataset.sbmTheme = themeMode === 'system'
		? (systemDark.matches ? 'dark' : 'light') : themeMode;
}
function applyTheme(mode) {
	themeMode = mode === 'light' || mode === 'dark' ? mode : 'system';
	syncTheme();
}

return baseclass.extend({
	// Delay only the visual feedback. Keep the same deadline across polls and hidden tabs.
	progress: function(node, active, caption) {
		if (progressTimers.has(node) === active) return;
		function waiting(value) {
			node.classList.toggle('sbm-waiting', value);
			node.classList.toggle('sbm-ready', active && !value);
			caption?.classList.toggle('sbm-waiting', value);
		}
		waiting(active);
		if (active) {
			progressTimers.set(node, setTimeout(() => waiting(false), 150));
		} else {
			clearTimeout(progressTimers.get(node));
			progressTimers.delete(node);
		}
	},
	initTheme: function() {
		let mode;
		try { mode = window.localStorage.getItem(themeKey); }
		catch (_) { /* Storage can be blocked by the browser. */ }
		applyTheme(mode);
		systemDark.addEventListener?.('change', syncTheme);
	},
	themeMode: () => themeMode,
	setThemeMode: function(mode) {
		if (mode === this.themeMode()) return;
		applyTheme(mode);
		try { window.localStorage.setItem(themeKey, this.themeMode()); }
		catch (_) { /* Keep the choice for this page even when storage is unavailable. */ }
	},
	validateCron: function(value, example = '0 */6 * * *') {
		if (!value) return true;
		const parts = value.trim().split(/\s+/);
		const valid = parts.length === 5 && parts.every((part, i) => {
			const lo = [0, 0, 1, 1, 0][i], hi = [59, 23, 31, 12, 7][i];
			return part.split(',').every(item => {
				const m = /^(\*|[0-9]+(?:-[0-9]+)?)(?:\/([0-9]+))?$/.exec(item);
				if (!m || (m[2] && +m[2] < 1)) return false;
				if (m[1] === '*') return true;
				const [a, b = a] = m[1].split('-').map(Number);
				return lo <= a && a <= b && b <= hi;
			});
		});
		return valid || '请输入有效的五段 Cron，例如 ' + example;
	},
	diagnostics: method('diagnostics'),
	status: method('status', ['resources']),
	selectProfile: method('selectProfile', ['profile']),
	subscriptions: method('subscriptions'),
	subscription: method('subscription', ['op', 'id', 'data']),
	info: method('info'),
	coreInfo: method('coreInfo'),
	managerInfo: method('managerInfo'),
	coreVersion: function(info) {
		const m = (info.version || '').match(/^sing-box version\s+(\S+)/m);
		return m ? m[1] : (info.version || '').split('\n')[0] || '未检测到核心';
	},
	files: method('files'),
	profile: async function(op, id, data, revision = 'new') {
		if (op === 'read') {
			for (let attempt = 0; ; attempt++) {
				let stamp = '', changed = false;
				try {
					const file = await readParts(async offset => {
						const r = await profile('part', id, '', offset, '', stamp);
						changed = !!r.changed || (!!stamp && r.revision !== stamp);
						if (changed || !r.revision) throw new Error(r.error || '配置文件已变化，请重新读取');
						stamp = r.revision;
						return r;
					});
					return { data: await file.text(), revision: stamp };
				} catch (e) {
					if (!changed || attempt) throw e;
				}
			}
		}
		if (op !== 'save') return profile(op, id, data, 0, '', '');
		const bytes = new TextEncoder().encode(data);
		if (!bytes.length || bytes.length > 8388608) throw new Error('配置需在 8 MiB 以内');
		const start = await profile('begin', id, '', 0, '', '');
		if (!start.token) throw new Error(start.error || '无法开始上传');
		for (let n = 0; n < bytes.length; n += chunk) {
			const block = bytes.subarray(n, n + chunk);
			const encoded = btoa(String.fromCharCode(...block));
			const r = await profile(n + block.length === bytes.length ? 'finish' : 'append', id, encoded, n, start.token, revision);
			if (!r.ok) throw new Error(r.error || '上传失败');
		}
		return { ok: true };
	},
	log: async function(name, op, offset = 0, cursor = '') {
		if (op === 'full') {
			// A rotation invalidates both halves. Retry the whole pair only once.
			for (let attempt = 0; ; attempt++) {
				let snapshot = '', changed = false;
				const read = file => readParts(async n => {
					const r = await log(name, file, n, snapshot);
					snapshot = r.cursor || '';
					changed = !!r.changed;
					return r;
				});
				try { return { data: new Blob([await read('previous'), await read('part')]) }; }
				catch (e) {
					if (!changed || attempt) throw e;
				}
			}
		}
		const response = await log(name, op, offset, cursor);
		if (typeof response.bytes === 'string')
			response.data = new TextDecoder().decode(Uint8Array.from(atob(response.bytes), c => c.charCodeAt(0)));
		return response;
	},
	action: async function(op, id, title, onProgress) {
		const label = { start: '启动', stop: '停止', restart: '重启', reload: '应用变更',
			check: '配置检查', refresh: '更新订阅', 'core-save': '保存并刷新', 'core-check': '检查核心版本',
			'core-install': '安装核心' }[op];
		const caption = label && op === 'refresh' && id ? label + ' ' + (title || id) : label;
		let job;
		try { job = await submit(op, id || ''); }
		catch (_) {
			clientEvent('submit');
			return reportResult(caption, { uncertain: true, message: '提交结果未确认，请核对实际状态和日志' });
		}
		if (!job.ok) throw new Error('提交失败');
		return watchJob(job.token, op, caption, onProgress);
	},
	// LuCI handles busy state, but rejected custom callbacks need a visible notice.
	guard: function(fn) {
		return async function(...args) {
			try { return await fn.apply(this, args); }
			catch (e) {
				ui.addNotification(null, E('p', {}, document.createTextNode(e?.message || '操作失败，请查看应用日志')), 'danger');
			}
		};
	},
	// Anchor the moving mask to the first cell without adding another tab or input.
	addSlider: function(group, titles, shortTitles = []) {
		const labels = titles.map((title, i) => E('span', {
			'data-title': title, 'data-short': shortTitles[i] || null
		}));
		group.classList.add('sbm-segments');
		group.children[0].append(E('span', { class: 'sbm-thumb', 'aria-hidden': 'true' }, [
			E('span', { class: 'sbm-thumb-labels' }, labels)
		]));
	},
	prepareDropdown,
	dropdown: function(value, choices, id) {
		return prepareDropdown(new ui.Dropdown(value, choices, { id, optional: false, sort: false }));
	},
	button: function(text, fn, style) {
		return actionButton(text, ui.createHandlerFn(this, this.guard(fn)), style);
	},
	// These actions already manage their own progress and disabled state.
	// LuCI's handler would show a second spinner and always re-enable the button.
	managedButton: function(text, fn, style) {
		return actionButton(text, this.guard(fn), style);
	},
	row: function(items) {
		return E('div', { class: 'sbm-actions' }, items);
	},
	page: function(title, panels) {
		return E('div', { class: 'sbm-page', role: 'region', 'aria-label': title }, panels);
	},
	panel: function(title, items) {
		return E('section', { class: 'sbm-panel' }, [...(title ? [E('h3', {}, title)] : []), ...items]);
	},
	copyText: async function(text, label) {
		let copied = false;
		if (window.isSecureContext && navigator.clipboard) {
			try {
				await navigator.clipboard.writeText(text);
				copied = true;
			} catch (_) { /* Fall back for denied clipboard permissions. */ }
		}
		if (!copied) {
			const box = E('textarea', { readonly: true, style: 'position:fixed;left:-9999px;top:0' });
			box.value = text;
			const active = document.activeElement;
			(document.querySelector('#modal_overlay > .modal') || document.body).append(box);
			try {
				box.select();
				if (!document.execCommand('copy')) throw new Error('请手动选择并复制' + label);
			} finally {
				box.remove();
				active?.focus();
			}
		}
		ui.addNotification(null, E('p', {}, '已复制' + label), 'info');
	},
	download: function(name, data) {
		const url = URL.createObjectURL(new Blob([data], { type: 'application/octet-stream' }));
		E('a', { href: url, download: name }).click();
		setTimeout(() => URL.revokeObjectURL(url), 1000);
	}
});
