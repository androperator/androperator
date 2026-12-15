#!/usr/bin/env bash
# Print the path to the APK fixture build tools.
set -euo pipefail
sdk=${1:?Usage: android-build-tools.sh /path/to/android-sdk}
directories=("$sdk/build-tools/35.0.0")
while IFS= read -r version; do
    directories+=("$sdk/build-tools/$version")
done < <(
    for directory in "$sdk"/build-tools/*; do
        version=${directory##*/}
        if [[ -d "$directory" && $version =~ ^([0-9]+)\.[0-9]+\.[0-9]+$ ]] &&
            (( BASH_REMATCH[1] >= 35 )); then
            printf '%s\n' "$version"
        fi
    done | sort -t . -k1,1nr -k2,2nr -k3,3nr
)

for directory in "${directories[@]}"; do
    if [[ -x "$directory/d8" && -x "$directory/aapt2" &&
          -x "$directory/zipalign" && -x "$directory/apksigner" ]]; then
        printf '%s\n' "$directory"
        exit 0
    fi
done

printf 'Install Android SDK Build Tools 35.0.0 or newer in %s.\n' "$sdk" >&2
exit 1
