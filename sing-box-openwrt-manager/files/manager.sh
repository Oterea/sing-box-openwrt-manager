# SPDX-License-Identifier: GPL-3.0-or-later
# Sourced from rc.common. Only procd owns the processes we stop.
BASE=/etc/sing-box-openwrt-manager
RUN=$BASE/run
TMP=/tmp/sing-box-openwrt-manager
CORE=/usr/bin/sing-box
LIB=/usr/share/sing-box-openwrt-manager

PROC=/proc
SYSNET=/sys/class/net

note() {
	printf '%s\n' "$*" >"$WORK/detail"
	printf '%s %s\n' "$(date '+%F %T')" "$*" >>"$TMP/app.log"
}

safe_id() {
	case "$1" in ''|*[!a-zA-Z0-9_-]*) return 1;; esac
	[ "${#1}" -le 64 ]
}

number() {
	case "$1" in ''|*[!0-9]*|0?*) return 1;; esac
	[ "$1" -ge "$2" ] && [ "$1" -le "$3" ]
}

publish() {
	local dst="$2" tmp="$2.new"
	cmp -s "$1" "$dst" && return 0
	rm -f "$tmp"
	cp "$1" "$tmp" && chmod 600 "$tmp" && mv -f "$tmp" "$dst"
}

validate() {
	if ! ucode "$LIB/check.uc" "$1" "${policy:-inbound}" >"$WORK/targets" 2>"$WORK/check.log"; then
		note "配置检查失败，$(head -n 1 "$WORK/check.log")"
	elif "$CORE" -D "$RUN" -c "$1" check --disable-color >"$WORK/check.log" 2>&1; then
		mv -f "$WORK/check.log" "$TMP/check.log"
		return 0
	else
		note "sing-box check 失败，请查看检查日志"
	fi
	# A successful cache check must not erase the last error.
	{ date '+%F %T'; head -c 65536 "$WORK/check.log"; } >"$WORK/failure.log"
	mv -f "$WORK/failure.log" "$TMP/failure.log"
	mv -f "$WORK/check.log" "$TMP/check.log"
	return 1
}

# Use the headers of the accepted subscription only. Missing metadata
# leaves the previous timestamped result for the same URL and UA intact.
quota_save() {
	[ -s "$WORK/headers" ] || return 0
	printf '%s\n' "$key" >"$WORK/quota"
	date '+%F %T' >>"$WORK/quota"
	ucode "$LIB/quota.uc" "$WORK/headers" >>"$WORK/quota" || return 1
	mv -f "$WORK/quota" "$TMP/quota.$id"
}

download() {
	local url agent timeout retries code
	config_get url "$1" url
	config_get agent "$1" user_agent 'sing-box'
	config_get timeout "$1" timeout 30
	config_get retries "$1" retries 1
	number "$timeout" 1 120 && number "$retries" 0 3 || return 1
	case "$url" in http://*|https://*) ;; *) return 1;; esac
	case "$url$agent" in *[[:cntrl:]]*) return 1;; esac
	if [ "$2" = quick ]; then
		[ "$timeout" -le 10 ] || timeout=10
		retries=0
	fi
	# Keep the token out of ps and diagnostic output.
	case "$url" in *\"*|*\\*) return 1;; esac
	printf 'url = "%s"\n' "$url" |
		curl -q -gfsL --proto '=http,https' -A "$agent" --max-filesize 8388608 \
			--max-time "$timeout" --retry "$retries" -D "$WORK/headers" -o "$WORK/candidate.json" -K - -w '%{http_code}' >"$WORK/http" || {
			code=$?
			note "下载失败，HTTP $(cat "$WORK/http")，curl 退出码 $code"
			return 1
		}
	validate "$WORK/candidate.json"
}

pid() {
	ubus call service list '{"name":"sing-box-openwrt-manager"}' | jsonfilter -e "@['sing-box-openwrt-manager'].instances.core.pid"
}

# Reused from joeyijun/OpenWrt-momo (GPL-3.0+), injectable sysfs root.
tun_link_is_up() {
	local flags
	read -r flags 2>/dev/null < "$SYSNET/$1/flags" || return 1
	# Same IFF_UP flag used by ip link. Avoid two subprocesses per poll.
	[ "$((flags & 1))" -ne 0 ]
}

wait_for_tun() {
	local device="$1" remaining="$2" interval="$3" step
	# Keep leading zeroes in a UCI value from being interpreted as octal.
	remaining="${remaining#"${remaining%%[!0]*}"}"
	interval="${interval#"${interval%%[!0]*}"}"
	remaining="${remaining:-0}"
	[ "$interval" -gt 0 ] 2>/dev/null || interval=1
	while ! tun_link_is_up "$device"; do
		[ "$remaining" -gt 0 ] 2>/dev/null || return 1
		step="$interval"
		[ "$step" -le "$remaining" ] || step="$remaining"
		sleep "$step"
		remaining=$((remaining - step))
	done
}


# Device names come from check.uc. Require the tun fd to belong to this PID.
probe() {
	local proc="$PROC/$1" kind target dev tcp=0
	while read -r kind target; do
		case "$kind" in
			tun)
				dev=$(awk -v name="$target" '$1=="iff:" && (name=="*" || name==$2) {print $2; exit}' "$proc"/fdinfo/* 2>/dev/null)
				[ -n "$dev" ] && wait_for_tun "$dev" 1 1 || return 1;;
			link) tun_link_is_up "$target" || return 1;;
			ebpf) grep -qs '^prog_id:[[:space:]]*[1-9]' "$proc"/fdinfo/* || return 1;;
			tcp) tcp=1;;
		esac
	done <"$WORK/targets"
	[ "$tcp" = 0 ] || ucode "$LIB/sockets.uc" "$proc" "$WORK/targets" "$2"
}

ready() {
	local first n=0
	sleep 1
	first=$(pid)
	[ -n "$first" ] || return 1
	[ -z "$1" ] || [ "$first" = "$1" ] || return 1
	while [ "$n" -lt 12 ]; do
		sleep 1
		n=$((n + 1))
		[ "$first" = "$(pid)" ] || return 1
		if [ "$n" -ge 3 ] && probe "$first" "$2" && [ "$first" = "$(pid)" ]; then return 0; fi
	done
	return 1
}

# procd accepts raw byte counts, not the KiB units used by shell ulimit.
prepare_limits() {
	local kind soft hard label max
	: >"$WORK/limits"
	for kind in nofile nproc as data stack; do
		config_get soft main "rlimit_${kind}_soft"
		config_get hard main "rlimit_${kind}_hard"
		[ -n "$soft$hard" ] || continue
		if [ "$soft" = unlimited ] && [ "$kind" != nofile ] && [ "${hard:-unlimited}" = unlimited ]; then
			echo "$kind unlimited" >>"$WORK/limits"
			continue
		fi
		max=2147483647
		if [ "$kind" = nofile ]; then
			max=$(cat /proc/sys/fs/nr_open 2>/dev/null) || max=1048576
		fi
		number "$soft" 1 "$max" || return 1
		if [ "$hard" = unlimited ] && [ "$kind" != nofile ]; then
			hard=-1
		elif [ -n "$hard" ]; then
			number "$hard" "$soft" "$max" || return 1
		fi
		case "$kind" in
			as|data|stack)
				soft=$((soft * 1024))
				if [ -n "$hard" ] && [ "$hard" != -1 ]; then hard=$((hard * 1024)); fi;;
		esac
		printf '%s %s%s\n' "$kind" "$soft" "${hard:+ $hard}" >>"$WORK/limits"
	done
}

prepare_resources() {
	local mem cpus
	prepare_limits || { note "进程限制无效，请检查软硬限制"; return 1; }
	config_get mem main memory_mib
	config_get cpus main cpus
	printf '%s %s\n' "${mem:--}" "${cpus:--}" >"$WORK/go-env"
}

resources_current() {
	cmp -s "$TMP/live-limits" "$WORK/limits" && cmp -s "$TMP/live-env" "$WORK/go-env"
}

launch() {
	ucode "$LIB/check.uc" "$RUN/config.json" basic >"$WORK/targets" || return 1
	local mem cpus kind pair
	read -r mem cpus <"$WORK/go-env"
	procd_open_service sing-box-openwrt-manager /etc/init.d/sing-box-openwrt-manager
	procd_open_instance core
	procd_set_param command /bin/sh -c \
		'umask 077; exec "$1" -D "$2" -c "$2/config.json" run --disable-color >>"$3" 2>&1' \
		sh "$CORE" "$RUN" "$TMP/core.log"
	procd_set_param pidfile "$TMP/core.pid"
	procd_set_param env "SING_BOX_OPENWRT_MANAGER=1"
	number "$mem" 16 4096 && procd_append_param env "GOMEMLIMIT=${mem}MiB"
	number "$cpus" 1 256 && procd_append_param env "GOMAXPROCS=$cpus"
	while read -r kind pair; do
		[ -z "$kind" ] || procd_append_param limits "$kind=$pair"
	done <"$WORK/limits"
	procd_set_param respawn 3600 5 5
	procd_close_instance
	procd_open_instance clock
	procd_set_param command "$LIB/clock.sh"
	procd_set_param respawn
	procd_close_instance
	procd_close_service
	ready
}

# Keep the previous resource settings until the cache transaction succeeds.
remember_resources() {
	cp "$WORK/go-env" "$TMP/live-env" && cp "$WORK/limits" "$TMP/live-limits" ||
		note "未能记录进程资源参数"
}

halt() {
	local old n=0
	old=$(pid)
	procd_kill sing-box-openwrt-manager "$1" >/dev/null 2>&1
	while [ -n "$old" ] && kill -0 "$old" 2>/dev/null; do
		[ "$n" -lt 10 ] || return 1
		sleep 1
		n=$((n + 1))
	done
}

# Only the per-subscription lock holder may prepare or commit this file.
# Stage on the same filesystem and before stopping the working instance.
stage_cache() {
	cmp -s "$1" "$cache" && return 0
	cache_stage="$cache.pending"
	rm -f "$cache_stage" && cp "$1" "$cache_stage" &&
		chmod 600 "$cache_stage" && cmp -s "$1" "$cache_stage"
}

commit_cache() {
	[ -n "$cache_stage" ] || return 0
	[ ! -d "$cache" ] && mv -f "$cache_stage" "$cache"
}

# The manifest binds a previously healthy runtime to both its source and
# its exact bytes. Never trust an unmarked r2 file after a cold boot.
identity() {
	local sum
	sum=$(sha256sum <"$1") || return 1
	printf '%s %s %s\n' "$profile" "${key:--}" "${sum%% *}"
}

verified() {
	local expected
	[ -s "$RUN/verified" ] && [ -s "$RUN/config.json" ] || return 1
	expected=$(identity "$RUN/config.json") || return 1
	[ "$expected" = "$(cat "$RUN/verified")" ]
}

remember() {
	identity "$RUN/config.json" >"$WORK/verified" && publish "$WORK/verified" "$RUN/verified" ||
		note "未能记录健康配置，冷启动时将拒绝未验证的副本"
}

activate() {
	if [ "$hot" != 1 ]; then launch; return $?; fi
	[ "$old" = "$(pid)" ] && kill -HUP "$old" || return 1
	ready "$old" "$WORK/old-sockets"
}

deploy() {
	local file="$RUN/config.json" old changed=1 had_file=0 previous reason cold=0 hot=0 fast
	old=$(pid)
	previous=$(cat "$TMP/active" 2>/dev/null || :)
	if [ -z "$old" ] && pidof sing-box >/dev/null; then
		note "已有其他 sing-box 进程，取消启动"
		return 1
	fi
	if [ "$2" = recover ]; then
		[ -z "$old" ] && verified && validate "$file" || return 1
		previous=$profile
	elif [ -z "$old" ] && { [ "$2" = boot ] || [ "$2" = start ]; } && verified; then
		cold=1
	fi
	prepare_resources || return 1
	if cmp -s "$1" "$file"; then
		changed=0
		if [ -n "$old" ] && [ "$2" != restart ] && [ ! -f "$TMP/uncertain" ]; then
			commit_cache || { note "缓存提交失败，运行内容未变化"; return 1; }
			printf '%s\n' "$profile" >"$TMP/active"
			remember
			if resources_current; then
				note "配置未变化，跳过重启"
			else
				note "资源参数有变化，请点击重启使其生效"
				cp "$WORK/detail" "$WORK/restart-hint"
			fi
			return 0
		fi
	elif [ -s "$file" ]; then
		had_file=1
		publish "$file" "$BASE/backups/previous.json" || { note "备份失败，未切换"; return 1; }
	fi
	config_get fast main fast_reload 0
	case "$2" in
		reload|apply)
			if [ "$fast" = 1 ] && [ -n "$old" ] && [ "$changed" = 1 ] &&
				[ ! -f "$TMP/uncertain" ] && resources_current &&
				ucode "$LIB/check.uc" "$1" basic >"$WORK/targets" &&
				ucode "$LIB/sockets.uc" "$PROC/$old" snapshot >"$WORK/old-sockets"; then
				hot=1
			fi;;
	esac
	: >"$WORK/switching"
	if [ "$hot" = 0 ]; then
		halt core || { note "旧核心未能停止，运行文件未修改"; return 1; }
	fi
	: >"$TMP/uncertain"
	rm -f "$TMP/active"
	reason="写入运行文件失败"
	if publish "$1" "$file"; then
		reason="启动或健康检查失败"
		if activate; then
			if commit_cache; then
				[ "$hot" = 1 ] || remember_resources
				# A successful SIGHUP changes endpoints without changing PID.
				printf '%s\n' "${WORK##*/}" >"$TMP/revision"
				printf '%s\n' "$profile" >"$TMP/active"
				rm -f "$TMP/uncertain"
				remember
				if [ "$hot" = 1 ]; then note "已快速重载 $profile"; else note "已启动 $profile"; fi
				return 0
			fi
			reason="缓存提交失败"
		fi
		halt core || { note "$reason，新进程未停止，请检查核心日志"; return 1; }
		if [ "$changed" = 1 ]; then
			if [ "$had_file" = 1 ]; then
				publish "$BASE/backups/previous.json" "$file" || { note "恢复运行文件失败，请检查备份"; return 1; }
			else
				rm -f "$file"
			fi
		fi
	elif [ "$hot" = 1 ]; then
		rm -f "$TMP/uncertain"
		printf '%s\n' "$previous" >"$TMP/active"
		note "写入失败，保留原服务"
		return 1
	fi
	if [ -n "$old" ] || { [ "$cold" = 1 ] && [ "$changed" = 1 ] && verified && validate "$file"; }; then
		if [ -f "$TMP/live-limits" ]; then
			cp "$TMP/live-limits" "$WORK/limits"
			[ ! -f "$TMP/live-env" ] || cp "$TMP/live-env" "$WORK/go-env"
		fi
		if launch; then
			remember_resources
			if [ -z "$old" ]; then
				previous=$profile
				reason="冷启动时$reason"
				: >"$WORK/recovered"
			fi
			printf '%s\n' "$previous" >"$TMP/active"
			rm -f "$TMP/uncertain"
			note "$reason，已恢复原服务"
		else
			halt ""
			note "$reason，原服务也未通过健康检查"
		fi
	else
		halt ""
		note "$reason，未启动服务"
	fi
	return 1
}

# Hold the service lock only for the actual switch. procd.sh also acquires
# its own service lock on import, so source it inside this subshell.
switch_service() (
	exec 8>>"$TMP/service.lock" || return 1
	flock 8 || return 1
	. /lib/functions/procd.sh
	if [ "$2" = stop ]; then
		printf '%s\n' "$WORK" >"$TMP/stopped"
		halt "" && rm -f "$TMP/active" || { note "停止失败"; return 1; }
		note "已停止"
		return 0
	fi
	if [ "$stopped" != "$(cat "$TMP/stopped" 2>/dev/null || :)" ]; then
		note "操作期间已请求停止，取消切换"
		return 1
	fi
	if [ "$2" = apply ] && [ -z "$(pid)" ]; then
		commit_cache || { note "缓存提交失败"; return 1; }
		return 0
	fi
	if [ -n "$key" ] && [ "$profile" = "subscription:$id" ]; then
		config_load sing-box-openwrt-manager || return 1
		[ "$(cache_key "$id")" = "$key" ] || { note "订阅来源已变更，取消切换"; return 1; }
	fi
	if [ "$profile" != "$(uci -q get sing-box-openwrt-manager.main.profile)" ]; then
		note "已选择的配置发生变化，取消切换"
		return 1
	fi
	deploy "$@"
)

apply_candidate() {
	[ "$1" != scheduled ] || set -- restart
	[ "$1" != check ] || { note "配置检查通过"; return 0; }
	if [ "$1" = refresh ]; then
		local apply
		config_get apply "$id" auto_apply 0
		if [ "$apply" != 1 ] || [ "$profile" != "subscription:$id" ]; then
			commit_cache || { note "缓存提交失败"; return 1; }
			return 0
		fi
		switch_service "$WORK/candidate.json" apply
	else
		switch_service "$WORK/candidate.json" "$1"
	fi
}

cache_key() {
	local address agent hash
	config_get address "$1" url
	config_get agent "$1" user_agent sing-box
	[ -n "$address" ] || return 1
	hash=$(printf '%s\0%s' "$address" "$agent" | sha256sum) || return 1
	[ "${#hash}" -ge 64 ] || return 1
	printf '%s' "${hash%% *}"
}

# GG subscription_status_section fields, extended with a separate attempt
# timestamp and reason. Keep volatile metadata outside flash and UCI.
record() {
	local stamp last
	stamp=$(date '+%F %T')
	last=""
	if [ "$(sed -n '5p' "$status_file" 2>/dev/null || :)" = "$key" ]; then
		last=$(sed -n '3p' "$status_file")
	fi
	[ "$1" != ok ] || last="$stamp"
	printf '%s\n' "$1" "$stamp" "$last" "$2" "$key" "$transfer" >"$status_file.new" &&
		mv -f "$status_file.new" "$status_file"
}

use_cache() {
	[ -s "$cache" ] || return 1
	cp "$cache" "$WORK/candidate.json" && validate "$WORK/candidate.json"
}

subscription() (
	local id="$1" action="$2" type preference mode=normal cache key status_file waited=0 detail
	local transfer="" seen current cache_stage="" automatic
	safe_id "$id" || return 1
	config_get type "$id" TYPE
	[ "$type" = subscription ] || { note "订阅不存在"; return 1; }
	key=$(cache_key "$id") || { note "订阅地址无效"; return 1; }
	cache="$BASE/subscriptions/$id.$key.json"
	status_file="$TMP/sub.$id"
	# Snapshot completed transfers before attempting the lock. Cache-only
	# operations do not create a transfer or advance its identifier.
	seen=$(awk 'NR==1 {state=$0} NR==6 && state!="running" {print}' "$status_file" 2>/dev/null || :)
	# From joeyijun/OpenWrt-momo update_subscription. Keep the lock inode
	# across calls. A second caller can reuse the completed fetch.
	exec 9>>"$TMP/subscription.$id.lock" || return 1
	if ! flock -n 9; then
		local wait_left=10
		waited=1
		while ! flock -n 9; do
			if [ "$wait_left" -eq 0 ]; then
				# Never deploy an older cached copy after a concurrent switch.
				if [ "$action" = check ] && use_cache; then
					note "更新仍在进行，同源缓存检查通过"
					return 0
				fi
				note "$id 正在更新，等待超时"
				return 1
			fi
			sleep 1
			wait_left=$((wait_left - 1))
		done
	fi
	config_get preference "$id" prefer cache
	current=$(sed -n '6p' "$status_file" 2>/dev/null || :)
	if [ "$waited" = 1 ] && [ -n "$current" ] && [ "$seen" != "$current" ] &&
		[ "$(sed -n '5p' "$status_file" 2>/dev/null)" = "$key" ]; then
		if [ "$(head -n 1 "$status_file")" = ok ] && use_cache; then
			note "$id 复用并发更新结果"
			[ "$action" = refresh ] || apply_candidate "$action"
			return $?
		fi
		if [ "$action" = refresh ] && [ "$(head -n 1 "$status_file")" = error ]; then
			note "$id 并发更新失败，请查看订阅状态"
			return 1
		fi
	fi
	if [ "$action" = scheduled ]; then
		config_get automatic "$id" auto_apply 0
		if [ "$automatic" != 1 ] && [ "$preference" = cache ] && use_cache; then
			# Preserve cached restart semantics when updates are cache-only.
			apply_candidate restart || return 1
			action=refresh
		else
			action=restart
			preference=remote
		fi
	fi
	if [ "$action" != refresh ] && [ -s "$cache" ]; then
		mode=quick
		if [ "$preference" != remote ] && use_cache; then
			apply_candidate "$action"
			return $?
		fi
	fi
	transfer=$(mktemp "$WORK/download.XXXXXX") || return 1
	transfer="${WORK##*/}.${transfer##*/}"
	record running "正在下载"
	note "正在更新 $id"
	if ! download "$id" "$mode"; then
		detail=$(cat "$WORK/detail" 2>/dev/null || :)
		[ "$detail" != "正在更新 $id" ] || detail="订阅参数无效"
		record error "${detail:-下载失败}"
		if [ "$action" != refresh ] && use_cache; then
			apply_candidate "$action" || return 1
			note "$id 远程更新失败，已使用同源缓存"
			return 0
		fi
		note "$id 更新失败，${detail:-下载失败}"
		return 1
	fi
	if [ "$action" = check ]; then
		record checked "远程配置通过检查，未写入缓存"
		note "$id 远程配置通过检查"
		return 0
	fi
	config_load sing-box-openwrt-manager || { note "重新读取设置失败"; record error "重新读取设置失败"; return 1; }
	if [ "$(cache_key "$id")" != "$key" ]; then
		record error "下载期间订阅来源已变更"
		note "$id 来源已变更，丢弃下载结果"
		return 1
	fi
	if ! stage_cache "$WORK/candidate.json"; then
		[ -z "$cache_stage" ] || rm -f "$cache_stage"
		record error "缓存预写失败，未切换"
		note "$id 缓存预写失败，未切换"
		return 1
	fi
	if ! apply_candidate "$action"; then
		[ -z "$cache_stage" ] || rm -f "$cache_stage"
		record error "$(cat "$WORK/detail")"
		return 1
	fi
	for old in "$BASE/subscriptions/$id".*.json; do
		[ "$old" = "$cache" ] || rm -f "$old"
	done
	rm -f "$BASE/subscriptions/$id.json"
	quota_save || :
	record ok "更新成功"
	note "$id 更新成功"
)

choose_profile() {
	local id="${profile#*:}"
	safe_id "$id" || { note "请先选择配置"; return 1; }
	case "$profile" in
		file:*)
			cp "$BASE/profiles/$id.json" "$WORK/candidate.json" || { note "本地配置读取失败"; return 1; }
			validate "$WORK/candidate.json" && apply_candidate "$1";;
		subscription:*) subscription "$id" "$1";;
		*) note "请先选择配置"; return 1;;
	esac
}

selected() {
	local id="${profile#*:}" key="" cache_stage=""
	rm -f "$WORK/switching" "$WORK/recovered"
	if choose_profile "$1"; then return 0; fi
	case "$1" in boot|start) ;; *) return 1;; esac
	[ ! -f "$WORK/recovered" ] || return 0
	[ ! -f "$WORK/switching" ] && safe_id "$id" || return 1
	case "$profile" in
		subscription:*) key=$(cache_key "$id") || return 1;;
		file:*) ;;
		*) return 1;;
	esac
	# Invalid input or no usable download: only launch the verified same
	# source under the service lock. An explicit stop still takes precedence.
	verified && switch_service "$RUN/config.json" recover || return 1
	note "冷启动使用上次健康配置"
}

# Keep the daily settings as a fallback. Cron text is never executed.
is_due() {
	local spec at rc
	config_get spec "$1" "${2}_cron"
	if [ -z "$spec" ]; then
		[ -n "$3" ] || return 1
		config_get at "$1" "$3"
		[ "$at" = "$now" ]
		return $?
	fi
	ucode "$LIB/cron.uc" "$spec" "$clock" && return 0
	rc=$?
	if [ "$rc" != 1 ]; then note "$1 的 $2 Cron 表达式无效"; fi
	return 1
}

sync_one() {
	local at
	[ "$1" != "$combined" ] || return 0
	[ -z "$filter" ] || [ "$filter" = "$1" ] || return 0
	if [ -n "$now" ]; then
		is_due "$1" update update_at || return 0
	fi
	found=1
	if ! subscription "$1" refresh; then
		failed=1
		errors="$errors $1"
	fi
}

tasks() {
	local now="" clock clear=0 filter="$1" found=0 failed=0 errors="" at limit log combined="" due id
	if [ "$op" = tick ]; then
		config_get limit main log_kib 512
		number "$limit" 64 4096 || limit=512
		clock=$(date '+%M %H %d %m %w')
		set -- $clock
		now="$2:$1"
		is_due main clear "" && clear=1
		for log in "$TMP"/*.log; do
			[ "$log" != "$TMP/failure.log" ] || continue
			[ -f "$log" ] || continue
			if [ "$clear" = 1 ] || [ "$(wc -c <"$log")" -gt "$((limit * 1024))" ]; then
				: >"$log"
			fi
		done
		[ -n "$(pid)" ] || return 0
		if is_due main restart restart_at; then
			case "$profile" in
				subscription:*)
					id="${profile#*:}"
					if safe_id "$id"; then
						if is_due "$id" update update_at; then combined=$id; fi
					fi;;
			esac
			if [ -n "$combined" ]; then
				subscription "$combined" scheduled || failed=1
			else
				selected restart || failed=1
			fi
		fi
	fi
	config_foreach sync_one subscription
	[ "$op" = tick ] || [ "$found" = 1 ] || { note "无匹配的订阅"; return 1; }
	if [ -n "$errors" ] && [ -z "$filter" ]; then note "以下订阅更新失败$errors"; fi
	[ "$failed" = 0 ]
}

manage() {
	local op="$1" profile result stopped policy WORK
	umask 077
	mkdir -p "$TMP" "$BASE/profiles" "$BASE/subscriptions" "$BASE/backups" "$RUN" || return 1
	chmod 700 "$TMP" "$BASE" "$RUN" || return 1
	WORK=$(mktemp -d "$TMP/work.XXXXXX") || return 1
	trap "rm -rf '$WORK'" EXIT
	stopped=$(cat "$TMP/stopped" 2>/dev/null || :)
	case "$op" in
		boot) [ -f "$TMP/pending" ] || return 0; rm -f "$TMP/pending";;
		start|restart|reload|stop) rm -f "$TMP/pending";;
	esac
	if ! config_load sing-box-openwrt-manager && [ "$op" != stop ]; then
		note "无法读取 sing-box manager 设置"
		if [ -n "$3" ] && safe_id "$3"; then printf '1\n无法读取 sing-box manager 设置\n' >"$TMP/job.$3"; fi
		return 1
	fi
	config_get profile main profile
	config_get policy main policy inbound
	case "$op" in
		boot) [ "$(uci -q get sing-box-openwrt-manager.main.enabled)" = 1 ] || return 0;;
		tick) find "$TMP" -name 'job.*' -type f -mmin +60 -exec rm -f '{}' ';';;
	esac
	[ "$op" = tick ] || note "Requested $op"
	case "$op" in
		boot|start|restart|reload|check) selected "$op";;
		stop) switch_service "" stop;;
		refresh|tick) tasks "$2";;
		*) return 1;;
	esac
	result=$?
	# A remote fetch can overwrite the result after deploy() returns.
	if [ "$result" = 0 ] && [ -s "$WORK/restart-hint" ] && ! cmp -s "$WORK/detail" "$WORK/restart-hint"; then
		note "$(cat "$WORK/detail")，$(cat "$WORK/restart-hint")"
	fi
	if [ -n "$3" ] && safe_id "$3"; then
		{ echo "$result"; cat "$WORK/detail"; } >"$WORK/result"
		mv -f "$WORK/result" "$TMP/job.$3"
	fi
	rm -rf "$WORK"
	trap - EXIT
	return "$result"
}
