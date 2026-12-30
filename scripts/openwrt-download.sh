#!/usr/bin/env bash
# SDK and test roots only. Accept the same pinned bytes from either mirror.
set -euo pipefail
file=${1:?}
dest=${2:?}
sha=${3:?}
sources=(https://downloads.openwrt.org https://mirror.sjtu.edu.cn/openwrt)
if [[ ${GITHUB_REF_NAME:-} == core-management ]]; then sources=("${sources[1]}" "${sources[0]}"); fi
for base in "${sources[@]}"; do
  if curl -fsSL --connect-timeout 10 --speed-limit 16384 --speed-time 20 --max-time 240 \
      "$base/releases/25.12.2/targets/x86/64/$file" -o "$dest" &&
      printf '%s  %s\n' "$sha" "$dest" | sha256sum -c -; then
    exit 0
  fi
done
exit 1
