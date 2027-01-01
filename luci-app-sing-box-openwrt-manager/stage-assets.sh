#!/bin/sh
# Only rewrite the SDK staging copy. Dots in LuCI module names separate directories.
set -eu
cd "${1:?missing staging directory}"
name=sing-box-openwrt-manager
release=v$(printf '%s' "${2:?missing package version}" | tr -c 'a-zA-Z0-9_' '_')
resources=htdocs/luci-static/resources
views=$resources/view/$name
assets=$resources/$name/$release
mkdir -p "$views/$release" "$assets"
mv "$views"/*.js "$views/$release/"
mv "$resources/$name/style.css" "$resources/$name/switch-3x.png" "$assets/"
mv "$resources/tools/$name.js" "$assets/common.js"
sed -i "s|require tools\.$name as wb|require $name.$release.common as wb|" "$views/$release"/*.js
sed -i "s|require view\.$name\.|require view.$name.$release.|g; s|$name/style.css|$name/$release/style.css|" "$views/$release/app.js"
sed -i "s|\"path\": \"$name/|\"path\": \"$name/$release/|" "root/usr/share/luci/menu.d/luci-app-$name.json"
