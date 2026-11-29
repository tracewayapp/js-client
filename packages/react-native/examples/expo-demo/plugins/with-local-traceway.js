// An Expo config plugin for building this demo against a checkout of the Traceway Android SDK that is not
// published yet. With TRACEWAY_ANDROID_DIR naming the checkout when `expo prebuild` runs, the generated
// android/settings.gradle applies the SDK module's own script for that
// (node_modules/@tracewayapp/react-native/android/traceway-sdk.settings.gradle), which includes the checkout as a
// composite build in place of com.tracewayapp:traceway from Maven Central. The same variable has to be set when
// Gradle runs. Without it this plugin changes nothing.
const path = require("path");
const { withSettingsGradle } = require("expo/config-plugins");

module.exports = function withLocalTraceway(config) {
  if (!process.env.TRACEWAY_ANDROID_DIR) return config;
  return withSettingsGradle(config, (gradle) => {
    if (gradle.modResults.language !== "groovy")
      throw new Error("with-local-traceway: android/settings.gradle is not Groovy");
    const script = path.join(
      path.dirname(require.resolve("@tracewayapp/react-native/package.json")),
      "android",
      "traceway-sdk.settings.gradle",
    );
    const line = `apply from: ${JSON.stringify(script)}`;
    if (!gradle.modResults.contents.includes(line))
      gradle.modResults.contents += `\n// traceway: the Android SDK from a checkout (TRACEWAY_ANDROID_DIR)\n${line}\n`;
    return gradle;
  });
};
