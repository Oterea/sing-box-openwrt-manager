#!/usr/bin/env bash
# Run inside the test mount namespace, before installing any packages.
set -euo pipefail
root=${1:?pass the disposable OpenWrt root}
official=https://downloads.openwrt.org
mirror=https://mirror.sjtu.edu.cn/openwrt
sources=("$official" "$mirror")
if [[ ${2:-} == true ]]; then sources=("$mirror" "$official"); fi

# Change only the OpenWrt base URL. Keep release paths, signing keys and
# unrelated feeds intact, and leave apk add on the source that succeeded.
for base in "${sources[@]}"; do
  for list in "$root"/etc/apk/repositories.d/*.list; do
    sed -E "s#(^|[[:space:]])https://(downloads[.]openwrt[.]org|mirror[.]sjtu[.]edu[.]cn/openwrt)/#\\1$base/#" \
      "$list" > "$list.new"
    mv "$list.new" "$list"
  done
  for attempt in 1 2; do
    echo "apk update: $base (attempt $attempt/2)"
    if timeout -k 5s 90s chroot "$root" /bin/sh -ec 'mkdir -p /var/lock; exec apk update'; then
      exit 0
    else
      echo "apk update failed on $base (exit $?)" >&2
    fi
    if [[ $attempt == 1 ]]; then sleep 3; fi
  done
done
echo "OpenWrt indexes unavailable from both sources" >&2
exit 1
