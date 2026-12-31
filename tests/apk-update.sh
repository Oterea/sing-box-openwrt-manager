#!/usr/bin/env bash
# Exercise source selection without a network connection or root privileges.
set -euo pipefail
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
export PATH="$work:$PATH"
repos="$work/etc/apk/repositories.d"
mkdir -p "$repos"
cat > "$work/timeout" <<'MOCK'
#!/usr/bin/env bash
set -eu
[[ $4 == chroot && $8 == *'exec apk update' ]]
cd "$5"
head -n 1 etc/apk/repositories.d/distfeeds.list >> attempts
[[ $(wc -l < attempts) -ge $SUCCESS_AT ]]
MOCK
printf '#!/bin/sh\nexit 0\n' > "$work/sleep"
chmod +x "$work/timeout" "$work/sleep"

official=https://downloads.openwrt.org
mirror=https://mirror.sjtu.edu.cn/openwrt
path=/releases/25.12.2/packages/x86_64/telephony/packages.adb
check_update() {
  local ci=$1 success=$2 expected=$3 status=0 first=$4 last=$5
  : > "$work/attempts"
  echo "$official$path" > "$repos/distfeeds.list"
  echo 'https://example.org/packages.adb' > "$repos/customfeeds.list"
  SUCCESS_AT="$success" bash scripts/update-test-indexes.sh "$work" "$ci" > "$work/log" 2>&1 || status=$?
  [[ $status == "$expected" && $(wc -l < "$work/attempts") -eq $((success > 4 ? 4 : success)) ]]
  [[ $(head -n 1 "$work/attempts") == "$first$path" ]]
  [[ $(tail -n 1 "$work/attempts") == "$last$path" ]]
  [[ $(cat "$repos/distfeeds.list") == "$last$path" ]]
  [[ $(cat "$repos/customfeeds.list") == 'https://example.org/packages.adb' ]]
}
check_update true 1 0 "$mirror" "$mirror"
check_update true 2 0 "$mirror" "$mirror"
check_update true 3 0 "$mirror" "$official"
check_update true 4 0 "$mirror" "$official"
check_update true 5 1 "$mirror" "$official"
check_update false 3 0 "$official" "$mirror"
echo 'PASS apk update retries, mirror fallback and failure propagation'
