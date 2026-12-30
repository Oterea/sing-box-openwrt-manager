#!/usr/bin/env bash
set -euo pipefail

source_dir=$(cd "$(dirname "$0")/.." && pwd)
test_dir=${1:?pass a working directory}
output_dir=${2:?pass the APK directory}
root="$test_dir/root"
baseline=${3:-}
public_key=${4:-}
image=openwrt-25.12.2-x86-64-rootfs.tar.gz

mkdir -p "$root"
curl -fsSL --retry 4 "https://downloads.openwrt.org/releases/25.12.2/targets/x86/64/$image" -o "$test_dir/$image"
(
  cd "$test_dir"
  printf '%s  %s\n' ddde721eb454c43b2a7494649e7342d718c4cb56bbbb59b42b0c728f1200decb "$image" | sha256sum -c -
)
sudo tar -xzf "$test_dir/$image" -C "$root"
sudo cp --remove-destination -L /etc/resolv.conf "$root/etc/resolv.conf"
if [ -n "${MANAGER_SITE:-}" ]; then
  sudo cp -R "$MANAGER_SITE" "$root/tmp/site"
  sudo sed -i "s|^base=.*|base='http://127.0.0.1:18783'|" "$root/tmp/site/"{install,feed}.sh
elif [ -n "$baseline" ]; then
  sudo mkdir -p "$root/tmp/feed/current" "$root/tmp/feed/baseline"
  sudo cp "$output_dir"/*.apk "$output_dir/packages.adb" "$root/tmp/feed/current/"
  sudo cp "$baseline"/*.apk "$baseline/packages.adb" "$root/tmp/feed/baseline/"
  sudo cp "${public_key:?pass the trusted public key}" "$root/tmp/manager-public.pem"
else
  sudo cp "$output_dir"/*.apk "$root/tmp/"
fi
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
updater=/usr/libexec/$manager-update
verify_assets() {
  version=$(apk --repositories-file /dev/null info -e -v "luci-app-$manager")
  release=v$(printf '%s' "${version#luci-app-$manager-}" | tr -c 'a-zA-Z0-9_' '_')
  resources=/www/luci-static/resources
  for view in status settings logs profiles; do
    grep -Fq "$manager/$release/$view" "/usr/share/luci/menu.d/luci-app-$manager.json"
    grep -Fq "$manager.$release.common" "$resources/view/$manager/$release/$view.js"
  done
  grep -Fq "$manager/$release/style.css" "$resources/$manager/$release/common.js"
  test -s "$resources/$manager/$release/style.css"
  test -x "$updater"
  "$updater" version | grep -Fx "$version"
}
mkdir -p /var/lock /var/run/ubus
ubusd &
sleep 1
procd -S &
sleep 1
/etc/init.d/rpcd start
install_profile() {
  mkdir -p "/etc/$manager/profiles"
  printf '%s\n' '{"inbounds":[{"type":"mixed","listen":"127.0.0.1","listen_port":31789}]}' >"/etc/$manager/profiles/ci.json"
  uci set "$manager.main.profile=file:ci"
  uci commit "$manager"
  "/etc/init.d/$manager" check
  "/etc/init.d/$manager" start
  test "$(ubus call "luci.$manager" status | jsonfilter -e '@.active')" = 'file:ci'
}

if [ -d /tmp/site ]; then
  # Only the disposable chroot sees this loopback mirror.
  mv /etc/apk/repositories.d /tmp/official-repos
  mkdir /etc/apk/repositories.d
  uhttpd -f -p 127.0.0.1:18783 -h /tmp/site &
  sleep 1
  sh /tmp/site/install.sh
  apk info -e "$manager"
  apk info -e "luci-app-$manager"
  verify_assets
  if "/etc/init.d/$manager" running; then exit 1; fi
  echo '{"inbounds":[]}' > "/etc/$manager/profiles/test.json"
  list=/etc/apk/repositories.d/customfeeds.list
  grep -Fx 'http://127.0.0.1:18783/openwrt-25.12/packages.adb' "$list"
  echo "https://$manager.pages.dev/openwrt-25.12/packages.adb" > "$list"
  sh /tmp/site/uninstall.sh
  test ! -s "$list"
  if apk info -e "$manager" || apk info -e "luci-app-$manager"; then exit 1; fi
  apk info -e sing-box
  test -s "/etc/$manager/profiles/test.json"
  test ! -e "/etc/apk/keys/$manager.pem"
  echo 'PASS signed mirror install and uninstall, core and local profile retained'
  exit 0
elif [ -f /tmp/manager-public.pem ]; then
  uhttpd -f -p 127.0.0.1:18783 -h /tmp/feed &
  sleep 1
  printf '%s\n' 'http://127.0.0.1:18783/current/packages.adb' >/tmp/manager-repositories
  repo() { apk --repositories-file /tmp/manager-repositories "$@"; }
  if repo --simulate add "luci-app-$manager"; then
    echo 'Unsigned trust check failed: index accepted before adding the key' >&2
    exit 1
  fi
  cp /tmp/manager-public.pem /etc/apk/keys/sing-box-openwrt-manager.pem
  repo update
  repo add "luci-app-$manager"
  install_profile
  "/etc/init.d/$manager" stop
  echo 'PASS fresh install from trusted signed feed, UCI, procd and LuCI RPC'

  repo del "luci-app-$manager" "$manager"
  printf '%s\n' 'http://127.0.0.1:18783/baseline/packages.adb' >/tmp/manager-repositories
  repo update
  repo add "luci-app-$manager"
  old=$(repo info -v | grep "^$manager-[0-9]")
  install_profile
  sha256sum "/etc/config/$manager" "/etc/$manager/profiles/ci.json" >/tmp/manager-settings.sha256
  printf '%s\n' 'http://127.0.0.1:18783/current/packages.adb' >/tmp/manager-repositories
  repo update
  # Run the new updater against the previous release in the disposable root.
  mv /etc/apk/repositories.d /tmp/official-repos
  mkdir /etc/apk/repositories.d
  cp /tmp/manager-repositories /etc/apk/repositories.d/customfeeds.list
  helper=/opt/manager-tests/luci-app-$manager/root$updater
  sh "$helper" refresh
  sh "$helper" check > /tmp/updates
  grep -q "^$manager-" /tmp/updates
  grep -q "^luci-app-$manager-" /tmp/updates
  sh "$helper" upgrade
  verify_assets
  test "$(sh "$helper" check | sed '/^$/d')" = MANAGER_OK
  for name in "$manager" "luci-app-$manager"; do
    expected=$(basename /tmp/feed/current/"$name"-[0-9]*.apk .apk)
    repo info -v | grep -Fx "$expected"
  done
  new=$(repo info -v | grep "^$manager-[0-9]")
  test "$old" != "$new"
  sha256sum -c /tmp/manager-settings.sha256
  test "$(ubus call "luci.$manager" status | jsonfilter -e '@.active')" = 'file:ci'
  "/etc/init.d/$manager" stop
  echo "PASS signed feed upgrade $old to $new with preserved settings and running service"
else
  apk --repositories-file /dev/null --allow-untrusted add /tmp/*sing-box-openwrt-manager*.apk
  verify_assets
  install_profile
  "/etc/init.d/$manager" stop
  echo 'PASS installed APKs, UCI, procd and LuCI status RPC'
fi
cd /opt/manager-tests
for test in rpc clock service tasks linux; do
  echo "Running tests/$test.sh"
  sh "tests/$test.sh"
done
RUNTIME
