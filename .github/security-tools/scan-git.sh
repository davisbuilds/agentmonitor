#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 1 || $(uname -sm) != 'Linux x86_64' ]]; then
  echo 'usage: scan-git.sh REPOSITORY (Linux x86_64)' >&2
  exit 2
fi

scratch_dir=$(mktemp -d)
trap 'rm -rf -- "$scratch_dir"' EXIT
archive="$scratch_dir/go1.27.5.linux-amd64.tar.gz"
curl -q --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --tlsv1.2 \
  --connect-timeout 15 --max-time 180 --retry 2 --retry-max-time 240 \
  --output "$archive" "https://go.dev/dl/${archive##*/}"
printf '%s  %s\n' '174b28eaedab04ef98bf14ee72d24122d14f66fcde618c76028b61d9f88fff91' "$archive" \
  | sha256sum --check
tar -xzf "$archive" -C "$scratch_dir"
rm -- "$archive"

export GOENV=off GOWORK=off GOTOOLCHAIN=local GOFLAGS=-modcacherw GOEXPERIMENT=''
export CGO_ENABLED=0 GOOS=linux GOARCH=amd64 GOAMD64=v1
export GOPROXY=https://proxy.golang.org GOSUMDB=sum.golang.org
export GOPRIVATE='' GONOPROXY='' GONOSUMDB=''
export GOROOT="$scratch_dir/go" GOPATH="$scratch_dir/gopath"
export GOCACHE="$scratch_dir/build-cache" GOMODCACHE="$GOPATH/pkg/mod"

module_dir=$(cd -- "$(dirname -- "$0")/gitleaks" && pwd)
scanner="$scratch_dir/gitleaks"
"$GOROOT/bin/go" -C "$module_dir" build -p 2 -mod=readonly -trimpath -buildvcs=false \
  -ldflags '-X=github.com/zricethezav/gitleaks/v8/version.Version=8.30.1-qualified.20261211' \
  -o "$scanner" github.com/zricethezav/gitleaks/v8
"$GOROOT/bin/go" -C "$module_dir" mod verify
printf '%s  %s\n' '4649ec0d7d34bb884c63d85e09b2bbb0291c69e47094019caf0b5113a42ac015' "$scanner" \
  | sha256sum --check
"$scanner" git --redact --no-banner "$1"
