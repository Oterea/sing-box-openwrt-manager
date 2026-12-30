#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
mkdir -p "$root/profiles" "$root/run"
plugin=luci-app-sing-box-openwrt-manager/root/usr/share/rpcd/ucode/luci.sing-box-openwrt-manager
ucode "$plugin"
sed -e "s|/etc/sing-box-openwrt-manager/|$root/|g" -e "s|/tmp/sing-box-openwrt-manager/|$root/|g" \
	-e 's|/etc/init.d/sing-box-openwrt-manager|/bin/false|g' -e '/^return { .luci.sing-box-openwrt-manager/d' "$plugin" >"$root/test.uc"
mkdir "$root/delta"
echo "config settings 'main'" >"$root/sing-box-openwrt-manager"
sed "s|cursor()|cursor('$root','$root/delta')|g" "$root/test.uc" >"$root/subscription.uc"
cat >>"$root/subscription.uc" <<'END'
let sub = {url:'https://example.org/test',user_agent:'',prefer:'cache',timeout:'30',retries:'1',update_at:'03:00',update_cron:'0 */6 * * *',auto_apply:'1'};
function modify(action, name) {
	return methods.subscription.call({args:{op:action,id:name,data:sprintf('%J',sub)}});
}
assert(modify('add','demo').ok);
assert(modify('add','demo').error);
assert(modify('add','main').error);
assert(modify('edit','main').error);
assert(modify('delete','main').error);
assert(modify('add','a-b').error);
sub.timeout = '0';
assert(modify('edit','demo').error);
sub.timeout = '60';
sub.update_cron = '';
assert(modify('edit','demo').ok);
let conf = 'sing-box-openwrt-manager';
let store = cursor(base, base + 'delta');
assert(store.get(conf,'demo','timeout') == '60');
assert(store.get(conf,'demo','update_cron') == null);
function selectProfile(value) {
	return methods.selectProfile.call({args:{profile:value}});
}
assert(selectProfile('subscription:main').error);
assert(selectProfile('file:missing').error);
assert(selectProfile('file:../test').error);
assert(selectProfile('subscription:demo').ok);
assert(cursor(base, base + 'delta').get(conf,'main','profile') == 'subscription:demo');
assert(modify('delete','demo').error);
fs.writefile(base + 'profiles/test.json', '{}');
assert(selectProfile('file:test').ok);
assert(cursor(base, base + 'delta').get(conf,'main','profile') == 'file:test');
assert(selectProfile('').ok);
assert(cursor(base, base + 'delta').get(conf,'main','profile') == null);
assert(selectProfile('').ok);
fs.unlink(base + 'profiles/test.json');
assert(modify('delete','demo').ok);
assert(modify('edit','demo').error);
print('PASS isolated subscription CRUD and selection protection\n');
END
ucode "$root/subscription.uc"
cat >>"$root/test.uc" <<'END'
let data = ' {\r\n "outbounds": [{"type":"direct"}] }\n';
function edit(op, id, text) {
	return methods.profile.call({args: {op:op, id:id, data:text}});
}
fs.writefile(tmp + 'sub.demo', 'error\nnow\nlast\ninvalid\n' + sourceKey({url:'A'}) + '\n');
assert(subscriptionStatus('demo', {url:'B'}).update == null);
assert(subscriptionStatus('demo', {url:'A',user_agent:'different'}).update == null);
assert(sha256('abc\x00def') == '516a5e926ce20c5f4d80f00e1a01abdf14986def6588d6abeed9fce090bc660c');
fs.writefile(tmp + 'quota.demo', sourceKey({url:'B'}) + '\nnow\n{"upload":12,"total":55}\n');
assert(quotaStatus('demo', {url:'B',info_url:'ignored'}).total == 55);
assert(quotaStatus('demo', {url:'A',info_url:'B'}) == null);
assert(!methods.action.call({args:{op:'quota',id:'demo'}}).ok);
let state = subscriptionStatus('demo', {url:'A'});
assert(state.update == 'last' && state.message == 'invalid');
assert(!methods.result.call({args:{token:'pending'}}).done);
fs.writefile(tmp + 'job.demo', '1\nfailed\n');
let result = methods.result.call({args:{token:'demo'}});
assert(result.done && !result.ok && result.message == 'failed');
assert(edit('save', 'demo', data).ok);
assert(edit('read', 'demo').data === data);
assert(methods.files.call().names[0] == 'demo');
assert(edit('save', 'demo', 'bad').error);
assert(edit('save', '../demo', '{}').error);
assert(edit('read', 'demo').data === data);
assert(!methods.action.call({args:{op:'refresh',id:'x;true'}}).ok);
assert(!methods.action.call({args:{op:'unknown',id:''}}).ok);
fs.writefile(base + 'run/config.json', '{"experimental":{"clash_api":{"external_controller":"0.0.0.0:9695"}},"services":[{"type":"api","listen_port":9696,"secret":"hidden","dashboard":{"enabled":true}}]}');
assert(endpoints().controller == '0.0.0.0:9695');
assert(length(endpoints().ports) == 1 && endpoints().ports[0].port == 9696);
fs.writefile(tmp + 'active', 'file:demo\n');
assert(edit('delete', 'demo').error);
fs.unlink(tmp + 'active');
assert(edit('delete', 'demo').ok);
let token = methods.profile.call({args:{op:'begin',id:'demo'}}).token;
assert(valid(token));
let block = sprintf('%49152s', ' ');
let a = { op:'append', id:'demo', token:token, data:b64enc(block), offset:0 };
for (let i = 0; i < 24; i++) {
	assert(methods.profile.call({args:a}).ok);
	a.offset += chunk;
}
a.op = 'finish';
a.data = b64enc(data);
assert(methods.profile.call({args:a}).ok);
assert(edit('read','demo').error);
let piece = part(base + 'profiles/demo.json', 24 * chunk);
assert(b64dec(piece.bytes) == data);
assert(!upload(a).ok);
fs.writefile(tmp + 'core.log', block + data);
assert(b64dec(methods.log.call({args:{op:'part', name:'core',offset:chunk}}).bytes) == data);
print('PASS multi-block profile, rejected stale offset and complete log chunks\n');
assert(methods.log.call({args:{name:'app',op:'clear'}}).ok);
fs.writefile(tmp + 'core.log', join('\n', [
	'INFO [502 1ms] dns: exchanged example.com',
	'INFO [429 1ms] dns: exchanged example.com',
	'ERROR dns: unexpected status: 502 Bad Gateway HIDDEN-URL',
	'ERROR dns: unexpected status: 429 Too Many Requests HIDDEN-TOKEN',
	'WARN outbound/smart[auto]: context deadline exceeded',
	'ERROR outbound/smart[auto]: i/o timeout',
	'ERROR dns: request timed out',
	'ERROR smartdns: timeout',
	'ERROR unrelated: HTTP 502'
]));
let report = diagnosticFiles();
assert(report['events.json'].core.smart_timeouts == 2 && report['events.json'].core.timeouts == 4);
assert(report['events.json'].core.dns_502 == 1 && report['events.json'].core.dns_429 == 1);
assert(index(sprintf('%J', report), 'HIDDEN-') < 0);
let bundle = methods.diagnostics.call();
assert(length(bundle.bytes) > 0);
fs.writefile(tmp + 'report.tar.gz', b64dec(bundle.bytes));
print('PASS diagnostic event counts, sensitive data exclusion and compression\n');
print('PASS RPC profile operations, active file protection, path validation and dashboard discovery\n');
END
ucode "$root/test.uc"
tar -xzf "$root/report.tar.gz" -C "$root"
test -s "$root/system.json" && test -s "$root/service.json" && test -s "$root/events.json"
if grep -q 'HIDDEN-' "$root"/*.json; then exit 1; fi
