# @tracewayapp/react-native: iOS

The native module `TracewayReactNative`. The JavaScript SDK sends its telemetry itself; this module gives it what only native code has:

- **Session replay** from the wireframe recorder of the [Traceway iOS SDK](https://github.com/tracewayapp/traceway-ios), through its `TracewayReplay` engine. JavaScript names the session, the mode and the moment to upload; the recorder reads the app's windows and posts the clips to `/api/recordings`. Starting `TracewayReplay` starts nothing else of the iOS SDK: no OpenTelemetry providers, no crash handlers, no remote config.
- **Taps**, as the device event `TracewayTap`, while JavaScript listens.
- **Device and app attributes** (`getConstants()`), and a small synchronous key-value store for the SDK's own state (the `UserDefaults` suite `app.traceway.react-native`).

It works on the new architecture (through the legacy-module interop) and on the old one. Autolinking finds the pod (`TracewayReactNative.podspec`); there is nothing to add to `AppDelegate`.

## The iOS SDK is a Swift package

The pod holds only the bridge (`ios/*.swift`, `*.m`, `*.h`). The iOS SDK is a Swift package, and the podspec declares it with React Native's `spm_dependency` (React Native 0.75 and later): `react_native_post_install`, which every React Native and Expo `Podfile` calls, adds the package to the Pods project and its product `Traceway` to this pod's target. Xcode fetches it, with its dependencies (OpenTelemetry Swift, SwiftProtobuf), when it resolves packages.

Pods have to be built as **dynamic frameworks**. React Native links a Swift package into the pod that asked for it; with static libraries (the default) or static frameworks the package's code is not part of what the app links, or is linked twice, and `pod install` warns about it ("this might cause linker errors. Consider using USE_FRAMEWORKS=dynamic").

- A React Native app (its `Podfile` reads the variable):

  ```sh
  USE_FRAMEWORKS=dynamic pod install
  ```

- An Expo app, in `app.json` / `app.config.ts`:

  ```json
  ["expo-build-properties", { "ios": { "useFrameworks": "dynamic" } }]
  ```

The iOS SDK needs Xcode 26.4 or later (Swift 6.3), which its OpenTelemetry dependencies require.

## Which version of the iOS SDK

By default the newest 2.x release from 2.1.0 on (`upToNextMajorVersion`). Two environment variables, read when `pod install` runs, choose another one:

| Variable | Value | Package requirement |
|----------|-------|---------------------|
| `TRACEWAY_IOS_REF` | a branch name | that branch |
| `TRACEWAY_IOS_REF` | a commit, as its 40 hex digits | that revision |
| `TRACEWAY_IOS_URL` | the URL of another remote (a fork, a `file://` URL of a local clone) | the same requirement, from there |

```sh
TRACEWAY_IOS_REF=main USE_FRAMEWORKS=dynamic pod install
```

Run `pod install` again after changing them, and reopen the workspace if Xcode still shows the old package.

## What the recorder sees of React Native

React Native renders into UIKit views, which the SDK's recorder walks. What React Native draws outside UIKit's properties, the iOS SDK reads by class name: a `<Text>` as its string with its fonts and colors, a border drawn as an image as a border, corners that differ, a `boxShadow`, the placeholder of a multiline `<TextInput>`. The SDK's `Docs/Wireframe.md` has the table and what is not recorded.

`testID="traceway-mask"` records a view's layout with its text as `*` and its images as placeholders; `testID="traceway-blank"` records one box in its place. React Native sets a component's `testID` as the `accessibilityIdentifier` of its view, which the SDK reads.

## Privacy manifest

`PrivacyInfo.xcprivacy` declares what the bridge itself uses: `UserDefaults` (reason `CA92.1`), and the data the SDK collects. The iOS SDK has a manifest of its own.
