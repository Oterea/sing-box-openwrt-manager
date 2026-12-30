#!/usr/bin/env bash
# Use disposable keys for both generations. Never sign a synthetic release
# with the production key or place it under dist/.
set -euo pipefail
temp=${RUNNER_TEMP:?}
apk="$temp/sdk/staging_dir/host/bin/apk"
openssl genrsa -out "$temp/test.key" 2048
openssl pkey -in "$temp/test.key" -pubout > "$temp/test.pem"
for dir in dist/*/; do
  du -b "$dir"*.apk
  bash scripts/sign-feed.sh "$apk" "$temp/test.key" "$dir" "$temp/signed/$(basename "$dir")"
done
bash scripts/sign-feed.sh "$apk" "$temp/test.key" "$temp/next" "$temp/upgrade/x86_64"
TEST_UPGRADE_FEED="$temp/upgrade/x86_64" bash scripts/test-apks.sh "$temp/openwrt" "$temp/signed/x86_64" "$temp/test.pem"
grep -F 'PASS signed paired APK upgrade' "$temp/signed/x86_64/tests.txt"
