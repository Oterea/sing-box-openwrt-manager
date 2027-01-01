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
let detail = methods.subscription.call({args:{op:'get',id:'demo'}});
assert(detail.ok && detail.section.url == sub.url);
assert(methods.subscription.call({args:{op:'get',id:'main'}}).error);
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
sub.label = '香港 - 主力 (01)';
assert(modify('edit','demo').ok);
assert(cursor(base, base + 'delta').get(conf,'main','profile') == 'subscription:demo');
assert(modify('add','').error);
sub.label = '台湾 B-2';
assert(modify('add','').ok);
let labels = methods.subscriptions.call({}).rows;
assert(labels.demo.label == '香港 - 主力 (01)');
let other = false;
for (let k, v in labels) if (v.label == sub.label) other = k;
assert(other && valid(other));
assert(modify('delete', other).ok);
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
assert(!methods.action.call({args:{op:'quota',id:'demo'}}).ok);
let state = subscriptionStatus('demo', {url:'A'});
assert(state.update == 'last' && state.message == 'invalid' && state.detail == '');
fs.writefile(tmp + 'sub.demo', 'error\nnow\nlast\ninvalid\n' + sourceKey({url:'A'}) + '\njob\n' + sprintf('%J', 'first\nsecond'));
assert(subscriptionStatus('demo', {url:'A'}).detail == 'first\nsecond');
assert(subscriptionStatus('demo', {url:'B'}).detail == null);
let running = 'running\nnow\nlast\n正在下载\n' + sourceKey({url:'A'}) + '\njob';
fs.writefile(tmp + 'sub.live', running);
fs.writefile(tmp + 'sub.stale', running);
fs.writefile(tmp + 'subscription.stale.lock', '');
assert(subscriptionStatus('live', {url:'A'}).state == 'running');
let interrupted = subscriptionStatus('stale', {url:'A'});
assert(interrupted.state == 'error' && interrupted.detail && interrupted.update == 'last');
assert(fs.readfile(tmp + 'sub.stale') == running);
assert(subscriptionStatus('stale', {url:'B'}).state == null);
function pollJob() { return methods.result.call({args:{token:'demo'}}); }
assert(pollJob().done && pollJob().uncertain);
fs.writefile(tmp + 'job.demo', 'running\nlegacy');
assert(!pollJob().done && pollJob().progress == 'legacy');
assert(methods.result.call({args:{token:'legacy'}}).uncertain);
fs.writefile(tmp + 'job.demo', 'pending');
assert(!pollJob().done);
let proc = split(fs.readfile('/proc/self/stat'), ' ');
let owner = 'running\nprogress\n' + proc[0] + '\n' + proc[21];
fs.writefile(tmp + 'job.demo', owner);
assert(!pollJob().done && pollJob().progress == 'progress');
fs.writefile(tmp + 'job.demo', owner + '0');
assert(pollJob().done && !pollJob().ok && pollJob().uncertain);
fs.writefile(tmp + 'job.demo', 'running\nprogress\n2147483647\n101');
assert(pollJob().done && pollJob().uncertain);
fs.writefile(tmp + 'job.demo', '0\nfinished\n');
assert(pollJob().done && pollJob().ok && pollJob().message == 'finished');
print('PASS live and interrupted tasks, expired subscriptions and missing results\n');
fs.writefile(tmp + 'job.demo', '1\nfailed\n');
let result = methods.result.call({args:{token:'demo'}});
assert(result.done && !result.ok && result.message == 'failed');
fs.writefile(base + 'profiles/demo.json',data);
assert(methods.files.call().names[0] == 'demo');
assert(edit('save', 'demo', 'bad').error);
assert(edit('save', '../demo', '{}').error);
let demoPath = base + 'profiles/demo.json';
let opened = part(demoPath, 0, '');
assert(fs.stat(demoPath).inode != null && valid(opened.revision));
assert(b64dec(opened.bytes) === data);
assert(part(demoPath, 1, opened.revision).revision == opened.revision);
fs.writefile(demoPath + '.replacement', data);
fs.rename(demoPath + '.replacement', demoPath);
assert(part(demoPath, 1, opened.revision).changed);
assert(!methods.action.call({args:{op:'refresh',id:'x;true'}}).ok);
assert(!methods.action.call({args:{op:'unknown',id:''}}).ok);
assert(length(endpoints().ports) == 0);
fs.writefile(tmp + 'endpoints.json', '{"controller":"0.0.0.0:9695","ports":[{"port":9696}]}');
assert(endpoints().controller == null);
fs.writefile(tmp + 'app.log', 'first\n{"message":"last"}\n');
assert(recentMessage() == 'last');
fs.writefile(tmp + 'app.log', sprintf('first\n{"message":"large","detail":"%4096s"}\n', 'x'));
assert(recentMessage() == 'large');
fs.writefile(tmp + 'app.log', '');
assert(recentMessage() == '');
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
assert(!upload({op:'append', id:'demo', data:'YQ==', token:token, offset:1}).ok);
fs.writefile(tmp + 'core.log', block + data);
assert(b64dec(methods.log.call({args:{op:'part', name:'core',offset:chunk}}).bytes) == data);
print('PASS multi-block profile, rejected stale offset and complete log chunks\n');
assert(methods.log.call({args:{name:'app',op:'clear'}}).ok);
assert(!methods.action.call({args:{op:'manager-upgrade',id:'1.2.3-r1;true'}}).ok);
assert(!methods.action.call({args:{op:'manager-check',id:'x'}}).ok);
fs.writefile(tmp + 'update.log', '第一行\n');
let first = methods.log.call({args:{name:'update',op:'tail',offset:0,cursor:''}});
assert(first.reset && b64dec(first.bytes) == '第一行\n');
fs.writefile(tmp + 'update.log', '第一行\n第二行\n');
let next = methods.log.call({args:{name:'update',op:'tail',offset:first.offset,cursor:first.cursor}});
assert(!next.reset && b64dec(next.bytes) == '第二行\n');
// A replacement starting with the exact same text must also reset the cursor.
fs.writefile(tmp + 'update.log.new', '第一行\n第二行\n');
fs.rename(tmp + 'update.log.new', tmp + 'update.log');
let same = methods.log.call({args:{name:'update',op:'tail',offset:next.offset,cursor:next.cursor}});
assert(same.reset && b64dec(same.bytes) == '第一行\n第二行\n');
fs.writefile(tmp + 'update.log', 'rotation and new content\n');
let rotated = methods.log.call({args:{name:'update',op:'tail',offset:same.offset,cursor:same.cursor}});
assert(rotated.reset && b64dec(rotated.bytes) == 'rotation and new content\n');
fs.writefile(tmp + 'update.log.1', 'prior');
assert(b64dec(methods.log.call({args:{name:'update',op:'previous',offset:0}}).bytes) == 'prior');
assert(methods.log.call({args:{name:'update',op:'clear'}}).ok && !fs.stat(tmp + 'update.log.1'));
print('PASS incremental log cursor, rotation and paired cleanup\n');
function download(op, offset, pin) {
	return methods.log.call({args:{name:'core',op:op,offset:offset,cursor:pin}});
}
let oldLog = tmp + 'core.log.1', liveLog = tmp + 'core.log';
fs.writefile(oldLog, 'previous');
fs.writefile(liveLog, block + data);
let prior = download('previous', 0, '');
assert(prior.cursor && b64dec(prior.bytes) == 'previous');
let initial = download('part', 0, prior.cursor);
assert(b64dec(initial.bytes) == block && initial.size == chunk + length(data));
let appendLog = fs.open(liveLog, 'a');
appendLog.write('appended after the download started');
appendLog.close();
let rest = download('part', chunk, initial.cursor);
assert(rest.size == initial.size && b64dec(rest.bytes) == data);
// Replace the previous log between the two reads, without touching core.log.
fs.writefile(oldLog, 'replaced');
assert(download('part', 0, prior.cursor).changed);
let inode = fs.stat(liveLog).inode;
assert(inode != null);
// A same-inode truncate and immediate refill to the same size. Only the
// overlap changes; both the start and the end of the file remain identical.
let suffix = sprintf('%256s', 'x');
fs.writefile(liveLog, block + suffix);
let fresh = download('part', 0, '');
fs.writefile(liveLog, substr(block, 0, chunk - 1) + 'x' + suffix);
assert(fs.stat(liveLog).inode == inode && download('part', chunk, fresh.cursor).changed);
fs.rename(liveLog, oldLog);
fs.writefile(liveLog, block + suffix);
assert(download('part', chunk, fresh.cursor).changed);
assert(methods.log.call({args:{name:'core',op:'clear'}}).ok);
let empty = download('previous', 0, '');
assert(empty.cursor && !empty.size && download('part', 0, empty.cursor).size == 0);
print('PASS complete downloads pin both generations, allow appends and reject copy-truncate\n');
print('PASS RPC file chunks, active file protection, path validation and dashboard discovery\n');
END
printf 'running\nlegacy' >"$root/job.legacy"
touch -t 200001010000 "$root/job.legacy"
(
	flock -n 9
	ucode "$root/test.uc"
) 9>"$root/subscription.live.lock"
