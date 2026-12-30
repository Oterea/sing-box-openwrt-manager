#!/bin/sh
# Run the actual scripts against a temporary filesystem and recording APK stub.
set -eu
src=${1:-.}
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
export root
mkdir -p "$root/bin" "$root/etc/apk/repositories.d"
export PATH="$root/bin:$PATH"
for script in install feed uninstall; do
    sed "s|/etc/|$root/etc/|g" "$src/$script.sh" > "$root/$script.sh"
    sh -n "$root/$script.sh"
done
cp "$src/public-key.pem" "$root/public-key.pem"
base=$(sed -n "s/^base='\(.*\)'$/\1/p" "$src/feed.sh")
export base
cat > "$root/bin/wget" <<'SH'
#!/bin/sh
set -eu
case "$4" in
    "$base/public-key.pem"|"$base/feed.sh") cp "$root/${4##*/}" "$3" ;;
    *) exit 1 ;;
esac
SH
cat > "$root/bin/apk" <<'SH'
#!/bin/sh
set -eu
echo "$*" >> "$root/calls"
case "$1" in
    info) test "$2" = -e && test -e "$root/$3" ;;
    add) touch "$root/$2" "$root/$3" ;;
    del) test ! -f "$root/fail" && rm -f "$root/$2" "$root/$3" ;;
    update) exit 0 ;;
    *) exit 1 ;;
esac
SH
chmod +x "$root/bin/"*
name=sing-box-openwrt-manager
repos="$root/etc/apk/repositories.d"
list="$repos/customfeeds.list"
key="$root/etc/apk/keys/$name.pem"
printf '%s\n' '# keep this' 'https://wrtbox.pages.dev/keep' 'https://sing-box-smart.pages.dev/keep' > "$root/original"
cp "$root/original" "$list"
echo "https://oterea.github.io/$name/openwrt-25.12/x86_64/packages.adb" > "$repos/$name.list"
echo 'DISTRIB_RELEASE=24.10.2' > "$root/etc/openwrt_release"
if sh "$root/feed.sh" 2>/dev/null; then exit 1; fi
echo 'DISTRIB_RELEASE=25.12.2' > "$root/etc/openwrt_release"
if sh "$root/install.sh" 2>/dev/null; then exit 1; fi
cmp "$list" "$root/original"
echo "https://$name.pages.dev/openwrt-25.12/packages.adb" >> "$list"
echo "https://oterea.github.io/$name/openwrt-25.12/packages.adb" >> "$repos/$name.list"
if sh "$root/feed.sh" 2>/dev/null; then exit 1; fi
echo 'DISTRIB_ARCH=aarch64_cortex-a53' >> "$root/etc/openwrt_release"
sh "$root/feed.sh"
grep -Fx "$base/openwrt-25.12/aarch64_cortex-a53/packages.adb" "$list"
echo 'DISTRIB_ARCH=x86_64' >> "$root/etc/openwrt_release"
sh "$root/feed.sh"
sh "$root/feed.sh"
test ! -s "$repos/$name.list"
test "$(grep -c '^apk\|^add\|^del' "$root/calls" || true)" = 0
cp "$root/original" "$root/expected"
echo "$base/openwrt-25.12/x86_64/packages.adb" >> "$root/expected"
cmp "$root/expected" "$list"
cmp "$src/public-key.pem" "$key"
echo invalid > "$root/public-key.pem"
if sh "$root/feed.sh" >/dev/null 2>&1; then exit 1; fi
cmp "$src/public-key.pem" "$key"
cmp "$root/expected" "$list"
cp "$src/public-key.pem" "$root/public-key.pem"
sh "$root/install.sh"
grep -Fx "add $name luci-app-$name" "$root/calls"
if grep -Fx 'info -e sing-box' "$root/calls"; then exit 1; fi
echo 'PASS install without a core package'
touch "$root/sing-box"
touch "$root/fail"
if sh "$root/uninstall.sh"; then exit 1; fi
cmp "$root/expected" "$list"
test -f "$key"
rm "$root/fail"
echo "https://$name.pages.dev/openwrt-25.12/packages.adb" >> "$list"
echo "https://oterea.github.io/$name/openwrt-25.12/packages.adb" >> "$repos/$name.list"
sh "$root/uninstall.sh"
sh "$root/uninstall.sh"
test ! -e "$key"
test -e "$root/sing-box"
grep -Fx "del luci-app-$name $name" "$root/calls"
cmp "$list" "$root/original"
echo "PASS $base architecture detection, pinned key, install, uninstall and unrelated feeds"
