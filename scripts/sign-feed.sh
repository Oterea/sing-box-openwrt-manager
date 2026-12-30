#!/usr/bin/env bash
set -euo pipefail

apk_tool=${1:?pass SDK apk tool}
key=${2:?pass signing key file}
input=${3:?pass unsigned artifact directory}
feed=${4:?pass feed directory}
spec=${5:-'${name}-${version}.apk'}
mkdir -p "$feed"
cp "$input"/*.apk "$feed/"
cd "$feed"

arch=$(basename "$feed")
arch_count=0
for package in ./*.apk; do
  "$apk_tool" --allow-untrusted adbsign --reset-signatures --sign-key "$key" "$package"
  expected=$arch
  if [[ $package == ./luci-* ]]; then expected=noarch; fi
  "$apk_tool" adbdump "$package" | grep -Fx "  arch: $expected"
  arch_count=$((arch_count + 1))
done
test "$arch_count" -eq 2
"$apk_tool" mkndx --allow-untrusted --sign-key "$key" --pkgname-spec "$spec" \
  --output packages.adb ./*.apk
sha256sum ./*.apk packages.adb > SHA256SUMS
