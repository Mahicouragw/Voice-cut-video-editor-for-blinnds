#!/usr/bin/env bash
set -euo pipefail
log=$(mktemp)
trap 'rm -f "$log"' EXIT
if "$@" 2>&1 | tee "$log"; then exit 0; fi
# Keep useful diagnostics in the check even if artifact/log downloads fail.
detail=$(tail -n 45 "$log" | sed ':a;N;$!ba;s/%/%25/g;s/\r/%0D/g;s/\n/%0A/g')
printf '::error title=Browser export regression::%s\n' "$detail"
exit 1
