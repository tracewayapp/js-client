import type { ExpoConfig } from "expo/config";

// Read when the app is built (`expo start`, `expo prebuild`, `expo export`): the values are compiled in.
const env = process.env;

const config: ExpoConfig = {
  name: "Traceway RN Demo",
  slug: "traceway-rn-demo",
  version: "1.0.0",
  orientation: "portrait",
  userInterfaceStyle: "light",
  newArchEnabled: true,
  splash: {
    backgroundColor: "#f6f7f9",
  },
  ios: {
    supportsTablet: true,
    bundleIdentifier: "com.tracewayapp.rndemo",
  },
  android: {
    package: "com.tracewayapp.rndemo",
    edgeToEdgeEnabled: true,
  },
  plugins: [
    [
      "expo-build-properties",
      {
        // A Traceway server of your own on plain HTTP (a workstation, the end-to-end run): release builds refuse
        // cleartext unless told otherwise. An app that only talks to Traceway Cloud needs neither setting.
        android: { usesCleartextTraffic: env.TRACEWAY_ALLOW_HTTP === "1" },
        // The Traceway iOS SDK is a Swift package the SDK's pod depends on, which React Native links only when
        // pods are built as dynamic frameworks (see ios/README.md of @tracewayapp/react-native).
        ios: { useFrameworks: "dynamic" },
      },
    ],
    "./plugins/with-local-traceway",
  ],
  extra: {
    tracewayToken: env.TRACEWAY_TOKEN ?? "",
    // Empty: Traceway Cloud.
    tracewayUrl: env.TRACEWAY_URL ?? "",
    fixtureUrl: env.TRACEWAY_DEMO_FIXTURE_URL ?? "",
    recordAllSessions: env.TRACEWAY_RECORD_ALL === "1",
    e2eRun: env.TRACEWAY_E2E_RUN ?? "",
  },
};

if (env.TRACEWAY_ALLOW_HTTP === "1")
  config.ios = {
    ...config.ios,
    infoPlist: { NSAppTransportSecurity: { NSAllowsArbitraryLoads: true } },
  };

export default config;
