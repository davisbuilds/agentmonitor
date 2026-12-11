#!/usr/bin/env bash
set -euo pipefail
[[ "$(uname -s)" == Linux && "$(uname -m)" == x86_64 ]] || { echo 'Expected Linux x64 hosted runner' >&2; exit 1; }
: "${RUNNER_TEMP:?RUNNER_TEMP is required}"
: "${GITHUB_ENV:?GITHUB_ENV is required}"
version=159.0.8154.59
digest=90a50ae501264dcba9ebacf3986475a8ca4fc42c455d06e431da85bea4cca423
destination=$(mktemp -d "$RUNNER_TEMP/chrome-for-testing.XXXXXX")
trap 'rm -rf -- "$destination"' EXIT
archive="$destination/chrome-linux64.zip"
curl -q --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --tlsv1.2 \
  --connect-timeout 15 --max-time 180 --output "$archive" \
  "https://storage.googleapis.com/chrome-for-testing-public/$version/linux64/chrome-linux64.zip"
if ! printf '%s  %s\n' "$digest" "$archive" | shasum -a 256 --check --status; then
  echo "Chrome for Testing $version archive failed SHA-256 verification" >&2
  exit 1
fi
unzip -q "$archive" -d "$destination"
browser="$destination/chrome-linux64/chrome"
[[ -f "$browser" && -x "$browser" ]] || { echo 'Chrome executable missing from archive' >&2; exit 1; }
rm -- "$archive"
"$browser" --version
printf 'CHROME_FOR_TESTING_DIR=%s\nPLAYWRIGHT_CHROME_EXECUTABLE_PATH=%s\n' "$destination" "$browser" >> "$GITHUB_ENV"
trap - EXIT
