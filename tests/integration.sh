#!/bin/sh
# Only used by scripts/test-apks.sh in the disposable OpenWrt namespace.
set -eu
[ -f /opt/manager-tests/tests/integration.sh ] || exit 2
pkg=sing-box-openwrt-manager
svc=/etc/init.d/$pkg
dir=/etc/$pkg
tmp=/tmp/$pkg
trap '"$svc" stop || :; [ -z "${server:-}" ] || kill "$server" 2>/dev/null || :' EXIT
timed() {
    python3 - "$svc" "$1" <<'PYTIME'
import subprocess, sys, time
start = time.monotonic()
subprocess.run(sys.argv[1:], check=True)
elapsed = time.monotonic() - start
print("TIMING %s %.3fs" % (sys.argv[2], elapsed))
assert 0.29 < elapsed < 4, "unexpected readiness delay"
PYTIME
}
timed start
state() { ubus call "luci.$pkg" status | jsonfilter -e '@.state'; }
test "$(state)" = running
first=$(cat "$tmp/core.pid")
echo 1 > "$tmp/uncertain"
test "$(state)" = unhealthy
timed restart
test "$(state)" = running
test "$(cat "$tmp/core.pid")" != "$first"
echo 'PASS verified restart and unconfirmed runtime state'
pid=$(cat "$tmp/core.pid")
"$svc" reload
test "$(cat "$tmp/core.pid")" = "$pid"
cp "$dir/profiles/ci.json" /tmp/original.json
echo '{"inbounds":[]}' > "$dir/profiles/ci.json"
if "$svc" reload; then exit 1; fi
grep -q '缺少入站' "$tmp/failure.log"
cmp "$tmp/check.log" "$tmp/failure.log"
cmp /tmp/original.json "$dir/run/config.json"
test "$(cat "$tmp/core.pid")" = "$pid"
uci set "$pkg.main.fast_reload=1"
uci commit "$pkg"
sed s/31789/31790/ /tmp/original.json > "$dir/profiles/ci.json"
timed reload
test "$(cat "$tmp/core.pid")" = "$pid"
# Changing the JSON on the same port must replace the old listener too.
echo ' ' >> "$dir/profiles/ci.json"
timed reload
test "$(cat "$tmp/core.pid")" = "$pid"
cp /tmp/original.json "$dir/profiles/ci.json"
"$svc" reload
test "$(cat "$tmp/core.pid")" = "$pid"
uci set "$pkg.main.fast_reload=0"
uci commit "$pkg"
echo 'PASS SIGHUP rebinds the new port without replacing the core PID'
mkdir /tmp/sub
cp /tmp/original.json /tmp/sub/good.json
uhttpd -f -p 127.0.0.1:31897 -h /tmp/sub &
server=$!
sleep 1
uci set "$pkg.demo=subscription"
uci set "$pkg.demo.url=http://127.0.0.1:31897/good.json"
uci set "$pkg.main.profile=subscription:demo"
uci commit "$pkg"
"$svc" job test refresh demo
test "$(head -n 1 "$tmp/job.test")" = 0
"$svc" reload
test "$(cat "$tmp/active")" = subscription:demo
test "$(cat "$tmp/core.pid")" = "$pid"
uci set "$pkg.demo.auto_apply=1"
uci commit "$pkg"
uci set "$pkg.main.cpus=2"
uci commit "$pkg"
"$svc" job hint refresh demo
grep -q '重启生效' "$tmp/job.hint"
# Fail the cache rename after the new core has opened its port.
sed s/31789/31791/ /tmp/original.json > /tmp/sub/good.json
"$svc" refresh demo &
refresh=$!
python3 - <<'PYFAIL'
import glob, os, socket, time
end = time.monotonic() + 5
while time.monotonic() < end:
    try:
        socket.create_connection(("127.0.0.1",31791), timeout=.1).close()
    except OSError:
        time.sleep(.02)
        continue
    files = glob.glob("/etc/sing-box-openwrt-manager/subscriptions/.stage-*")
    assert len(files) == 1
    os.unlink(files[0])
    break
else:
    raise RuntimeError("new listener missing")
PYFAIL
if wait "$refresh"; then exit 1; fi
"$svc" running
cmp /tmp/original.json "$dir/run/config.json"
cmp /tmp/original.json "$dir"/subscriptions/demo.*.json
if grep -q GOMAXPROCS "$tmp/resources"; then exit 1; fi
test "$(jsonfilter -i "$tmp/last-rollback.json" -e '@.level')" = INFO
echo 'PASS cache commit failure restores prior config, cache and resource settings'
uci delete "$pkg.main.cpus"
uci commit "$pkg"
sed s/31789/31897/ /tmp/original.json > /tmp/sub/good.json
if "$svc" refresh demo; then exit 1; fi
cmp /tmp/original.json "$dir/run/config.json"
cmp /tmp/original.json "$dir"/subscriptions/demo.*.json
"$svc" running
"$svc" stop
"$svc" check
# Cold start with a conflicting local file can only recover the same identity.
uci set "$pkg.main.profile=file:ci"
uci commit "$pkg"
"$svc" start
"$svc" stop
cp /tmp/sub/good.json "$dir/profiles/ci.json"
"$svc" start
"$svc" running
cmp /tmp/original.json "$dir/run/config.json"
"$svc" stop
uci set "$pkg.main.profile=file:absent"
uci commit "$pkg"
if "$svc" start; then exit 1; fi
echo 'PASS cold recovery and cross-profile refusal'
cp /tmp/original.json "$dir/profiles/ci.json"
uci set "$pkg.main.profile=file:ci"
uci commit "$pkg"
sing-box -c /tmp/original.json run >/tmp/foreign.log 2>&1 &
foreign=$!
sleep 1
if "$svc" start; then exit 1; fi
"$svc" stop
test "$(state)" = stopped
kill -0 "$foreign"
kill "$foreign"
wait "$foreign" || :
echo 'PASS external core left running'
echo 'PASS real procd lifecycle, no-op, subscription job, occupied port rollback, cached validation'
cd /tmp
rpc() { ubus call "luci.$pkg" "$@"; }
test -s "$tmp/endpoints.json"
rpc info '{}' | grep -q '"ports"'
save_test_profile() {
	local token
	token=$(rpc profile '{"id":"test","op":"begin"}' | jsonfilter -e '@.token')
	rpc profile "{\"id\":\"test\",\"op\":\"finish\",\"token\":\"$token\",\"revision\":\"$1\",\"offset\":0,\"data\":\"$2\"}"
}
save_test_profile new e30= | grep -q true
test "$(cat "$dir/profiles/test.json")" = '{}'
revision=$(rpc profile '{"id":"test","op":"part","offset":0}' | jsonfilter -e '@.revision')
test -n "$revision"
save_test_profile "$revision" eyJhIjoxfQ== | grep -q true
save_test_profile "$revision" e30= | grep -q '"error"'
save_test_profile new e30= | grep -q '"error"'
test "$(cat "$dir/profiles/test.json")" = '{"a":1}'
rpc diagnostics '{}' | jsonfilter -e '@.bytes' | python3 -c 'import base64,sys;sys.stdout.buffer.write(base64.b64decode(sys.stdin.read()))' >report.tar.gz
tar -xzf report.tar.gz
test -s system.json && test -s service.json && test -s events.json && test -s operations.json
echo 'PASS Go file upload and diagnostic export via rpcd'
python3 /opt/manager-tests/tests/subscriptions.py
