#!/bin/sh
set -eu

base='https://sing-box-openwrt-manager.pages.dev'
name=sing-box-openwrt-manager
apk info -e sing-box >/dev/null 2>&1 || {
    echo '请先通过 APK 安装 sing-box 核心。' >&2
    exit 1
}
tmp=$(mktemp /tmp/manager-feed.XXXXXX)
trap 'rm -f "$tmp"' EXIT
wget -q -O "$tmp" "$base/feed.sh"
sh "$tmp"
apk add "$name" "luci-app-$name"
