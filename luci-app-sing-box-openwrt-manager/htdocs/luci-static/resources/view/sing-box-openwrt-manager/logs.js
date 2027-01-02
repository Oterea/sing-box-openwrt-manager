'use strict';
'require baseclass';
'require ui';
'require tools.sing-box-openwrt-manager as wb';

const operations = {
	'manager-check': '检查管理器', 'manager-upgrade': '更新管理器', 'core-save': '保存核心源',
	'core-check': '检查核心', 'core-install': '更新核心', start: '启动', stop: '停止',
	restart: '重启', boot: '开机启动', check: '检查配置', reload: '应用变更',
	refresh: '更新订阅', 'save-profile': '保存配置', 'select-profile': '选择配置', 'profile-delete': '删除配置',
	'subscription-add': '添加订阅', 'subscription-edit': '编辑订阅', 'subscription-delete': '删除订阅', tick: '定时任务', client: '页面请求'
};

const stages = {
	'check-status': '保存检查结果', cleanup: '清理中断任务',
	'job-status': '保存任务结果', 'subscription-status': '保存订阅状态', 'subscription-progress': '保存订阅进度',
	'core-validate': '新核心配置检查', 'rollback-validate': '回滚核心配置检查',
	'rollback-start': '开始回滚', 'core-simulate': '模拟安装核心', 'core-info': '读取核心版本', 'core-version': '比较版本',
	identity: '核对软件包与索引', start: '开始', result: '执行结果', installed: '已安装版本', index: '检查索引', 'verify-index': '验证索引',
	'index-signature': '校验索引签名', 'core-update': '刷新核心源', 'core-fetch': '获取核心包',
	'core-verify': '校验核心包', 'core-add': '安装核心包', 'core-fix': '修复核心包', 'core-del': '移除核心包',
	simulate: '模拟安装', install: '安装', repair: '修复', rollback: '回滚', service: '服务状态',
	subscription: '更新订阅', retry: '重试', download: '下载', validate: '校验配置',
	'download-sing-box-openwrt-manager': '下载 Manager', 'download-luci-app-sing-box-openwrt-manager': '下载 LuCI',
	'verify-sing-box-openwrt-manager': '验证 Manager', 'verify-luci-app-sing-box-openwrt-manager': '验证 LuCI'
};

function entry(line, structured) {
	if (structured && line.startsWith('{')) {
		try {
			const e = JSON.parse(line);
			if (typeof e.message === 'string' && /^(DEBUG|INFO|WARN|ERROR)$/.test(e.level)) {
				const op = operations[e.op] || e.op;
				const time = (e.time || '').slice(0, 19).replace('T', ' ');
				let message = e.message.replace(/[\r\n]+/g, ' ');
				if (message === '开始执行 ' + e.op) message = '开始';
				if (message.startsWith('APK ') && stages[e.stage]) message = message.replace('APK ' + e.stage, stages[e.stage]);
				const text = [time, e.level, op, message, e.ms ? e.ms + ' ms' : ''].filter(Boolean).join('  ');
				return { text, level: e.level, event: e };
			}
		} catch (_) { /* Older versions used plain text. */ }
	}
	const level = /\b(ERROR|FATAL|PANIC)\b|失败/i.test(line) ? 'ERROR'
		: /\bWARN(ING)?\b/i.test(line) ? 'WARN' : /\b(DEBUG|TRACE)\b/i.test(line) ? 'DEBUG' : 'INFO';
	return { text: line, level };
}

function details(title, row) {
	const e = row.event;
	const stage = e?.failed_stage || e?.stage;
	const fields = e ? [
		['时间', e.time?.replace('T', ' ')], ['级别', e.level], ['操作', operations[e.op] || e.op],
		['阶段', stages[stage] || stage], ['任务编号', e.job], ['版本', e.version],
		['尝试次数', e.attempt], ['退出码', e.exit], ['耗时', e.ms == null ? null : e.ms + ' ms']
	].filter(([, value]) => value != null && value !== '') : [];
	const body = e ? [e.message, e.detail].filter(Boolean).join('\n\n') : row.text;
	const text = [title, ...fields.map(([key, value]) => key + '  ' + value), '', body].join('\n');
	ui.showModal(title, [
		wb.button('关闭', () => ui.hideModal(), 'sbm-close'),
		E('dl', { class: 'sbm-failure-meta' }, fields.flatMap(([key, value]) =>
			[E('dt', {}, key), E('dd', {}, document.createTextNode(String(value)))])),
		E('pre', { class: 'sbm-failure-text sbm-log-detail', tabindex: 0 }, document.createTextNode(body)),
		wb.row([wb.button('复制', () => wb.copyText(text, '日志详情'), 'sbm-primary')])
	], 'sbm-page', 'sbm-sub-dialog', 'sbm-failure-dialog');
}

return baseclass.extend({
	render: function() {
		const output = E('div', { class: 'sbm-log-output', tabindex: 0, role: 'region', 'aria-label': '日志内容' });
		const warning = E('p', { class: 'sbm-log-warning', role: 'status', hidden: true });
		const filter = E('input', { type: 'search', placeholder: '搜索日志', 'aria-label': '搜索日志' });
		const source = new ui.Dropdown('app', {
			app: '应用日志', core: '核心日志', update: '更新日志', subscription: '订阅日志', check: '配置检查'
		}, { sort: false, optional: false });
		const level = new ui.Dropdown('all', {
			all: '全部级别', ERROR: '错误', WARN: '警告', INFO: '信息', DEBUG: '调试'
		}, { sort: false, optional: false });
		const select = source.render(), severity = level.render();
		select.setAttribute('aria-label', '日志类型');
		severity.setAttribute('aria-label', '日志级别');
		let current = source.getValue();
		let pendingScroll = false, paused = false, sequence = 0, offset = 0, cursor = '', lastRead;
		let detailRequest = 0, characters = 0;
		const lines = [], liveLimit = 65536;
		// LuCI shares a modal across tabs. Polling must not invalidate a requested detail.
		this.suspend = () => { ++detailRequest; };
		function draw(from = 0) {
			const query = filter.value.toLowerCase(), selected = level.getValue();
			const structured = current !== 'core' && current !== 'check';
			const nodes = [];
			for (let i = from; i < lines.length; i++) {
				const item = lines[i], line = item.text;
				item.node = null;
				if (!line) continue;
				const row = entry(line, structured);
				if (selected !== 'all' && row.level !== selected) continue;
				if (query && !(line + ' ' + row.text).toLowerCase().includes(query)) continue;
				const clickable = row.event || row.level === 'ERROR' || row.level === 'WARN';
				const attrs = { class: 'sbm-log-line', 'data-level': row.level };
				if (clickable) Object.assign(attrs, {
					type: 'button', 'aria-haspopup': 'dialog', title: '查看日志详情',
					click: () => {
						++detailRequest;
						details(row.level === 'ERROR' ? '错误详情' : '日志详情', row);
					}
				});
				item.node = E(clickable ? 'button' : 'div', attrs, document.createTextNode(row.text));
				nodes.push(item.node);
			}
			if (from) output.append(...nodes);
			else output.replaceChildren(...nodes);
			// A request can finish after the user has switched to another tab.
			pendingScroll = output.clientHeight === 0;
			output.scrollTop = output.scrollHeight;
		}
		function appendLines(data, reset) {
			if (reset) lines.length = characters = 0;
			characters += data.length;
			const parts = data.split('\n');
			// Keep the last fragment (possibly empty) until a newline completes it.
			if (lines.length) {
				if (!parts[0]) parts.shift();
				else {
					const tail = lines.pop();
					parts[0] = tail.text + parts[0];
					if (tail.node) output.removeChild(tail.node);
				}
			}
			const from = lines.length;
			for (const text of parts) lines.push({ text });
			// Evict only expired rows, even once the live window stays full.
			let drop = 0;
			while (characters > liveLimit && drop < lines.length - 1) {
				const first = lines[drop++];
				characters -= first.text.length + 1;
				if (first.node) output.removeChild(first.node);
			}
			if (drop) lines.splice(0, drop);
			if (characters > liveLimit) {
				lines[0].text = lines[0].text.slice(-liveLimit);
				characters = lines[0].text.length;
			}
			draw(Math.max(0, from - drop));
		}
		function showWarning() {
			const previous = lastRead ? '，上次成功于 ' + lastRead.toLocaleTimeString('zh-CN', { hour12: false }) : '';
			warning.textContent = '日志刷新失败' + (paused ? '，已暂停' : '，正在重试') + previous;
			warning.hidden = false;
		}
		function showLoading(value) {
			if (value) output.setAttribute('aria-busy', 'true');
			else output.removeAttribute('aria-busy');
			wb.progress(output, value);
		}
		function cancelRead() {
			++sequence;
			showLoading(false);
		}
		async function refresh(foreground = false) {
			const n = ++sequence;
			if (foreground) showLoading(true);
			let r;
			try {
				r = await wb.log(current, 'tail', offset, cursor);
				if (r?.error || typeof r?.data !== 'string') throw new Error('读取日志失败');
			} catch (_) {
				// Keep the last successful slice and cursor, without a toast on every poll.
				if (n === sequence && warning.hidden) showWarning();
				return;
			} finally {
				if (foreground && n === sequence) showLoading(false);
			}
			if (n !== sequence || (!foreground && readingHistory())) return;
			lastRead = new Date();
			warning.hidden = true;
			const reset = !cursor || r.reset;
			cursor = r.cursor || '';
			offset = r.offset || 0;
			if (r.data || reset) appendLines(r.data, reset);
		}
		const pause = wb.button('暂停', () => {
			paused = !paused;
			if (!warning.hidden) showWarning();
			pause.textContent = paused ? '继续' : '暂停';
			if (paused) cancelRead();
			else {
				output.scrollTop = output.scrollHeight;
				return refresh();
			}
		});
		const last = wb.button('最近失败', async () => {
			const request = ++detailRequest, check = current === 'check';
			let r;
			try { r = await wb.log(check ? 'failure' : 'last', 'tail', 0, ''); }
			catch (error) {
				if (request !== detailRequest) return;
				throw error;
			}
			if (request !== detailRequest) return;
			if (r.error) throw new Error(r.error);
			const value = (r.data || '').trim();
			if (!value) return ui.addNotification(null, E('p', {}, '暂无失败记录'), 'info');
			details(check ? '最近一次检查失败' : '最近一次操作失败', entry(value, !check));
		});
		last.setAttribute('aria-haspopup', 'dialog');
		function resetView() {
			++detailRequest;
			cancelRead();
			lastRead = null;
			warning.hidden = true;
			cursor = '';
			offset = 0;
			output.scrollLeft = 0;
			appendLines('', true);
		}
		select.addEventListener('cbi-dropdown-change', wb.guard(async () => {
			const next = source.getValue();
			if (current === next) return;
			current = next;
			last.textContent = current === 'check' ? '检查失败' : '最近失败';
			resetView();
			await refresh(true);
		}));
		function refilter() {
			output.scrollLeft = 0;
			draw();
		}
		severity.addEventListener('cbi-dropdown-change', refilter);
		filter.oninput = refilter;
		// While reading older lines, freeze the window as well as its scroll position.
		function readingHistory() {
			return output.scrollHeight - output.scrollTop > output.clientHeight + 8;
		}
		output.addEventListener('scroll', () => { if (readingHistory()) cancelRead(); });
		this.tick = this.resume = () => {
			if (pendingScroll && output.clientHeight) {
				output.scrollTop = output.scrollHeight;
				pendingScroll = false;
			}
			return paused || output.hasAttribute('aria-busy') || readingHistory() ? null : refresh();
		};
		wb.guard(() => refresh(true))();
		return wb.page('运行日志', [wb.panel('', [
			E('div', { class: 'sbm-actions sbm-log-tools' }, [select, severity, filter, pause, last,
				wb.button('下载完整日志', async () => {
					const name = current;
					wb.download(name + '.log', (await wb.log(name, 'full')).data);
				}), wb.button('清空', async () => {
					const name = current;
					if (!confirm('清空当前日志？')) return;
					if (!(await wb.log(name, 'clear')).ok) throw new Error('清空日志失败');
					if (name === current) {
						resetView();
						await refresh();
					}
				})]),
			warning, output
		])]);
	}
});
