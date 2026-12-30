#!/bin/sh
# Stage the same signed release for both hosts, without re-signing.
set -eu
release=${1:?release directory}
site=${2:?new site directory}
case "${3:?host}" in
    github) base=https://oterea.github.io/sing-box-openwrt-manager ;;
    cloudflare) base=https://sing-box-openwrt-manager.pages.dev ;;
    *) exit 1 ;;
esac
feed="$site/openwrt-25.12"
mkdir -p "$feed"
(cd "$release" && sha256sum -c SHA256SUMS)
for archive in "$release"/*.tar.gz; do
    arch=$(basename "$archive" .tar.gz)
    mkdir -p "$feed/$arch"
    tar -xzf "$archive" -C "$feed/$arch"
    (cd "$feed/$arch" && sha256sum -c SHA256SUMS)
done
cp public-key.pem uninstall.sh "$site/"
for script in feed.sh install.sh; do
    sed "s|^base=.*|base='$base'|" "$script" > "$site/$script"
done
