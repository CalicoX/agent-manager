#!/bin/bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
bash "$ROOT_DIR/scripts/build-app.sh"
bash "$ROOT_DIR/scripts/replace-app.sh"
