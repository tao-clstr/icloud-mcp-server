#!/bin/sh
# Build the Swift helper in release mode, ad-hoc sign it and copy it to bin/.
# HELPER_SCRATCH overrides the SwiftPM scratch path (lets parallel builds avoid each other).
# The Info.plist is embedded via a linker flag with a path relative to the package directory (helper/).
set -eu
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
SCRATCH="${HELPER_SCRATCH:-$ROOT/helper/.build}"
swift build -c release --package-path helper --scratch-path "$SCRATCH"
BIN_DIR="$(swift build -c release --package-path helper --scratch-path "$SCRATCH" --show-bin-path)"
BIN_SRC="$BIN_DIR/apple-mcp-helper"
mkdir -p "$ROOT/bin"
cp "$BIN_SRC" "$ROOT/bin/apple-mcp-helper"
codesign --force -s - --entitlements "$ROOT/helper/entitlements.plist" "$ROOT/bin/apple-mcp-helper"
# The default dev build directory is searched before bin/: keep it in step so a stale build never shadows this one.
DEV_BIN="$ROOT/helper/.build/release/apple-mcp-helper"
if [ -f "$DEV_BIN" ] && [ "$DEV_BIN" != "$BIN_SRC" ]; then cp "$ROOT/bin/apple-mcp-helper" "$DEV_BIN"; fi
echo "Built $ROOT/bin/apple-mcp-helper"
