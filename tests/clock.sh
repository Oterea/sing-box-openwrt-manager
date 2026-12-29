#!/bin/sh
# Run two simulated minute boundaries while the first tick is blocked.
set -eu
cd "$(dirname "$0")/.."
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
export root
sed -e 's/while :; do/for minute in 1 2; do/' \
    -e 's|/etc/init.d/sing-box-openwrt-manager tick|tick "$minute"|' sing-box-openwrt-manager/files/clock.sh >"$root/clock"
sleep() { :; }
tick() {
	if [ "$1" = 1 ]; then
		for i in 1 2 3 4 5; do
			[ ! -f "$root/second" ] || { touch "$root/pass"; return 0; }
			/bin/sleep 0.1
		done
	else
		touch "$root/second"
	fi
}
. "$root/clock"
wait
test -e "$root/pass"
echo 'PASS clock dispatches next minute while previous tick is blocked'
