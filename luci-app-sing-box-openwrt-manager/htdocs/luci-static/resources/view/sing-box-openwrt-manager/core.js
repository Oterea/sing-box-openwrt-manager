'use strict';
'require baseclass';
'require ui';
'require tools.sing-box-openwrt-manager as wb';

const channels = { stable: 'stable', beta: 'beta', michongs: 'michongs' };
const modes = { auto: '自动选择', ghproxy: 'GitHub 代理', direct: 'GitHub 直连', server: '服务器' };

function field(label, value) {
	return E('div', { class: 'sbm-runtime' }, [
		E('span', {}, label), E('strong', { class: 'sbm-active' }, document.createTextNode(value || '—'))
	]);
}

function installLabel(s) {
	if (!s.Installed) return s.Exists ? '接管并安装' : '安装核心';
	if (s.Compare === '>') return '降级核心';
	if (s.Origin && s.Channel !== s.Origin) return '切换核心';
	return s.Compare === '=' ? '重新安装' : '更新核心';
}

function loadCore() {
	return Promise.all([wb.coreInfo(), wb.info()]);
}

return baseclass.extend({
	load: loadCore,
	render: function(data) {
		const root = wb.page('核心管理', []);
		const writable = !L.hasViewPermission || L.hasViewPermission();
		let generation = 0, editing, previous, retryRead, usedToken;
		this.resume = async () => {
			if (retryRead) return retryRead();
			if (editing?.()) return;
			const n = ++generation;
			const next = await loadCore();
			if (n === generation && !editing?.() && JSON.stringify(next) !== previous) draw(next);
		};
		// A write may already have completed. On reconnect, follow its original
		// token first, then read the actual core and feed state.
		async function reconcile(op, draft, result) {
			const n = ++generation;
			if (result?.ok) draft = null;
			if (!result?.uncertain) {
				let next;
				try { next = await loadCore(); }
				catch (_) { /* Keep only the read-only retry below. */ }
				if (n !== generation) return;
				if (next?.[0]?.Arch && typeof next[1]?.version === 'string') return draw(next, draft);
			}
			const retry = wb.managedButton('重新读取', () => retryRead());
			retryRead = async () => {
				if (retry.disabled || n !== generation) return;
				retry.disabled = true;
				retry.setAttribute('aria-busy', 'true');
				wb.progress(retry, true);
				try { await reconcile(op, draft, await result?.retry?.()); }
				finally { wb.progress(retry, false); }
			};
			const text = op === 'core-install' ? '安装结果待确认' : '核心信息待确认';
			const reason = result?.uncertain ? '暂时无法确认任务结果' : '读取核心信息失败';
			root.replaceChildren(wb.panel('核心信息', [
				E('p', { role: 'status' }, text + ' · ' + reason), wb.row([retry])
			]));
		}
		function draw([s, info], draft) {
			++generation;
			retryRead = null;
			previous = JSON.stringify([s, info]);
			editing = null;
			const build = info.version || '';
			const details = wb.panel('核心信息', [
				field('核心版本', wb.coreVersion(info)),
				field('安装方式', s.Installed ? 'APK' : s.Exists ? '手动安装' : '未安装'),
				field('安装路径', '/usr/bin/sing-box'),
				field('设备架构', s.Arch)
			]);
			const source = wb.panel('软件源设置', [
				field('当前频道', channels[s.Channel] || '尚未配置 wrtbox'),
				field('软件源地址', s.URL)
			]);
			const updates = wb.panel('核心更新', [
				field('已安装版本', s.Installed || (build ? wb.coreVersion(info) : '未安装')),
				field('可用版本', s.Available || '尚未检查'),
				field('上次检查', s.Checked)
			]);
			const full = wb.panel('完整构建信息', [
				E('pre', { class: 'sbm-version' }, document.createTextNode(build || '未检测到可执行的 sing-box 核心'))
			]);
			if (build) full.append(wb.row([wb.button('复制', () => wb.copyText(build, '构建信息'))]));
			root.replaceChildren(details, source, updates, full);
			if (s.Problem || !writable) {
				source.append(E('p', {}, document.createTextNode(s.Problem || '当前账号只有查看权限')));
				return;
			}
			const savedChannel = s.Channel || 'stable', savedMode = s.Mode || 'auto';
			const channel = new ui.Dropdown(draft?.channel || savedChannel, channels, { optional: false, sort: false });
			const mode = new ui.Dropdown(draft?.mode || savedMode, modes, { optional: false, sort: false });
			const notice = E('p', { role: 'status', class: 'sbm-core-note' });
			const actions = wb.row([]);
			let busy = false;
			function choice() { return channel.getValue() + '-' + mode.getValue(); }
			function changed() { return choice() !== s.Channel + '-' + s.Mode || s.NeedsKey; }
			async function run(op, progress) {
				if (busy || (op !== 'core-save' && changed())) return;
				if (op === 'core-install') {
					const label = installLabel(s);
					const prompt = [label + ' · ' + channels[s.Channel], (s.Installed || (s.Exists ? '手动安装' : '未安装')) + ' → ' + s.Available];
					if (s.Exists && !s.Installed) prompt.push('将替换手动安装的核心文件。');
					if (s.Running) prompt.push('安装时将重启托管核心，现有连接可能中断。');
					if (s.Compare === '>') prompt.push('低版本可能无法使用当前配置。');
					if (!window.confirm(prompt.join('\n'))) return;
				}
				++generation;
				busy = true;
				fields.inert = true;
				save.disabled = true;
				const saving = op === 'core-save';
				const draft = saving ? { channel: channel.getValue(), mode: mode.getValue() } : null;
				const feedback = saving ? notice : E('span', { role: 'status' });
				feedback.classList.add('sbm-progress');
				feedback.textContent = progress;
				wb.progress(feedback, true);
				actions.replaceChildren(...(saving ? [] : [feedback]));
				if (op === 'core-install') usedToken = s.Token;
				let result;
				try {
					result = await wb.action(op, op === 'core-install' ? s.Token : choice());
				} finally {
					await reconcile(op, draft, result);
					wb.progress(feedback, false);
				}
			}
			const save = wb.managedButton('保存并刷新', () => run('core-save', '正在验证 wrtbox 软件源…'), 'sbm-primary');
			const check = wb.managedButton(s.Installed ? '检查更新' : '检查版本', () => run('core-check', '正在刷新索引…'));
			const install = wb.managedButton(installLabel(s), () => run('core-install', '正在下载、校验并安装核心…'), 'sbm-primary');
			function sync() {
				if (busy) return;
				save.disabled = !changed();
				notice.textContent = changed() ? '保存后刷新 wrtbox 索引，当前核心不会改变。' : '仅切换 wrtbox 频道，保留其他软件源。';
				actions.replaceChildren(...(changed() ? ['请先保存软件源设置'] : s.Token && s.Token !== usedToken ? [check, install] : [check]));
			}
			function picker(title, widget) {
				const el = widget.render();
				el.setAttribute('aria-label', title);
				el.addEventListener('cbi-dropdown-change', () => { ++generation; sync(); });
				return E('div', { class: 'sbm-picker' }, [E('span', {}, title), el]);
			}
			const fields = E('div', { class: 'sbm-core-fields' }, [picker('核心频道', channel), picker('下载方式', mode)]);
			source.append(fields, notice, wb.row([save]));
			editing = () => busy || channel.getValue() !== savedChannel || mode.getValue() !== savedMode;
			updates.append(actions);
			sync();
		}
		draw(data);
		return root;
	}
});
