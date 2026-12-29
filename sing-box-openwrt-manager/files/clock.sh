#!/bin/sh
# Only exists while sing-box manager is running. No changes to the user's crontab.
while :; do
	second=$(date +%S)
	sleep "$((60 - ${second#0}))"
	# The next minute must not wait on a slow HTTP request.
	# Existing per-source and service locks serialize conflicting work.
	/etc/init.d/sing-box-openwrt-manager tick </dev/null >/dev/null 2>&1 &
done
