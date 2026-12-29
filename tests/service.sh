#!/bin/sh
# Run against real ucode, sing-box check and (on Linux) flock.
set -e
umask 077
cd "$(dirname "$0")/.."
. ./sing-box-openwrt-manager/files/manager.sh
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
BASE=$root/etc
TMP=$root/tmp
RUN=$BASE/run
WORK=$TMP/work
LIB=$PWD/sing-box-openwrt-manager/files
CORE=$(command -v sing-box)
command -v ucode >/dev/null
mkdir -p "$RUN" "$WORK" "$BASE/profiles" "$BASE/backups" "$BASE/subscriptions"
bad() { if "$@"; then echo "Unexpected success: $*" >&2; exit 1; fi; }
fixture() { printf ' { "inbounds":[{"type":"mixed","listen_port":17890}], "outbounds":[{"type":"direct","tag":"%s"}] }\n\n' "$1"; }

active=
foreign=1
pid() { echo "$active"; }
pidof() { return "$foreign"; }
halt() { [ "${stop_fail:-0}" != 1 ] || return 1; active=; }
launch() {
	echo start >>"$root/starts"
	if grep -q crash "$RUN/config.json"; then return 1; fi
	active=1234
}
switch_service() { deploy "$@"; }
config_load() { :; }
pref=cache
config_get() {
	local value
	case "$3" in
		TYPE) value=subscription;;
		url) value="${source_url:-https://example.invalid/token}";;
		prefer) value=$pref;;
		auto_apply) value=1;;
		*) value="$4";;
	esac
	export "$1=$value"
}
curl() {
	cat >/dev/null
	echo "$*" >"$TMP/args"
	echo download >>"$root/downloads"
	if [ -n "$slow" ]; then sleep 2; fi
	cp "$root/response" "$WORK/candidate.json"
}

(
	config_get() {
		case "$3" in
			rlimit_nofile_soft) export "$1=512";;
			rlimit_nofile_hard) export "$1=${test_hard:-4096}";;
			rlimit_nproc_soft) export "$1=128";;
			rlimit_as_soft) export "$1=unlimited";;
			rlimit_data_soft) export "$1=32768";;
			rlimit_stack_soft) export "$1=8192";;
			*) export "$1=";;
		esac
	}
	prepare_limits
	grep -qx 'nofile 512 4096' "$WORK/limits"
	grep -qx 'nproc 128' "$WORK/limits"
	grep -qx 'as unlimited' "$WORK/limits"
	grep -qx 'data 33554432' "$WORK/limits"
	grep -qx 'stack 8388608' "$WORK/limits"
	test_hard=128
	bad prepare_limits
)
ucode "$LIB/cron.uc" '*/15 8-18/2 * 1,6 1-5' '30 08 22 06 1'
bad ucode "$LIB/cron.uc" '*/15 8-18/2 * 1,6 1-5' '30 09 22 06 1'
ucode "$LIB/cron.uc" '0 3 1 * 7' '00 03 22 06 0'
bad ucode "$LIB/cron.uc" '0 24 * * *' '00 03 01 01 1'
bad ucode "$LIB/cron.uc" '*/0 * * * *' '00 03 01 01 1'
echo 'PASS five resource limits, invalid pairs and numeric Cron'
profile=file:demo
localfile=$BASE/profiles/demo.json
fixture demo >"$localfile"
selected check
[ ! -e "$RUN/config.json" ]
foreign=0
bad selected start
foreign=1
selected start
cmp "$localfile" "$RUN/config.json"
selected reload
[ "$(grep -c start "$root/starts")" = 1 ]
selected restart
[ "$(grep -c start "$root/starts")" = 2 ]
for data in '' '<html>' '{}' '[]' '{"error":429}' '{"inbounds":[{"type":"invalid"}]}' '{"outbounds":[{"type":"direct"}]}'; do
	printf '%s' "$data" >"$root/response"
	bad validate "$root/response"
done
( policy=basic; validate "$root/response" )
( policy=transparent; bad validate "$localfile" )
stop_fail=1
fixture next >"$root/next"
bad deploy "$root/next" restart
cmp "$localfile" "$RUN/config.json"
[ "$active" = 1234 ]
stop_fail=0
deploy "$root/next" reload
cmp "$root/next" "$RUN/config.json"
selected reload
bad safe_id '../test'
bad safe_id 'test;date'
echo 'PASS validation modes, foreign process, exact copy, failed stop, retry and reload'

PROC=$root/proc
SYSNET=$root/net
mkdir -p "$PROC/42/fdinfo" "$SYSNET/tun0" "$SYSNET/br-lan"
printf 'tun *\nebpf program\nlink br-lan\n' >"$WORK/targets"
echo 'iff: tun0' >"$PROC/42/fdinfo/1"
echo 0x01 >"$SYSNET/tun0/flags"
echo 0x01 >"$SYSNET/br-lan/flags"
bad probe 42
echo 'prog_id: 42' >"$PROC/42/fdinfo/2"
probe 42
echo 0x00 >"$SYSNET/br-lan/flags"
bad probe 42
echo 'PASS TUN/eBPF readiness fixtures'
if ! command -v flock >/dev/null; then echo 'SKIP subscriptions (requires flock)'; exit 0; fi

profile=subscription:test
cache=$BASE/subscriptions/test.$(cache_key test).json
cp "$localfile" "$cache"
pref=remote
selected start
[ -s "$TMP/failure.log" ]
grep -q -- '--max-time 10 --retry 0' "$TMP/args"
bad subscription test refresh
cmp "$localfile" "$cache"
cmp "$localfile" "$RUN/config.json"
fixture crash >"$root/response"
bad subscription test refresh
cmp "$localfile" "$cache"
cmp "$localfile" "$RUN/config.json"
grep -q '已恢复原服务' "$TMP/sub.test"
fixture ok >"$root/response"
subscription test refresh
cmp "$root/response" "$cache"
cmp "$root/response" "$RUN/config.json"
cmp "$localfile" "$BASE/backups/previous.json"
before=$(wc -l <"$root/starts")
subscription test refresh
[ "$before" = "$(wc -l <"$root/starts")" ]
grep -q '^ok$' "$TMP/sub.test"
pref=cache
source_url=https://example.invalid/changed
echo '{}' >"$root/response"
bad selected start
grep -q '^error$' "$TMP/sub.test"
cmp "$cache" "$RUN/config.json"
[ ! -e "$BASE/subscriptions/test.$(cache_key test).json" ]
echo 'PASS cache isolation, failed updates, rollback, auto apply, status and no-op'

fixture concurrent >"$root/response"
: >"$root/downloads"
slow=yes
mkdir -p "$TMP/a" "$TMP/b" "$TMP/c"
WORK=$TMP/a subscription test refresh &
first=$!
for i in 1 2 3 4 5; do [ ! -s "$root/downloads" ] || break; sleep 0.1; done
WORK=$TMP/b subscription test start &
second=$!
WORK=$TMP/c subscription other refresh
wait "$first"
wait "$second"
[ "$(grep -c download "$root/downloads")" = 2 ]
cmp "$root/response" "$RUN/config.json"
grep -q '复用' "$TMP/app.log"
echo 'PASS simultaneous refresh and start shared a download, independent subscriptions'

# Start from a cached copy while a refresh waits. A previous success must
# not be mistaken for a new transfer by the waiting caller.
slow=
fixture newer >"$root/response"
: >"$root/downloads"
(
	switch_service() { touch "$root/cache-hit"; sleep 2; }
	WORK=$TMP/a
	subscription test start
) &
reader=$!
for i in 1 2 3 4 5 6 7 8 9 10; do [ ! -f "$root/cache-hit" ] || break; sleep 0.1; done
[ -f "$root/cache-hit" ]
( WORK=$TMP/b; subscription test refresh )
wait "$reader"
[ "$(grep -c download "$root/downloads")" = 1 ]
cache=$BASE/subscriptions/test.$(cache_key test).json
cmp "$cache" "$root/response"
echo 'PASS cache-only request cannot satisfy a waiting refresh'

cp "$cache" "$root/known"
fixture blocked >"$root/response"
(
	commit_cache() { return 1; }
	bad subscription test refresh
	cmp "$root/known" "$RUN/config.json"
	cmp "$root/known" "$cache"
)
(
	stage_cache() { return 1; }
	before=$(wc -l <"$root/starts")
	bad subscription test refresh
	[ "$before" = "$(wc -l <"$root/starts")" ]
)
echo 'PASS cache stage and commit failures keep prior config and cache'

pref=remote
active=
fixture crash >"$root/response"
selected boot
cmp "$root/known" "$RUN/config.json"
grep -q 'subscription:test' "$TMP/active"
grep -q '冷启动' "$TMP/app.log"
cp "$RUN/config.json" "$root/intact"
fixture tampered >"$RUN/config.json"
bad selected boot
cp "$root/intact" "$RUN/config.json"
source_url=https://example.invalid/unrelated
bad selected boot
source_url=https://example.invalid/changed
echo 'PASS cold recovery and cross-source refusal'
active=1234
fixture scheduled >"$root/response"
config_foreach() { "$1" test; }
op=tick
: >"$root/downloads"
(
	config_get() {
		case "$3" in
			update_cron|restart_cron) export "$1=* * * * *";;
			url) export "$1=$source_url";;
			TYPE) export "$1=subscription";;
			prefer) export "$1=remote";;
			auto_apply) export "$1=1";;
			*) export "$1=$4";;
		esac
	}
	tasks
)
[ "$(grep -c download "$root/downloads")" = 1 ]
cmp "$root/response" "$cache"
echo 'PASS same-minute scheduled restart and refresh use one download'
(
	config_get() {
		case "$3" in
			clear_cron) export "$1=* * * * *";;
			restart_cron|update_cron) export "$1=0 0 31 2 *";;
			restart_at|update_at) export "$1=$(date +%H:%M)";;
			*) export "$1=$4";;
		esac
	}
	echo keep >"$TMP/failure.log"
	echo clear >"$TMP/core.log"
	tasks
	[ ! -s "$TMP/core.log" ]
	grep -q keep "$TMP/failure.log"
	[ "$(grep -c download "$root/downloads")" = 1 ]
)
echo 'PASS Cron precedence and log cleanup'
