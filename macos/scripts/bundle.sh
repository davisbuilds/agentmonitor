#!/usr/bin/env bash
# Builds the AgentMonitor macOS menu bar app as a standalone .app bundle.
# Usage: macos/scripts/bundle.sh [--install [dir]] [--open] [--print-version]
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
MACOS_DIR="$(cd -- "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd -- "${MACOS_DIR}/.." && pwd)"
PACKAGE_JSON="${AGENTMONITOR_PACKAGE_JSON:-${REPO_ROOT}/package.json}"
DIST_DIR="${MACOS_DIR}/dist"
APP_NAME="AgentMonitor.app"
APP_BUNDLE="${DIST_DIR}/${APP_NAME}"
EXECUTABLE_NAME="AgentMonitorBar"

INSTALL=0
INSTALL_DIR="${HOME}/Applications"
OPEN_APP=0
PRINT_VERSION=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --install)
      INSTALL=1
      if [[ $# -gt 1 && "$2" != --* ]]; then
        INSTALL_DIR="$2"
        shift
      fi
      ;;
    --open)
      OPEN_APP=1
      ;;
    --print-version)
      PRINT_VERSION=1
      ;;
    -h|--help)
      echo "Usage: macos/scripts/bundle.sh [--install [dir]] [--open] [--print-version]"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 2
      ;;
  esac
  shift
done

APP_VERSION="$(python3 - "${PACKAGE_JSON}" <<'PY'
import json, re, sys

with open(sys.argv[1], encoding="utf-8") as fh:
    version = json.load(fh).get("version")

pattern = (
    r"^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)"
    r"(?:-(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)"
    r"(?:\.(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*)?"
    r"(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$"
)
if not isinstance(version, str) or not re.match(pattern, version):
    sys.stderr.write(f"Invalid or missing SemVer version in {sys.argv[1]}\n")
    sys.exit(1)
print(version)
PY
)"
APP_CORE_VERSION="${APP_VERSION%%[-+]*}"

if [[ "${PRINT_VERSION}" -eq 1 ]]; then
  echo "${APP_VERSION}"
  exit 0
fi

cd "${MACOS_DIR}"
swift build -c release --product "${EXECUTABLE_NAME}"
BIN_DIR="$(swift build -c release --show-bin-path)"
BIN_PATH="${BIN_DIR}/${EXECUTABLE_NAME}"

if [[ ! -x "${BIN_PATH}" ]]; then
  echo "Expected built binary at ${BIN_PATH}" >&2
  exit 1
fi

rm -rf "${APP_BUNDLE}"
mkdir -p "${APP_BUNDLE}/Contents/MacOS" "${APP_BUNDLE}/Contents/Resources"
cp "${BIN_PATH}" "${APP_BUNDLE}/Contents/MacOS/${EXECUTABLE_NAME}"

cat > "${APP_BUNDLE}/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>AgentMonitor</string>
  <key>CFBundleExecutable</key>
  <string>AgentMonitorBar</string>
  <key>CFBundleIdentifier</key>
  <string>com.agentmonitor.menubar</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>AgentMonitor</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${APP_VERSION}</string>
  <key>CFBundleVersion</key>
  <string>${APP_CORE_VERSION}</string>
  <key>LSMinimumSystemVersion</key>
  <string>15.0</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
</dict>
</plist>
PLIST

if command -v codesign >/dev/null 2>&1; then
  codesign --force --deep --sign - "${APP_BUNDLE}" >/dev/null
fi

TARGET_APP="${APP_BUNDLE}"
if [[ "${INSTALL}" -eq 1 ]]; then
  mkdir -p "${INSTALL_DIR}"
  TARGET_APP="${INSTALL_DIR}/${APP_NAME}"
  rm -rf "${TARGET_APP}"
  cp -R "${APP_BUNDLE}" "${TARGET_APP}"
fi

echo "Built ${TARGET_APP}"

if [[ "${OPEN_APP}" -eq 1 ]]; then
  open "${TARGET_APP}"
fi
