#!/usr/bin/env bash
set -euo pipefail
source_dir=$(cd "$(dirname "$0")" && pwd)
sdk=${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}}
build_tools=$(bash "$source_dir/../android-build-tools.sh" "$sdk")
build=$(mktemp -d)
trap 'rm -rf "$build"' EXIT
bash "$source_dir/fixture/build.sh" "$build/fixture.apk"
"$build_tools/apksigner" verify "$build/fixture.apk"
