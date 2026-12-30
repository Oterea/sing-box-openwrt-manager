'use strict';
'require view';
'require form';
'require tools.sing-box-openwrt-manager as wb';

return view.extend({
	load: () => wb.status(),
	render: async function(status) {
		const m = new form.Map('sing-box-openwrt-manager', '');
		const main = m.section(form.NamedSection, 'main', 'settings');
		main.tab('general', '常规设置', 'Go 参数留空使用默认值。修改后请保存并重启核心。');
		main.tab('schedule', '定时任务', 'Cron 格式为分、时、日、月、星期（周日为 0 或 7）。支持 *、列表、范围和步长。');
		main.tab('limits', '进程资源限制',
			'留空继承系统值，修改后需重启核心。设置硬限制时须填写软限制。内存项可填 unlimited。虚拟地址空间过小会导致启动失败。');
		const s = { option: (...args) => main.taboption('general', ...args) };
		const schedule = { option: (...args) => main.taboption('schedule', ...args) };
		s.option(form.Flag, 'enabled', '开机自动启动').default = '0';
		s.option(form.Flag, 'fast_reload', '快速重载',
			'应用配置或自动应用订阅时通过 SIGHUP 重载，连接可能中断。手动重启仍会重建进程。').default = '0';
		const policy = s.option(form.RichListValue, 'policy', '配置完整性检查');
		policy.value('inbound', '至少一个入站（默认）');
		policy.value('transparent', '必须包含 TUN、eBPF、Redirect 或 TPROXY');
		policy.value('basic', '仅检查基本结构，允许无入站');
		policy.default = 'inbound';
		for (const [key, title, min, max, def] of [
			['start_delay', '开机延迟（秒）', 0, 300, '0'],
			['memory_mib', 'GOMEMLIMIT 软限制（MiB）', 16, 4096],
			['cpus', 'GOMAXPROCS 并行度', 1, 256],
			['log_kib', '单个日志清空阈值（KiB）', 64, 4096, '512']
		]) {
			const o = s.option(form.Value, key, title);
			o.datatype = 'range(' + min + ',' + max + ')';
			if (def) o.default = def;
			if (key === 'log_kib') o.description = '每分钟检查一次。';
		}
		const at = schedule.option(form.Value, 'restart_at', '每日重启时间');
		at.placeholder = '04:00';
		at.validate = (_, v) => !v || /^([01]\d|2[0-3]):[0-5]\d$/.test(v) || '请输入 HH:MM';
		wb.cron(schedule, form, 'restart_cron', '重启 Cron', '0 4 * * 1-5', '优先于每日重启时间。两项都留空可关闭定时重启。');
		wb.cron(schedule, form, 'clear_cron', '清空日志 Cron', '0 3 * * 0', '保留最近一次配置检查失败记录。');

		for (const [key, title] of Object.entries({ nofile: '文件描述符数', nproc: '进程数（按用户）',
			as: '虚拟地址空间（KiB）', data: '数据段（KiB）', stack: '栈（KiB）' })) {
			const soft = main.taboption('limits', form.Value, 'rlimit_' + key + '_soft', title + ' · 软限制');
			const hard = main.taboption('limits', form.Value, 'rlimit_' + key + '_hard', title + ' · 硬限制');
			const names = { nofile: 'open files', nproc: 'processes', as: 'address space', data: 'data size', stack: 'stack size' };
			const actual = status.limits?.[names[key]];
			if (actual) {
				const show = v => v === 'unlimited' || key === 'nofile' || key === 'nproc' ? v : (+v / 1024) + ' KiB';
				soft.description = '当前值 ' + show(actual[0]);
				hard.description = '当前值 ' + show(actual[1]);
			}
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
		return wb.page('插件设置', [wb.panel('', [await m.render()])]);
	}
});
