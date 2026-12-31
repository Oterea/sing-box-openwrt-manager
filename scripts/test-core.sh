#!/usr/bin/env bash
# Only for the disposable x86 OpenWrt root, with a throwaway key and packages.
set -euo pipefail
tmp=${RUNNER_TEMP:?}
root="$tmp/core-root"
mkdir -p "$root"
sudo tar -xzf "$tmp/index-test/root.tar.gz" -C "$root"
sdk_file=openwrt-sdk-25.12.2-x86-64_gcc-14.3.0_musl.Linux-x86_64.tar.zst
bash scripts/openwrt-download.sh "$sdk_file" "$tmp/sdk.tar.zst" 4abb32a6dd05f80c24fc1a487a94b1f5f0a5d4cd560ff3dd8c1bf77793a2d5dc
mkdir "$tmp/sdk"
tar --strip-components=1 -xf "$tmp/sdk.tar.zst" -C "$tmp/sdk"
openssl genrsa -out "$tmp/core.key" 2048
openssl pkey -in "$tmp/core.key" -pubout > "$tmp/core.pem"
apk="$tmp/sdk/staging_dir/host/bin/apk"
mkdir -p "$tmp/bin/usr/bin"
# A real process with a listener. The broken package passes "check",
# binds successfully, then exits inside the startup stability window.
cat > "$tmp/fixture.go" <<'GO'
package main
import ("fmt"; "net"; "os"; "time")
var version string
func main() {
    switch os.Args[1] {
    case "version":
        fmt.Println("sing-box version", version)
        return
    }
    if os.Args[len(os.Args)-2] == "check" { return }
    server, err := net.Listen("tcp", "127.0.0.1:31789")
    if err != nil { panic(err) }
    defer server.Close()
    if version == "9.2.0-r0" {
        time.Sleep(600 * time.Millisecond)
        fmt.Println("fixture late exit")
        os.Exit(1)
    }
    for { time.Sleep(time.Hour) }
}
GO
for pair in stable:9.0.0-r0 beta:9.1.0-r0 michongs:9.2.0-r0; do
  version=${pair#*:}
  dir="$tmp/mirror/openwrt-25.12/${pair%:*}/direct/x86_64"
  mkdir -p "$dir"
  CGO_ENABLED=0 go build -ldflags "-s -w -X main.version=$version" -o "$tmp/bin/usr/bin/sing-box" "$tmp/fixture.go"
  chmod 755 "$tmp/bin/usr/bin/sing-box"
  file="sing-box_${version}_openwrt_x86_64.apk"
  "$apk" mkpkg --sign-key "$tmp/core.key" -I name:sing-box -I version:"$version" -I arch:x86_64 -F "$tmp/bin" -o "$dir/$file"
  (cd "$dir" && "$apk" mkndx --allow-untrusted --sign-key "$tmp/core.key" --pkgname-spec '${name}_${version}_openwrt_${arch}.apk' -o packages.adb "$file")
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
s = s[:a] + Path("../core.pem").read_text() + s[b:]
s = s.replace("https://wrtbox.pages.dev/", "http://127.0.0.1:18784/").replace(r"https://wrtbox\.pages\.dev/", "http://127.0.0.1:18784/")
s = s.replace('out, e := cmd.Output()', 'cmd.Stderr = os.Stderr; out, e := cmd.Output()')
p.write_text(s)
PY
  CGO_ENABLED=0 go build -o "$tmp/test-manager" .
)
sudo cp -R "$tmp/mirror" "$tmp/test-manager" "$root/tmp/"
lib="$root/usr/share/sing-box-openwrt-manager"
sudo mkdir -p "$lib"
sudo install -m755 sing-box-openwrt-manager/files/{procd,clock}.sh "$lib/"
sudo unshare --mount --pid --fork --net -- bash -ec '
  mount -t proc proc "$1/proc"
  mount --rbind /dev "$1/dev"
  ip link set lo up
  python3 -m http.server 18784 --bind 127.0.0.1 --directory "$1/tmp/mirror" &
  exec chroot "$1" /bin/sh -es
' bash "$root" <<'RUNTIME'
set -eu
mv /etc/apk/repositories.d /tmp/repos
mkdir /etc/apk/repositories.d
mkdir -p /var/lock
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
pkg=sing-box-openwrt-manager
tmp=/tmp/$pkg
mkdir -p /var/run/ubus
ubusd &
sleep 1
procd -S &
sleep 1
echo '{"inbounds":[{"type":"mixed","listen_port":31789}]}' > "/etc/$pkg/run/config.json"
echo '[]' > "$tmp/resources"
echo file:ci > "$tmp/active"
"/usr/share/$pkg/procd.sh" launch
sleep 1
pid=$(cat "$tmp/core.pid")
for choice in beta-direct stable-direct; do
  "$mgr" core-save "$choice"
  token=$("$mgr" core-info | jsonfilter -e '@.Token')
  "$mgr" core-install "$token"
  test "$("$mgr" runtime-status | jsonfilter -e '@.state')" = running
  test "$(cat "$tmp/core.pid")" != "$pid"
  pid=$(cat "$tmp/core.pid")
done
echo 'PASS live upgrade and downgrade with procd'
"$mgr" core-save michongs-direct
token=$("$mgr" core-info | jsonfilter -e '@.Token')
if "$mgr" core-install "$token"; then exit 1; fi
sing-box version | grep 9.0.0
apk --repositories-file /dev/null info -e -v sing-box | grep 9.0.0
grep 'fixture late exit' "$tmp/core.log"
test "$("$mgr" runtime-status | jsonfilter -e '@.state')" = running
test "$(cat "$tmp/core.pid")" != "$pid"
"$mgr" stop
test "$("$mgr" runtime-status | jsonfilter -e '@.state')" = stopped
echo 'PASS failing core restores the previous signed package and executable'
"$mgr" core-save stable-direct
if "$mgr" core-save michongs-server; then exit 1; fi
grep stable /etc/apk/repositories.d/customfeeds.list
echo 'PASS signed wrtbox install, switch, downgrade, reinstall and unavailable channel'
RUNTIME
