#!/bin/sh
# Only used by scripts/test-apks.sh in the disposable OpenWrt namespace.
set -eu
[ -f /opt/manager-tests/tests/integration.sh ] || exit 2
pkg=sing-box-openwrt-manager
svc=/etc/init.d/$pkg
dir=/etc/$pkg
tmp=/tmp/$pkg
trap '"$svc" stop || :; [ -z "${server:-}" ] || kill "$server" 2>/dev/null || :' EXIT
"$svc" start
pid=$(cat "$tmp/core.pid")
"$svc" reload
test "$(cat "$tmp/core.pid")" = "$pid"
cp "$dir/profiles/ci.json" /tmp/original.json
echo '{"inbounds":[]}' > "$dir/profiles/ci.json"
if "$svc" reload; then exit 1; fi
grep -q '缺少入站' "$tmp/failure.log"
cmp /tmp/original.json "$dir/run/config.json"
test "$(cat "$tmp/core.pid")" = "$pid"
uci set "$pkg.main.fast_reload=1"
uci commit "$pkg"
sed s/31789/31790/ /tmp/original.json > "$dir/profiles/ci.json"
"$svc" reload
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
sed s/31789/31897/ /tmp/original.json > /tmp/sub/good.json
if "$svc" refresh demo; then exit 1; fi
cmp /tmp/original.json "$dir/run/config.json"
cmp /tmp/original.json "$dir"/subscriptions/demo.*.json
"$svc" running
"$svc" stop
"$svc" check
sing-box -c /tmp/original.json run >/tmp/foreign.log 2>&1 &
foreign=$!
sleep 1
if "$svc" start; then exit 1; fi
"$svc" stop
kill -0 "$foreign"
kill "$foreign"
wait "$foreign" || :
echo 'PASS external core left running'
echo 'PASS real procd lifecycle, no-op, subscription job, occupied port rollback, cached validation'
cd /tmp
rpc() { ubus call "luci.$pkg" "$@"; }
test -s "$tmp/endpoints.json"
rpc info '{}' | grep -q '"ports"'
token=$(rpc profile '{"id":"test","op":"begin"}' | jsonfilter -e '@.token')
rpc profile "{\"id\":\"test\",\"op\":\"finish\",\"token\":\"$token\",\"offset\":0,\"data\":\"e30=\"}" | grep -q true
test "$(cat "$dir/profiles/test.json")" = '{}'
rpc diagnostics '{}' | jsonfilter -e '@.bytes' | python3 -c 'import base64,sys;sys.stdout.buffer.write(base64.b64decode(sys.stdin.read()))' >report.tar.gz
tar -xzf report.tar.gz
test -s system.json && test -s service.json && test -s events.json
echo 'PASS Go file upload and diagnostic export via rpcd'
