#!/bin/bash
set -eu
cd "$(dirname "$0")"
exec /bin/bash frontend/src-tauri/scripts/install-mac.sh --repair-live
