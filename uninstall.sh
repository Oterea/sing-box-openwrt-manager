#!/bin/sh
set -eu

name=sing-box-openwrt-manager
repos=/etc/apk/repositories.d
set --
for package in "luci-app-$name" "$name"; do
    if apk info -e "$package" >/dev/null 2>&1; then
        set -- "$@" "$package"
    fi
done
if [ "$#" -gt 0 ]; then
    apk del "$@"
fi

tmp=$(mktemp /tmp/manager-list.XXXXXX)
trap 'rm -f "$tmp"' EXIT
for file in "$repos/customfeeds.list" "$repos/$name.list"; do
    [ -f "$file" ] || continue
    sed '/^[[:space:]#]*https:\/\/sing-box-openwrt-manager\.pages\.dev\/openwrt-25\.12\/\([a-zA-Z0-9_-][a-zA-Z0-9_-]*\/\)\{0,1\}packages\.adb[[:space:]]*$/d
         /^[[:space:]#]*https:\/\/oterea\.github\.io\/sing-box-openwrt-manager\/openwrt-25\.12\/\([a-zA-Z0-9_-][a-zA-Z0-9_-]*\/\)\{0,1\}packages\.adb[[:space:]]*$/d' "$file" > "$tmp"
    cat "$tmp" > "$file"
done
rm -f "/etc/apk/keys/$name.pem"
apk update
echo '已移除管理器和软件源。'
