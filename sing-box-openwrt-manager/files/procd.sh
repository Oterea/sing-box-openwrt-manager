#!/bin/sh
# This adapter only translates validated arguments into native procd calls.
name=sing-box-openwrt-manager
initscript=/etc/init.d/$name
. /lib/functions.sh
dir=/etc/$name/run
tmp=/tmp/$name
service_triggers() { :; }
. /lib/functions/procd.sh
case "$1" in
 stop) procd_kill "$name" ""; exit $? ;;
 halt) procd_kill "$name" core; exit $? ;;
 launch) shift ;;
 *) exit 2 ;;
esac
procd_open_service "$name" "/etc/init.d/$name"
procd_open_instance core
procd_set_param command /bin/sh -c 'umask 077; exec "$1" -D "$2" -c "$2/config.json" run --disable-color >>"$3" 2>&1' sh /usr/bin/sing-box "$dir" "$tmp/core.log"
procd_set_param pidfile "$tmp/core.pid"
procd_set_param env "SING_BOX_OPENWRT_MANAGER=1"
for arg do
 case "$arg" in
 GOMAXPROCS=*|GOMEMLIMIT=*) procd_append_param env "$arg" ;;
 *) procd_append_param limits "$arg" ;;
 esac
done
procd_set_param term_timeout 8
procd_set_param respawn 3600 5 5
procd_close_instance
procd_open_instance clock
procd_set_param command /usr/share/$name/clock.sh
procd_set_param respawn
procd_close_instance
procd_close_service
