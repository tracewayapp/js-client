// The Expo config plugin of @tracewayapp/react-native: `"plugins": ["@tracewayapp/react-native"]` in app.json.
// It sets the two build settings the native module needs, which a React Native app without Expo sets by hand
// (README, "Installation"):
//
// - iOS: pods are built as dynamic frameworks. The Traceway iOS SDK is a Swift package the module's pod depends
//   on, and React Native links a Swift package into a pod only then. A `useFrameworks` the app already chose
//   (expo-build-properties) is left as it is.
// - Android: one file is left out of the app's Java resources. The OpenTelemetry jars the Traceway Android SDK
//   depends on and `org.jspecify:jspecify`, which React Native's own dependencies bring, each carry
//   META-INF/versions/9/OSGI-INF/MANIFEST.MF, and the Android Gradle plugin refuses to package two. It is OSGi
//   metadata no Android app reads.
// Expo is the app's dependency, not this package's: found from the app (the directory the Expo CLI runs in) as
// well as from here, so a linked or hoisted copy of this package finds it too.
const { createRunOncePlugin, withGradleProperties, withPodfileProperties } = require(
  require.resolve("expo/config-plugins", { paths: [process.cwd(), __dirname] }),
);

const DUPLICATE_MANIFEST = "META-INF/versions/9/OSGI-INF/MANIFEST.MF";
const EXCLUDES = "android.packagingOptions.excludes";

function withTracewayAndroid(config) {
  return withGradleProperties(config, (gradle) => {
    const existing = gradle.modResults.find((item) => item.type === "property" && item.key === EXCLUDES);
    if (!existing) {
      gradle.modResults.push({ type: "property", key: EXCLUDES, value: DUPLICATE_MANIFEST });
    } else {
      const values = String(existing.value ?? "")
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean);
      if (!values.includes(DUPLICATE_MANIFEST)) existing.value = [...values, DUPLICATE_MANIFEST].join(",");
    }
    return gradle;
  });
}

function withTracewayIos(config) {
  return withPodfileProperties(config, (podfile) => {
    if (!podfile.modResults["ios.useFrameworks"]) podfile.modResults["ios.useFrameworks"] = "dynamic";
    return podfile;
  });
}

function withTraceway(config) {
  return withTracewayIos(withTracewayAndroid(config));
}

module.exports = createRunOncePlugin(withTraceway, "@tracewayapp/react-native");
