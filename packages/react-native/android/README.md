# @tracewayapp/react-native: Android

The native module `TracewayReactNative`. The JavaScript SDK sends its telemetry itself; this module gives it what only native code has:

- **Session replay** from the wireframe recorder of the [Traceway Android SDK](https://github.com/tracewayapp/traceway-android) (`com.tracewayapp:traceway`), through its `TracewayReplay` engine. JavaScript names the session, the mode and the moment to upload; the recorder reads the app's windows and posts the clips to `/api/recordings`.
- **Taps**, as the device event `TracewayTap`, while JavaScript listens.
- **Device and app attributes** (`getConstants()`), and a small synchronous key-value store for the SDK's own state (`SharedPreferences` file `traceway_react_native`).

It needs React Native 0.76 or later and works on the new architecture (through the legacy-module interop) and on the old one. Autolinking finds it: there is nothing to add to `MainApplication` or `settings.gradle`.

## What the recorder sees of React Native

React Native renders into Android views, which the SDK's recorder walks. Where a view hides what it shows behind a class of React Native's own, `ReactNativeViewDescriber` tells the recorder (the SDK's `TracewayViewDescriber` hook):

| React Native | Recorded as |
|--------------|-------------|
| `<View>` | `backgroundColor`, `borderRadius` (per corner, percentages), `borderWidth` and `borderColor` (per edge) and `overflow: 'hidden'` as a box with those, read from React Native's `BackgroundStyleApplicator` on every frame |
| `<Text>` | its text with size, color and line height; bold, italic and font weights from React Native's style span |
| `<Image>` | its bitmap where `resizeMode` draws it, when the replay image policy allows pictures; a placeholder otherwise. An image with `tintColor` of 64 dp or less is its shape in that color |
| `<TextInput>`, `<ScrollView>`, `<Switch>`, `<Modal>` | as the Android views they are (typed text is masked unless `replay.maskAllInputs` is off) |

Not recorded: gradients (`experimental_backgroundImage`), `boxShadow`, `outline`, dashed and dotted border styles (drawn solid), animated images, images with `tintColor` over 64 dp (placeholders).

### Masks

`nativeID="traceway-mask"` records a view and everything inside it with its layout kept, its text as `*` and its images as placeholders; `nativeID="traceway-blank"` records one box in its place.

```jsx
<View nativeID="traceway-mask">
  <Text>{cardNumber}</Text>
</View>
```

`testID="traceway-mask"` and `testID="traceway-blank"` work too, on the view that carries them: React Native sets a view's `testID` as its Android tag, which the SDK reads (`BaseViewManager.setTestId`, the same from 0.76 to 0.88). Use them on a `<Text>`, an `<Image>` or a `<TextInput>`. On a `<View>` that wraps other components they are not enough on the new architecture: a view with only a `testID` is created, but its children are mounted beside it, not inside it (view flattening), so the mask would not cover them. A `nativeID` makes React Native keep the children inside (as do `collapsable={false}`, `overflow: 'hidden'` and a few other props), which is why it is the marker for containers.

## One file the app has to leave out

The SDK's OpenTelemetry jars (`opentelemetry-exporter-common`) and `org.jspecify:jspecify`, which React Native's own dependencies bring, both carry `META-INF/versions/9/OSGI-INF/MANIFEST.MF`, and the Android Gradle plugin refuses to package two files of one path (`:app:mergeReleaseJavaResource`: "2 files found with path …"). It is OSGi metadata no Android app reads. A library cannot leave it out for the app, so the app does, in `android/app/build.gradle`:

```groovy
android {
    packaging { resources { excludes += "META-INF/versions/9/OSGI-INF/MANIFEST.MF" } }
}
```

An Expo app gets this from the package's config plugin (`"plugins": ["@tracewayapp/react-native"]`), which writes `android.packagingOptions.excludes` to `gradle.properties`.

## Building against an SDK checkout

`android/build.gradle` depends on `com.tracewayapp:traceway:2.1.0`. To build with a checkout of `traceway-android` instead (a version that is not on Maven Central yet, or to change both at once), add one line to the app's `android/settings.gradle`, after its `pluginManagement { ... }` block:

```groovy
apply from: "../node_modules/@tracewayapp/react-native/android/traceway-sdk.settings.gradle"
```

and name the checkout in `android/gradle.properties` (or with `-PtracewayAndroidDir=...`, or the environment variable `TRACEWAY_ANDROID_DIR`):

```properties
tracewayAndroidDir=/path/to/traceway-android
```

Without the property and the variable the script does nothing. With one, it includes the checkout as a composite build and substitutes its `:traceway` project for `com.tracewayapp:traceway` in every project of the app:

```groovy
includeBuild("/path/to/traceway-android") {
    dependencySubstitution {
        substitute module("com.tracewayapp:traceway") using project(":traceway")
    }
}
```

The Android Gradle plugin refuses two versions of itself in one build, so the checkout is built with the app's version instead of its own (8.7.3). The script takes that version from `tracewayAgpVersion` in `gradle.properties` (or `TRACEWAY_AGP_VERSION`), else from the version catalog of React Native's Gradle plugin (`node_modules/@react-native/gradle-plugin/gradle/libs.versions.toml`, looked for up to three directories above `android/`), and hands it to the checkout's `settings.gradle.kts`. When neither is there, set it:

```properties
tracewayAgpVersion=8.11.0
```

In a monorepo where `node_modules` is not next to `android/`, give `apply from:` the path of this directory. An app whose `android/` directory is generated (`expo prebuild`) needs the line and the properties added again after it is regenerated.

## Tests

`src/test` holds Robolectric tests that build React Native's real views (`ReactViewGroup`, `ReactTextView`, `PreparedLayoutTextView`, `ReactImageView`), style them through `ReactViewManager`, and check what the describer answers and what the recorder uploads for them. They are written against React Native 0.81.5 (they make `PreparedLayoutTextView`, which 0.80 added) and run in a Gradle build that includes this module:

```sh
./gradlew :tracewayapp_react-native:testDebugUnitTest
```
