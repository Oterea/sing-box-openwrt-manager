#!/bin/sh
# Exercise the actual job dispatcher, HTTP fetch, result files and cache binding
# in a private directory. No real procd service is started.
set -e
cd "$(dirname "$0")/.."
root=$(mktemp -d)
trap 'kill "$server" 2>/dev/null || :; rm -rf "$root"' EXIT
mkdir -p "$root/lib"
cp sing-box-openwrt-manager/files/*.uc "$root/lib/"
sed -e "s|^BASE=.*|BASE=$root/etc|" -e "s|^TMP=.*|TMP=$root/tmp|" \
	-e "s|^CORE=.*|CORE=$(command -v sing-box)|" -e "s|^LIB=.*|LIB=$root/lib|" \
	sing-box-openwrt-manager/files/manager.sh >"$root/lib/manager.sh"
sed "s|/usr/share/sing-box-openwrt-manager|$root/lib|g" sing-box-openwrt-manager/files/sing-box-openwrt-manager.init >"$root/init"
extra_command() { :; }
config_load() { :; }
config_get() {
	local value
	case "$3" in
		TYPE) value=subscription;;
		profile) value=subscription:demo;;
		url) value="http://127.0.0.1:$port/$path";;
		info_url) value="http://127.0.0.1:$port/legacy";;
		retries) value=0;;
		*) value="$4";;
	esac
	export "$1=$value"
}
config_foreach() { "$1" demo; }
. "$root/init"
printf '{"inbounds":[{"type":"mixed","listen_port":17890}]}' >"$root/a"
python3 -u - "$root" >"$root/http.log" 2>&1 <<'HTTP' &
from http.server import SimpleHTTPRequestHandler, HTTPServer
import os, sys
os.chdir(sys.argv[1])
class Handler(SimpleHTTPRequestHandler):
    def end_headers(self):
        if self.path == '/a' and not os.path.exists('noheader'):
            self.send_header('Subscription-Userinfo', 'upload=10; download=20; total=300; expire=1900000000')
        super().end_headers()
server = HTTPServer(('127.0.0.1', 0), Handler)
print("Serving HTTP on 127.0.0.1 port", server.server_port)
server.serve_forever()
HTTP
server=$!
sleep 1
port=$(awk 'NR==1 {print $6}' "$root/http.log")
[ -n "$port" ]
path=a
job test1 refresh demo
grep -q '^0$' "$root/tmp/job.test1"
grep -q '^ok$' "$root/tmp/sub.demo"
job test2 check
grep -q '^0$' "$root/tmp/job.test2"
[ "$(grep -c 'GET /a ' "$root/http.log")" = 1 ]
grep -Eq '"total": *300' "$root/tmp/quota.demo"
grep -Eq '"expire": *1900000000' "$root/tmp/quota.demo"
cmp "$root/a" "$root/etc/subscriptions/"*.json
if job removed quota demo; then exit 1; fi
[ "$(grep -c 'GET ' "$root/http.log")" = 1 ]
echo 'PASS passive subscription metadata, legacy address ignored and no extra HTTP request'
cp "$root/tmp/quota.demo" "$root/last"
touch "$root/noheader"
job noheader refresh demo
cmp "$root/last" "$root/tmp/quota.demo"
echo 'PASS missing header preserves previous metadata on successful update'
path=missing
if job test3 check; then exit 1; fi
grep -q '^1$' "$root/tmp/job.test3"
grep -q '404' "$root/tmp/job.test3"
grep -q '404' "$root/tmp/sub.demo"
[ -z "$(find "$root/tmp" -name 'work.*')" ]
echo 'PASS HTTP download, cache hit, changed source HTTP 404 and individual job results'

(
	mktemp() { return 1; }
	if job early check; then exit 1; fi
	grep -q '任务初始化失败' "$root/tmp/job.early"
)
(
	export PKG_UPGRADE=1
	running() { return 1; }
	dispatch() { echo "$1" >>"$root/upgrades"; }
	start
	[ ! -e "$root/upgrades" ]
	running() { return 0; }
	start
	grep -qx restart "$root/upgrades"
)
echo 'PASS early job failure and APK upgrade state'
