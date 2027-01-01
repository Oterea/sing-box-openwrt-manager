#!/usr/bin/env bash
set -euo pipefail

source_dir=$(cd "$(dirname "$0")/.." && pwd)
test_dir=${1:?pass a working directory}
output_dir=${2:?pass the APK directory}
root="$test_dir/root"
public_key=${3:-}
image=openwrt-25.12.2-x86-64-rootfs.tar.gz

mkdir -p "$root"
bash "$source_dir/scripts/openwrt-download.sh" "$image" "$test_dir/$image" ddde721eb454c43b2a7494649e7342d718c4cb56bbbb59b42b0c728f1200decb
sudo tar -xzf "$test_dir/$image" -C "$root"
sudo cp --remove-destination -L /etc/resolv.conf "$root/etc/resolv.conf"
if [ -n "${MANAGER_SITE:-}" ]; then
  sudo cp -R "$MANAGER_SITE" "$root/tmp/site"
  sudo sed -i "s|^base=.*|base='http://127.0.0.1:18783'|" "$root/tmp/site/"{install,feed}.sh
elif [ -n "$public_key" ]; then
  sudo mkdir -p "$root/tmp/feed/current"
  sudo cp "$output_dir"/*.apk "$output_dir/packages.adb" "$root/tmp/feed/current/"
  if [[ -n ${TEST_UPGRADE_FEED:-} ]]; then
    sudo cp -R "$TEST_UPGRADE_FEED" "$root/tmp/feed/next"
    # Test the production HTTPS URL inside the disposable network namespace.
    domain=sing-box-openwrt-manager.pages.dev
    sudo openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj "/CN=$domain" \
      -addext "subjectAltName=DNS:$domain" -keyout "$root/tmp/manager-tls.key" -out "$root/tmp/manager-tls.pem"
    sudo mkdir -p "$root/tmp/feed/openwrt-25.12"
    sudo ln -s ../next "$root/tmp/feed/openwrt-25.12/x86_64"
  fi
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
  bash "$2" . "$3"
  chroot . /bin/sh -ec "
    apk add curl flock python3 luci-base rpcd-mod-ucode ucode-mod-digest ucode-mod-uci
    if [ ! -d /tmp/site ]; then apk add sing-box; fi
  "
' bash "$root" "$source_dir/scripts/update-test-indexes.sh" "${GITHUB_ACTIONS:-false}"

# Run installed code in a separate PID and network namespace with only loopback.
sudo unshare --mount --pid --fork --net -- bash -e -c '
  cd "$1"
  mount -t proc proc proc
  mount --rbind /dev dev
  mount -t sysfs sysfs sys
  ip link set lo up
  if [ -d tmp/feed/next ]; then
    python3 opt/manager-tests/tests/manager_mirror.py &
  fi
  exec chroot . /bin/sh -es
' bash "$root" <<'RUNTIME' | tee "$output_dir/tests.txt"
manager=sing-box-openwrt-manager
verify_assets() {
  version=$(apk --repositories-file /dev/null info -e -v "luci-app-$manager")
  release=v$(printf '%s' "${version#luci-app-$manager-}" | tr -c 'a-zA-Z0-9_' '_')
  resources=/www/luci-static/resources
  app="$resources/view/$manager/$release/app.js"
  grep -Fq "$manager/$release/app" "/usr/share/luci/menu.d/luci-app-$manager.json"
  for view in status settings logs profiles core; do
    grep -Fq "view.$manager.$release.$view " "$app"
    grep -Fq "$manager.$release.common" "$resources/view/$manager/$release/$view.js"
  done
  grep -Fq "$manager/$release/style.css" "$app"
  test -s "$resources/$manager/$release/common.js"
  test -s "$resources/$manager/$release/style.css"
  test -s "$resources/$manager/$release/switch-3x.png"
  test "$("/usr/bin/$manager" manager-info | jsonfilter -e '@.luci')" = "${version#luci-app-$manager-}"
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
  test -n "$(ubus call "luci.$manager" managerInfo | jsonfilter -e '@.luci')"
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
  if apk info -e sing-box || [ -e /usr/bin/sing-box ]; then exit 1; fi
  if "/etc/init.d/$manager" start >/tmp/no-core.log 2>&1; then exit 1; fi
  grep -F /usr/bin/sing-box /tmp/no-core.log
  if "/etc/init.d/$manager" running; then exit 1; fi
  echo '{"inbounds":[]}' > "/etc/$manager/profiles/test.json"
  list=/etc/apk/repositories.d/customfeeds.list
  grep -Fx 'http://127.0.0.1:18783/openwrt-25.12/x86_64/packages.adb' "$list"
  echo "https://$manager.pages.dev/openwrt-25.12/x86_64/packages.adb" > "$list"
  sh /tmp/site/uninstall.sh
  test ! -s "$list"
  if apk info -e "$manager" || apk info -e "luci-app-$manager"; then exit 1; fi
  test -s "/etc/$manager/profiles/test.json"
  test ! -e "/etc/apk/keys/$manager.pem"
  echo 'PASS signed mirror install and uninstall, no core installed, local profile retained'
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
  mkdir /tmp/isolated-keys
  cp /tmp/manager-public.pem /tmp/isolated-keys/test.pem
  repo --keys-dir /tmp/isolated-keys --no-cache fetch --simulate --url "$manager"
  repo --keys-dir /tmp/isolated-keys --no-cache fetch --output /tmp "$manager"
  apk --keys-dir /tmp/isolated-keys verify /tmp/sing-box-openwrt-manager-*.apk
  apk version -t 1.0.0-r1 1.0.1-r1
  repo add "luci-app-$manager"
  install_profile
  if [ -d /tmp/feed/next ]; then
    verify_assets
    old_release=$release
    old_version=$version
    old_core=$(apk --repositories-file /dev/null info -e -v sing-box)
    echo '{}' > "/etc/$manager/subscriptions/preserved.json"
    sha256sum "/etc/config/$manager" "/etc/$manager/profiles/ci.json" "/etc/$manager/subscriptions/preserved.json" >/tmp/preserved
    mv /etc/apk/repositories.d /tmp/official-repos
    mkdir /etc/apk/repositories.d
    echo http://127.0.0.1:18783/does-not-exist/packages.adb >/etc/apk/repositories.d/upgrade.list
    printf '\n127.0.0.1 %s.pages.dev\n' "$manager" >>/etc/hosts
    export SSL_CERT_FILE=/tmp/manager-tls.pem
    trap 'rc=$?; if [ "$rc" -ne 0 ]; then tail -n 15 "/tmp/$manager/update.log" || true; fi; exit "$rc"' EXIT
    target=$("/usr/bin/$manager" manager-check)
    echo "Checked Manager target $target"
    old_pid=$(cat "/tmp/$manager/core.pid")
    mv /tmp/feed/next/packages.adb /tmp/index-ok
    echo 'untrusted' >/tmp/feed/next/packages.adb
    if "/usr/bin/$manager" manager-check; then exit 1; fi
    mv /tmp/index-ok /tmp/feed/next/packages.adb
    if "/usr/bin/$manager" manager-upgrade 0.0.0-r1; then exit 1; fi
    test "$old_pid" = "$(cat "/tmp/$manager/core.pid")"
    echo 'PASS invalid index and changed target rejected'
    ui=/tmp/feed/next/luci-app-$manager-$target.apk
    mv "$ui" /tmp/ui-good.apk
    cp /tmp/feed/current/luci-app-*.apk "$ui"
    if "/usr/bin/$manager" manager-upgrade "$target"; then exit 1; fi
    test "$old_pid" = "$(cat "/tmp/$manager/core.pid")"
    verify_assets
    test "$version" = "$old_version"
    grep -F '"stage":"identity"' "/tmp/$manager/update.log" | grep -F '"level":"ERROR"'
    mv /tmp/ui-good.apk "$ui"
    echo 'PASS mismatched signed LuCI file rejected before changing either package or PID'
    touch /tmp/interrupt-luci
    "/etc/init.d/$manager" job paired-test manager-upgrade "$target"
    grep -F '"job":"paired-test"' "/tmp/$manager/update.log" | grep -F '"stage":"download-luci-app-sing-box-openwrt-manager"' | grep -F '"attempt":2' | grep -F '"level":"INFO"'
    echo 'PASS interrupted HTTPS LuCI download recovered on the second attempt'
    test "$(head -n 1 "/tmp/$manager/job.paired-test")" = 0
    test "$old_pid" != "$(cat "/tmp/$manager/core.pid")"
    if grep -E 'service_triggers: not found|已有启停或更新任务' /var/log/apk.log; then exit 1; fi
    test "$("/usr/bin/$manager" manager-check)" = '已是最新'
    verify_assets
    test "$version" != "$old_version"
    test "$release" != "$old_release"
    test ! -e "$resources/view/$manager/$old_release/status.js"
    test "$old_core" = "$(apk --repositories-file /dev/null info -e -v sing-box)"
    sha256sum -c /tmp/preserved
    "/etc/init.d/$manager" running
    test "$(cat "/tmp/$manager/active")" = file:ci
    echo "PASS signed paired APK upgrade $old_version -> $version, active core, UCI, files and LuCI assets"
  fi
  "/etc/init.d/$manager" stop
  if [ -d /tmp/feed/next ]; then
    # Reinstall the starting pair in this chroot to test the stopped case.
    cp "/etc/config/$manager" /tmp/old-settings
    repo del "luci-app-$manager" "$manager"
    repo add "$manager" "luci-app-$manager"
    cp /tmp/old-settings "/etc/config/$manager"
    "/etc/init.d/$manager" stop
    "/usr/bin/$manager" manager-upgrade "$target"
    test "$(ubus call "luci.$manager" status | jsonfilter -e '@.state')" = stopped
    test ! -f "/tmp/$manager/core.pid"
    echo 'PASS stopped service remains stopped after paired upgrade'
    unset SSL_CERT_FILE
    trap - EXIT
  fi
  echo 'PASS fresh install from trusted signed feed, UCI, procd and LuCI RPC'

  verify_assets

else
  apk --repositories-file /dev/null --allow-untrusted add /tmp/*sing-box-openwrt-manager*.apk
  verify_assets
  install_profile
  "/etc/init.d/$manager" stop
  echo 'PASS installed APKs, UCI, procd and LuCI status RPC'
fi
cd /opt/manager-tests
for test in rpc clock integration; do
  echo "Running tests/$test.sh"
  sh "tests/$test.sh"
done
RUNTIME
