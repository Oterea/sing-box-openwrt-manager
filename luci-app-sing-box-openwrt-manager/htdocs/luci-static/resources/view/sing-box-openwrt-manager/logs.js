'use strict';
'require baseclass';
'require ui';
'require tools.sing-box-openwrt-manager as wb';

return baseclass.extend({
	render: function() {
		const output = E('textarea', { class: 'sbm-log-output', readonly: true, wrap: 'off', 'aria-label': '日志内容' });
		const filter = E('input', { type: 'search', placeholder: '筛选日志' });
		const source = new ui.Dropdown('app', {
			app: '应用日志', core: '核心日志', check: '配置检查', failure: '最近一次检查失败'
		}, { sort: false, optional: false });
		const select = source.render();
		select.setAttribute('aria-label', '日志类型');
		let current = source.getValue();
		let paused = false, data = '', sequence = 0;
		function draw() {
			const text = filter.value ? data.split('\n').filter(l => l.includes(filter.value)).join('\n') : data;
			if (output.value === text) return;
			const top = output.scrollTop, left = output.scrollLeft;
			const follow = output.scrollHeight - top <= output.clientHeight + 8;
			output.value = text;
			output.scrollLeft = left;
			output.scrollTop = follow ? output.scrollHeight : top;
		}
		async function refresh() {
			const n = ++sequence;
			const r = await wb.log(current, 'tail');
			if (n === sequence) { data = r.data || ''; draw(); }
		}
		const pause = wb.button('暂停', () => {
			paused = !paused;
			pause.textContent = paused ? '继续' : '暂停';
			if (paused) ++sequence;
			else return refresh();
		});
		select.addEventListener('cbi-dropdown-change', wb.guard(async () => {
			const next = source.getValue();
			if (current === next) return;
			current = next;
			data = '';
			draw();
			await refresh();
		}));
		filter.oninput = draw;
		this.tick = this.resume = () => paused ? null : refresh();
		wb.guard(refresh)();
		return wb.page('运行日志', [wb.panel('', [
			E('div', { class: 'sbm-actions sbm-log-tools' }, [select, filter, pause, wb.button('下载完整日志', async () => {
				const name = current;
				wb.download(name + '.log', (await wb.log(name, 'full')).data);
			}), wb.button('清空', async () => {
				if (confirm('清空当前日志？')) {
					if (!(await wb.log(current, 'clear')).ok) throw new Error('清空日志失败');
					await refresh();
				}
			})]), E('p', {}, '每 5 秒刷新末尾 16 KiB。'), output])]);
	}
});
