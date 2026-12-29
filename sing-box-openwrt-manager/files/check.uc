// Output only validated, whitespace-free readiness targets, never JSON values
// containing secrets. The core remains responsible for its own schema.
import { readfile } from 'fs';

function reject(reason) {
	warn(reason + '\n');
	exit(1);
}
function device(name) {
	if (type(name) != 'string' || !length(name) || length(name) > 15 ||
	    name == '.' || name == '..' || match(name, /[^A-Za-z0-9_.:-]/))
		reject('无效的网络接口名称');
	return name;
}
let data;
try { data = json(readfile(ARGV[0])); }
catch (e) { reject('不是有效的 JSON'); }
if (type(data) != 'object') reject('需要完整 JSON 对象');
let mode = ARGV[1] || 'inbound';
let inputs = data.inbounds || [];
if (type(inputs) != 'array') reject('inbounds 必须是数组');
if (!length(inputs)) {
	if (mode != 'basic') reject('缺少入站配置');
	for (let k in ['outbounds', 'services', 'endpoints', 'providers'])
		if (type(data[k]) == 'array' && length(data[k])) exit(0);
	reject('空配置');
}
let transparent = false;
for (let s in inputs) {
	if (type(s) != 'object' || type(s.type) != 'string' || !length(s.type))
		reject('入站缺少 type');
	if (s.type == 'tun') {
		print('tun ', s.interface_name ? device(s.interface_name) : '*', '\n');
		transparent = true;
	}
	if (s.type == 'ebpf') {
		// MiChongs defaults to local when neither switch is supplied.
		if ((s.local?.enabled != null || s.shared?.enabled != null) &&
		    !s.local?.enabled && !s.shared?.enabled)
			reject('eBPF 未启用 local 或 shared');
		print('ebpf program\n');
		if (s.shared?.enabled && s.shared.interface) {
			let names = s.shared.interface;
			for (let name in type(names) == 'array' ? names : [names])
				print('link ', device(name), '\n');
		}
		transparent = true;
	}
	if (s.type == 'redirect' || s.type == 'tproxy') transparent = true;
	if (index(['mixed', 'http', 'socks'], s.type) >= 0 && int(s.listen_port) > 0)
		printf('tcp %04X\n', int(s.listen_port));
}
if (mode == 'transparent' && !transparent) reject('缺少透明代理入站');
