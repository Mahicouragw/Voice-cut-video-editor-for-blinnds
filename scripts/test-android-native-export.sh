#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
# The emulator action starts a new shell for each script line. Keep cwd,
# error handling and Gradle inside a single invocation.
adb uninstall com.mahicouragw.voicecut_studio
assets=flutter_app/android/app/src/androidTest/assets
mkdir -p "$assets"
cp tests/fixtures/merge-demux-clip1.mp4 "$assets/native-codec-source.mp4"
cd flutter_app/android
./gradlew :app:connectedDebugAndroidTest
