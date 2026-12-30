#!/bin/sh
set -eu
case "$1" in
  x86_64) export GOARCH=amd64 GOAMD64=v1 ;;
  aarch64_generic|aarch64_cortex-a53|aarch64_cortex-a72) export GOARCH=arm64 ;;
  arm_cortex-a7_neon-vfpv4) export GOARCH=arm GOARM=7 ;;
  *) echo "Unsupported OpenWrt architecture: $1" >&2; exit 1 ;;
esac
out=$2
cd "$(dirname "$0")/src"
export GOOS=linux CGO_ENABLED=0 GOWORK=off
go build -trimpath -buildvcs=false -ldflags='-s -w' -o "$out" .
file "$out"
