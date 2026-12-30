#!/bin/sh
set -eu

command -v apk >/dev/null && [ -r /etc/openwrt_release ] || {
    echo '需要 OpenWrt 25.12 的 APK 环境。' >&2
    exit 1
}
. /etc/openwrt_release
case "${DISTRIB_RELEASE:-}" in
    25.12|25.12.*|25.12-*) ;;
    *) echo '仅支持 OpenWrt / ImmortalWrt 25.12。' >&2; exit 1 ;;
esac

arch=${DISTRIB_ARCH:-}
case "$arch" in
    x86_64|aarch64_cortex-a53|aarch64_generic|aarch64_cortex-a72|arm_cortex-a7_neon-vfpv4) ;;
    *) echo "尚不支持此 OpenWrt 软件包架构：$arch" >&2; exit 1 ;;
esac

base='https://sing-box-openwrt-manager.pages.dev'
name=sing-box-openwrt-manager
key="/etc/apk/keys/$name.pem"
repos=/etc/apk/repositories.d
list="$repos/customfeeds.list"
mkdir -p /etc/apk/keys "$repos"
tmp=$(mktemp -d /etc/apk/.manager.XXXXXX)
trap 'rm -rf "$tmp"' EXIT

wget -q -O "$tmp/key" "$base/public-key.pem"
echo "6024c1ff415886496588c4c72786b741d418ccc1534f4beec461b8add7369e15  $tmp/key" | sha256sum -c -
chmod 0644 "$tmp/key"
mv "$tmp/key" "$key"

# Replace only this manager’s architecture-specific feeds.
for file in "$list" "$repos/$name.list"; do
    [ -f "$file" ] || continue
    sed '/^[[:space:]#]*https:\/\/sing-box-openwrt-manager\.pages\.dev\/openwrt-25\.12\/\([a-zA-Z0-9_-][a-zA-Z0-9_-]*\/\)\{0,1\}packages\.adb[[:space:]]*$/d
         /^[[:space:]#]*https:\/\/oterea\.github\.io\/sing-box-openwrt-manager\/openwrt-25\.12\/\([a-zA-Z0-9_-][a-zA-Z0-9_-]*\/\)\{0,1\}packages\.adb[[:space:]]*$/d' "$file" > "$tmp/list"
    cat "$tmp/list" > "$file"
done
echo "$base/openwrt-25.12/$arch/packages.adb" >> "$list"
apk update
echo '管理器软件源已更新。'
