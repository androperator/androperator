#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
sdk=${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}}
build=$(mktemp -d)
trap 'rm -rf "$build"' EXIT
javac --release 8 -cp "$sdk/platforms/android-36/android.jar" -d "$build" "$root/apps/session-bootstrap/SessionBootstrap.java"
(cd "$build" && "$sdk/build-tools/36.0.0/d8" --release --min-api 26 --lib "$sdk/platforms/android-36/android.jar" --output "$build" androperator/session/*.class)
cp "$build/classes.dex" "$root/apps/node/session-bootstrap/classes.dex"
node - "$root" <<'JS'
const fs = require('node:fs'), crypto = require('node:crypto');
const root = process.argv[2], dir = root + '/apps/node/session-bootstrap/';
const digest = path => crypto.createHash('sha256').update(fs.readFileSync(path)).digest('hex');
fs.writeFileSync(dir + 'manifest.json', JSON.stringify({ protocol: 1, sha256: digest(dir + 'classes.dex'),
  sourceSha256: digest(root + '/apps/session-bootstrap/SessionBootstrap.java') }, null, 2) + '\n');
JS
