#!/usr/bin/env bash
# Read real wrtbox indexes without installing any downloaded package.
set -euo pipefail
work=${RUNNER_TEMP:?}/index-test
mkdir -p "$work/root"
(cd sing-box-openwrt-manager/src && CGO_ENABLED=0 go build -o "$work/manager" .)
cd "$work"
curl -fsSL --max-time 60 --retry 2 https://downloads.openwrt.org/releases/25.12.2/targets/x86/64/openwrt-25.12.2-x86-64-rootfs.tar.gz -o root.tar.gz
echo "ddde721eb454c43b2a7494649e7342d718c4cb56bbbb59b42b0c728f1200decb  root.tar.gz" | sha256sum -c -
sudo tar -xzf root.tar.gz -C root
sudo cp --remove-destination -L /etc/resolv.conf root/etc/resolv.conf
sudo cp manager root/tmp/
sudo unshare --mount --pid --fork -- bash -ec '
  cd root
  mount -t proc proc proc
  mount --rbind /dev dev
  exec chroot . /bin/sh -es
' <<'RUNTIME'
apk --version
apk fetch --help || :
apk verify --help || :
apk mkpkg --help || :
mkdir -p /var/lock
/tmp/manager core-info
for channel in stable beta michongs; do
  /tmp/manager core-save "$channel-direct"
  /tmp/manager core-info
done
RUNTIME
