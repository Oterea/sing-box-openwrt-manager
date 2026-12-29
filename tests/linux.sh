#!/bin/sh
# Linux integration test. Real loopback listener, sing-box and procfs, stub
# procd adapter only. Never issue service commands to the host.
set -e
cd "$(dirname "$0")/.."
. ./sing-box-openwrt-manager/files/manager.sh
root=$(mktemp -d)
BASE=$root/etc
RUN=$BASE/run
TMP=$root/tmp
WORK=$TMP/work
LIB=$PWD/sing-box-openwrt-manager/files
CORE=$(command -v sing-box)
mkdir -p "$RUN" "$TMP" "$WORK" "$BASE/backups"
cleanup() {
	if [ -n "$instance" ]; then kill "$instance" 2>/dev/null || :; fi
	if [ -n "$blocker" ]; then kill "$blocker" 2>/dev/null || :; fi
	rm -rf "$root"
}
trap cleanup EXIT
config_get() {
	case "$3" in
		cpus) export "$1=$test_cpus";;
		fast_reload) export "$1=$fast_test";;
		rlimit_nofile_soft) export "$1=${test_soft:-1024}";;
		rlimit_nofile_hard) export "$1=4096";;
		*) export "$1=$4";;
	esac
}
pidof() { return 1; }
pid() { if [ -n "$instance" ] && kill -0 "$instance" 2>/dev/null; then echo "$instance"; fi; }
procd_open_service() { :; }
procd_open_instance() { name=$1; }
procd_set_param() {
	if [ "$name" = core ] && [ "$1" = command ]; then
		shift
		"$@" &
		instance=$!
	fi
}
procd_append_param() {
	[ "$name" = core ] || exit 1
	echo "$2" >>"$root/passed-limits"
}
procd_close_instance() { :; }
procd_close_service() { :; }
procd_kill() {
	if [ -n "$instance" ]; then
		kill "$instance" 2>/dev/null || :
		wait "$instance" || :
		instance=
	fi
}
fixture() {
	printf '{"inbounds":[{"type":"mixed","listen":"127.0.0.1","listen_port":%d}]}\n' "$1"
}
fixture 31897 >"$root/good.json"
fixture 31898 >"$root/busy.json"
profile=file:good
validate "$root/good.json"
deploy "$root/good.json" start || { cat "$TMP/app.log" "$TMP/core.log"; exit 1; }
[ -n "$(pid)" ]
grep -qx "nofile=1024 4096" "$root/passed-limits"
echo "PASS live core PID $instance and TCP ownership"
test_cpus=2
deploy "$root/good.json" reload
grep -q '请点击重启' "$WORK/detail"
test_cpus=
deploy "$root/good.json" reload
grep -q '跳过重启' "$WORK/detail"
echo "PASS resource change hint with unchanged JSON"
fast_test=1
old_instance=$instance
fixture 31899 >"$root/hot.json"
validate "$root/hot.json"
deploy "$root/hot.json" reload
[ "$instance" = "$old_instance" ]
probe "$instance"
# Same port with new config also has to create a fresh listener.
printf '{"log":{"level":"warn"},"inbounds":[{"type":"mixed","listen":"127.0.0.1","listen_port":31899}]}' >"$root/same.json"
deploy "$root/same.json" apply
[ "$instance" = "$old_instance" ]
deploy "$root/good.json" reload
[ "$instance" = "$old_instance" ]
echo "PASS SIGHUP changed port and unchanged port, PID $instance"
# Force cache commit failure after the candidate has passed ready().
test_cpus=2
test_soft=2048
cache_stage="$root/missing-stage"
cache="$root/cache"
if deploy "$root/hot.json" apply; then exit 1; fi
cache_stage=
cmp "$root/good.json" "$RUN/config.json"
grep -qx 'GOMAXPROCS=2' "$root/passed-limits"
grep -qx 'nofile=2048 4096' "$root/passed-limits"
[ "$(tail -1 "$root/passed-limits")" = 'nofile=1024 4096' ]
grep -qx 'nofile 1024 4096' "$TMP/live-limits"
grep -qx -- '- -' "$TMP/live-env"
test_cpus=
test_soft=
echo "PASS failed cache commit restores old config, Go environment and nofile"
python3 -m http.server 31898 --bind 127.0.0.1 >"$root/blocker.log" 2>&1 &
blocker=$!
sleep 1
kill -0 "$blocker"
profile=file:busy
validate "$root/busy.json"
if probe "$instance"; then echo "Foreign socket accepted"; exit 1; fi
if deploy "$root/busy.json" reload; then echo "Port collision ignored"; exit 1; fi
cmp "$root/good.json" "$RUN/config.json"
[ "$(cat "$TMP/active")" = file:good ]
[ -n "$(pid)" ]
probe "$instance"
echo "PASS foreign socket rejected, port collision rolled back to PID $instance"
halt core

# Real cold start with a conflicting candidate from the same local profile.
profile=file:good
mkdir -p "$BASE/profiles"
cp "$root/busy.json" "$BASE/profiles/good.json"
switch_service() { deploy "$@"; }
selected boot
[ -f "$WORK/recovered" ]
cmp "$root/good.json" "$RUN/config.json"
[ -n "$(pid)" ]
probe "$instance"
echo "PASS live cold rollback"
halt core
