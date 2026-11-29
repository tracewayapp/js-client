#!/usr/bin/env bash
# Makes the app the run installs: a copy of the demo outside the workspace, with the SDK installed from packed
# tarballs, as an app installs it from npm. So the run also checks what the package publishes (its `files`, the
# native directories, autolinking).
#
#   prepare-app.sh <js-client checkout> <tarball dir> <app dir>
set -euo pipefail

REPO=$(cd "$1" && pwd)
TARBALLS=$(cd "$2" && pwd)
APP=$3

mkdir -p "$APP"
cp -R "$REPO/packages/react-native/examples/expo-demo/." "$APP/"
rm -rf "$APP/node_modules" "$APP/android" "$APP/ios" "$APP/.expo" "$APP/dist" "$APP/package-lock.json"
# The demo's Metro config points at the workspace; a stand-alone app uses Expo's default.
rm -f "$APP/metro.config.js"

node - "$APP/package.json" "$TARBALLS" <<'NODE'
const fs = require("fs"), path = require("path");
const [file, dir] = process.argv.slice(2);
const pkg = JSON.parse(fs.readFileSync(file, "utf8"));
const tarball = (name) => {
  const found = fs.readdirSync(dir).find((f) => f.startsWith(`tracewayapp-${name}-`) && f.endsWith(".tgz"));
  if (!found) throw new Error(`no tarball of @tracewayapp/${name} in ${dir}`);
  return `file:${path.join(dir, found)}`;
};
for (const name of ["core", "opamp", "react-native"]) pkg.dependencies[`@tracewayapp/${name}`] = tarball(name);
fs.writeFileSync(file, JSON.stringify(pkg, null, 2) + "\n");
NODE

(cd "$APP" && npm install --no-audit --no-fund)
test -f "$APP/node_modules/@tracewayapp/react-native/android/build.gradle" || { echo "the package has no android/ directory"; exit 1; }
test -f "$APP/node_modules/@tracewayapp/react-native/TracewayReactNative.podspec" || { echo "the package has no podspec"; exit 1; }
test -f "$APP/node_modules/@tracewayapp/react-native/ios/TracewayReactNative.swift" || { echo "the package has no ios/ module"; exit 1; }
echo "app prepared in $APP"
