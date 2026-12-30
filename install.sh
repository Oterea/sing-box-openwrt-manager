#!/bin/sh
set -eu

base='https://sing-box-openwrt-manager.pages.dev'
name=sing-box-openwrt-manager
tmp=$(mktemp /tmp/manager-feed.XXXXXX)
trap 'rm -f "$tmp"' EXIT
wget -q -O "$tmp" "$base/feed.sh"
sh "$tmp"
apk add "$name" "luci-app-$name"
