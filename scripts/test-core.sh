#!/usr/bin/env bash
# Only for the disposable x86 OpenWrt root, after all real sing-box tests.
set -euo pipefail
tmp=${RUNNER_TEMP:?}
root="$tmp/openwrt/root"
apk="$tmp/sdk/staging_dir/host/bin/apk"
mkdir -p "$tmp/bin/usr/bin"
for pair in stable:9.0.0-r0 beta:9.1.0-r0; do
  version=${pair#*:}
  dir="$tmp/mirror/openwrt-25.12/${pair%:*}/direct/x86_64"
  mkdir -p "$dir"
  printf '#!/bin/sh\necho "sing-box version %s"\n' "$version" > "$tmp/bin/usr/bin/sing-box"
  chmod 755 "$tmp/bin/usr/bin/sing-box"
  file="sing-box_${version}_openwrt_x86_64.apk"
  "$apk" mkpkg --sign-key "$tmp/test.key" -I name:sing-box -I version:"$version" -I arch:x86_64 -F "$tmp/bin" -o "$dir/$file"
  (cd "$dir" && "$apk" mkndx --allow-untrusted --sign-key "$tmp/test.key" --pkgname-spec '${name}_${version}_openwrt_${arch}.apk' -o packages.adb "$file")
done
# Compile a separate fixture so production has no runtime endpoint/key overrides.
cp -R sing-box-openwrt-manager/src "$tmp/core-test"
(
  cd "$tmp/core-test"
  python3 - <<'PY'
from pathlib import Path
p = Path("wrtbox.go")
s = p.read_text()
a = s.index("-----BEGIN PUBLIC KEY-----")
b = s.index("\x60", a)
s = s[:a] + Path("../test.pem").read_text() + s[b:]
s = s.replace("https://wrtbox.pages.dev/", "http://127.0.0.1:18784/").replace(r"https://wrtbox\.pages\.dev/", "http://127.0.0.1:18784/")
p.write_text(s)
PY
  CGO_ENABLED=0 go build -o "$tmp/test-manager" .
)
sudo cp -R "$tmp/mirror" "$tmp/test-manager" "$root/tmp/"
sudo unshare --mount --pid --fork --net -- bash -ec '
  mount -t proc proc "$1/proc"
  mount --rbind /dev "$1/dev"
  ip link set lo up
  exec chroot "$1" /bin/sh -es
' bash "$root" <<'RUNTIME'
set -eu
mv /etc/apk/repositories.d /tmp/repos
mkdir /etc/apk/repositories.d
apk --repositories-file /dev/null del sing-box
uhttpd -f -p 127.0.0.1:18784 -h /tmp/mirror &
sleep 1
mgr=/tmp/test-manager
if "$mgr" core-install forged; then exit 1; fi
for choice in stable-direct beta-direct stable-direct stable-direct; do
  "$mgr" core-save "$choice"
  "$mgr" core-check "$choice"
  token=$("$mgr" core-info | jsonfilter -e '@.Token')
  test -n "$token"
  "$mgr" core-install "$token"
  case "$choice" in
    stable-direct) sing-box version | grep 9.0.0 ;;
    beta-direct) sing-box version | grep 9.1.0 ;;
  esac
  test "$(wc -l </etc/apk/repositories.d/customfeeds.list)" = 1
done
if "$mgr" core-save michongs-direct; then exit 1; fi
grep stable /etc/apk/repositories.d/customfeeds.list
echo 'PASS signed wrtbox install, switch, downgrade, reinstall and unavailable channel'
RUNTIME
