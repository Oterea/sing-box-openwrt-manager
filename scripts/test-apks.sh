#!/usr/bin/env bash
set -euo pipefail

source_dir=$(cd "$(dirname "$0")/.." && pwd)
test_dir=${1:?pass a working directory}
output_dir=${2:?pass the APK directory}
root="$test_dir/root"
image=openwrt-25.12.2-x86-64-rootfs.tar.gz

mkdir -p "$root"
curl -fsSL --retry 4 "https://downloads.openwrt.org/releases/25.12.2/targets/x86/64/$image" -o "$test_dir/$image"
(
  cd "$test_dir"
  printf '%s  %s\n' ddde721eb454c43b2a7494649e7342d718c4cb56bbbb59b42b0c728f1200decb "$image" | sha256sum -c -
)
sudo tar -xzf "$test_dir/$image" -C "$root"
sudo cp --remove-destination -L /etc/resolv.conf "$root/etc/resolv.conf"
sudo cp "$output_dir"/*.apk "$root/tmp/"
sudo mkdir -p "$root/opt/manager-tests"
sudo cp -R "$source_dir/tests" "$source_dir/sing-box-openwrt-manager" "$source_dir/luci-app-sing-box-openwrt-manager" "$root/opt/manager-tests/"

# Resolve dependencies against the official OpenWrt repositories.
sudo unshare --mount --pid --fork -- bash -e -c '
  cd "$1"
  mount -t proc proc proc
  mount --rbind /dev dev
  chroot . /bin/sh -ec "
    mkdir -p /var/lock
    apk update
    apk add curl flock sing-box python3 luci-base rpcd-mod-ucode ucode-mod-digest ucode-mod-uci
  "
' bash "$root"

# Run installed code in a separate PID and network namespace with only loopback.
sudo unshare --mount --pid --fork --net -- bash -e -c '
  cd "$1"
  mount -t proc proc proc
  mount --rbind /dev dev
  mount -t sysfs sysfs sys
  ip link set lo up
  exec chroot . /bin/sh -es
' bash "$root" <<'RUNTIME' | tee "$output_dir/tests.txt"
manager=sing-box-openwrt-manager
mkdir -p /var/lock /var/run/ubus
ubusd &
sleep 1
procd -S &
sleep 1
/etc/init.d/rpcd start
apk --repositories-file /dev/null --allow-untrusted add /tmp/*sing-box-openwrt-manager*.apk
mkdir -p "/etc/$manager/profiles"
printf '%s\n' '{"inbounds":[{"type":"mixed","listen":"127.0.0.1","listen_port":31789}]}' >"/etc/$manager/profiles/ci.json"
uci set "$manager.main.profile=file:ci"
uci commit "$manager"
"/etc/init.d/$manager" check
"/etc/init.d/$manager" start
test "$(ubus call "luci.$manager" status | jsonfilter -e '@.active')" = 'file:ci'
"/etc/init.d/$manager" stop
echo 'PASS installed APKs, UCI, procd and LuCI status RPC'
cd /opt/manager-tests
for test in rpc clock service tasks linux; do
  echo "Running tests/$test.sh"
  sh "tests/$test.sh"
done
RUNTIME
