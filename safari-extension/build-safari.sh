#!/bin/bash
# build-safari.sh — Copies shared source files into the Safari extension Resources folder
# and prepares the extension for Xcode conversion.
#
# Usage:
#   cd bbo-timer/safari-extension
#   ./build-safari.sh
#
# After running this script:
#   xcrun safari-web-extension-converter "BBO Timer/BBO Timer Extension/Resources" \
#       --project-location "BBO Timer" --app-name "BBO Timer"

set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
RESOURCES="$SCRIPT_DIR/BBO Timer/BBO Timer Extension/Resources"

echo "Copying shared source files into Safari Resources..."

# Core logic (reused verbatim)
cp "$SCRIPT_DIR/../src/core/timer-engine.js"     "$RESOURCES/timer-engine.js"
cp "$SCRIPT_DIR/../src/ui/overlay.js"             "$RESOURCES/overlay.js"
cp "$SCRIPT_DIR/../src/ui/overlay.css"            "$RESOURCES/overlay.css"
cp "$SCRIPT_DIR/../src/content/bbo-observer.js"   "$RESOURCES/bbo-observer.js"
cp "$SCRIPT_DIR/../src/content/content-main.js"   "$RESOURCES/content-main.js"

# Icons
mkdir -p "$RESOURCES/icons"
cp "$SCRIPT_DIR/../icons/"*.png "$RESOURCES/icons/"

echo "Done. Resources ready at: $RESOURCES"
echo ""
echo "To create the Xcode project, run:"
echo "  xcrun safari-web-extension-converter \"$RESOURCES\" --project-location \"$SCRIPT_DIR/BBO Timer\" --app-name \"BBO Timer\""
