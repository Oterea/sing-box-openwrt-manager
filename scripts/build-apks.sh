#!/usr/bin/env bash
set -euo pipefail

source_dir=$(cd "$(dirname "$0")/.." && pwd)
sdk_dir=${1:?pass an SDK working directory}
output_dir=${2:?pass an output directory}
sdk_file=openwrt-sdk-25.12.2-x86-64_gcc-14.3.0_musl.Linux-x86_64.tar.zst
package=sing-box-openwrt-manager

mkdir -p "$sdk_dir" "$output_dir"
curl -fsSL --retry 4 "https://downloads.openwrt.org/releases/25.12.2/targets/x86/64/$sdk_file" -o "$sdk_dir/$sdk_file"
(
  cd "$sdk_dir"
  printf '%s  %s\n' 4abb32a6dd05f80c24fc1a487a94b1f5f0a5d4cd560ff3dd8c1bf77793a2d5dc "$sdk_file" | sha256sum -c -
  tar --strip-components=1 -xf "$sdk_file"
)
cd "$sdk_dir"

# The SDK records the matching LuCI revision. The service is pure Go,
# so the same host SDK can package each independently cross-compiled ELF.
luci_revision=$(sed -n 's/^src-git luci .*\^\([0-9a-f]\{40\}\)$/\1/p' feeds.conf.default)
test -n "$luci_revision"
mkdir -p feeds/luci local-tools tmp
curl -fsSL --retry 4 "https://codeload.github.com/openwrt/luci/tar.gz/$luci_revision" -o luci.tar.gz
tar --strip-components=1 -xf luci.tar.gz -C feeds/luci
cc feeds/luci/modules/luci-base/src/jsmin.c -o local-tools/jsmin
cp -R "$source_dir/$package" "$source_dir/luci-app-$package" package/

printf '%s\n' \
  "CONFIG_PACKAGE_$package=m" "CONFIG_PACKAGE_luci-app-$package=m" \
  '# CONFIG_ALL is not set' '# CONFIG_SIGNED_PACKAGES is not set' \
  'CONFIG_NO_STRIP=y' 'CONFIG_LUCI_JSMIN=y' > .config
make defconfig
grep -Fx 'CONFIG_TARGET_BOARD="x86"' .config
grep -Fx 'CONFIG_TARGET_SUBTARGET="64"' .config
grep -Fx 'CONFIG_USE_APK=y' .config
grep -Fx "CONFIG_PACKAGE_$package=m" .config
grep -Fx "CONFIG_PACKAGE_luci-app-$package=m" .config

export TOPDIR="$PWD" PATH="$PWD/local-tools:$PWD/staging_dir/host/bin:$PATH"
apk_tool="$PWD/staging_dir/host/bin/apk"
version=$(sed -n 's/^PKG_VERSION:=//p' "package/$package/Makefile")
release=$(sed -n 's/^PKG_RELEASE:=//p' "package/$package/Makefile")
: >"$output_dir/metadata.txt"

# Compile with the host Go toolchain. No target libc or SDK linker is used.
export GOCACHE="$sdk_dir/go-cache"
for arch in x86_64 aarch64_cortex-a53 aarch64_generic aarch64_cortex-a72 arm_cortex-a7_neon-vfpv4; do
  dest="$output_dir/$arch"
  mkdir -p "$dest"
  for name in "$package" "luci-app-$package"; do
    filename="$name-$version-r$release.apk"
    expected="$arch"
    if [[ "$name" == luci-* ]]; then
      expected=noarch
      if [[ "$arch" != x86_64 ]]; then
        cp "$output_dir/x86_64/$filename" "$dest/"
        continue
      fi
    fi
    make -C "package/$name" SBM_ARCH="$arch" clean compile V=s
    mapfile -t matches < <(find bin -type f -name "$filename")
    test "${#matches[@]}" -eq 1
    "$apk_tool" adbdump "${matches[0]}" >"$output_dir/$name.metadata"
    grep -Fx "  arch: $expected" "$output_dir/$name.metadata"
    grep -Fx "  name: $name" "$output_dir/$name.metadata"
    grep -Fx "  version: $version-r$release" "$output_dir/$name.metadata"
    cat "$output_dir/$name.metadata" >>"$output_dir/metadata.txt"
    rm "$output_dir/$name.metadata"
    mv "${matches[0]}" "$dest/"
  done
  (cd "$dest" && sha256sum ./*.apk > SHA256SUMS)
done

# Build a synthetic next revision only in the disposable CI SDK. Keep both
# packages out of dist and away from the release signing workflow.
if [[ -n ${TEST_UPGRADE_DIR:-} ]]; then
  next=$((release + 1))
  mkdir -p "$TEST_UPGRADE_DIR"
  for name in "$package" "luci-app-$package"; do
    sed -i "s/^PKG_RELEASE:=.*/PKG_RELEASE:=$next/" "package/$name/Makefile"
    make -C "package/$name" SBM_ARCH=x86_64 clean compile V=s
    mapfile -t matches < <(find bin -type f -name "$name-$version-r$next.apk")
    test "${#matches[@]}" -eq 1
    mv "${matches[0]}" "$TEST_UPGRADE_DIR/"
  done
fi
