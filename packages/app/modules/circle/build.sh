#!/bin/sh
# Builds the Rust part of this module, before `pod install`. It is not in git.
set -e
cd "$(dirname "$0")"
OUT="$PWD/ios/CircleRust.xcframework"
[ "$(uname)" = Darwin ] || exit 0
if ! command -v cargo >/dev/null; then
  # Expo's build machines have none.
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal
  . "$HOME/.cargo/env"
fi
cd ../../../server
rustup target add aarch64-apple-ios aarch64-apple-ios-sim
export IPHONEOS_DEPLOYMENT_TARGET=16.4
cargo build --locked --release -p circle-phone --lib --target aarch64-apple-ios --target aarch64-apple-ios-sim
rm -rf "$OUT"
xcodebuild -create-xcframework \
  -library target/aarch64-apple-ios/release/libcircle_phone.a \
  -library target/aarch64-apple-ios-sim/release/libcircle_phone.a \
  -output "$OUT"
