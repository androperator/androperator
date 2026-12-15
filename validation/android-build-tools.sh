#!/usr/bin/env bash
# Print the path to the APK fixture build tools.
set -euo pipefail
sdk=${1:?Usage: android-build-tools.sh /path/to/android-sdk}
while IFS= read -r version; do
    directory="$sdk/build-tools/$version"
    if [[ -x "$directory/d8" && -x "$directory/aapt2" &&
          -x "$directory/zipalign" && -x "$directory/apksigner" ]]; then
        printf '%s\n' "$directory"
        exit 0
    fi
done < <(
    for directory in "$sdk"/build-tools/*; do
        version=${directory##*/}
        if [[ -d "$directory" && $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
            printf '%s\n' "$version"
        fi
    done | sort -t . -k1,1nr -k2,2nr -k3,3nr
)

printf 'Install stable Android SDK Build Tools in %s.\n' "$sdk" >&2
exit 1
