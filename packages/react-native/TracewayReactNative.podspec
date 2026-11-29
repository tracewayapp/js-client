require "json"

package = JSON.parse(File.read(File.join(__dir__, "package.json")))
repository = package.dig("repository", "url").to_s.sub(/\Agit\+/, "")

# The Traceway iOS SDK, a Swift package the session replay comes from
# (`TracewayReplay`). By default the newest 2.x release from 2.1.0 on. Read
# when `pod install` runs:
#   TRACEWAY_IOS_REF  a branch name, or a commit as its 40 hex digits
#   TRACEWAY_IOS_URL  another remote of the SDK (a fork, a file:// URL of a checkout)
traceway_ios_url = ENV["TRACEWAY_IOS_URL"].to_s.strip
traceway_ios_url = "https://github.com/tracewayapp/traceway-ios.git" if traceway_ios_url.empty?
traceway_ios_ref = ENV["TRACEWAY_IOS_REF"].to_s.strip
traceway_ios_requirement =
  if traceway_ios_ref.empty?
    { kind: "upToNextMajorVersion", minimumVersion: "2.1.0" }
  elsif traceway_ios_ref.match?(/\A\h{40}\z/)
    { kind: "revision", revision: traceway_ios_ref.downcase }
  else
    { kind: "branch", branch: traceway_ios_ref }
  end

# The pod of @tracewayapp/react-native: the native module `TracewayReactNative`
# (ios/), a bridge between the JavaScript SDK and the Traceway iOS SDK.
Pod::Spec.new do |s|
  s.name         = "TracewayReactNative"
  s.version      = package["version"]
  s.summary      = package["description"]
  s.homepage     = package["homepage"] || repository.sub(/\.git\z/, "")
  s.license      = package["license"]
  s.authors      = package["author"] || "Traceway"
  s.source       = { :git => repository, :tag => "v#{s.version}" }

  # What React Native itself supports (15.1 from 0.76 on); the iOS SDK builds from iOS 13.
  s.platforms     = { :ios => respond_to?(:min_ios_version_supported, true) ? min_ios_version_supported : "13.4" }
  s.swift_version = "5.0"

  # Every header is public: the pod's umbrella header is how its Swift sees
  # React Native's module API (TracewayReactNativeBridge.h).
  s.source_files = "ios/**/*.{h,m,mm,swift}"

  # The required-reason API of the bridge itself: UserDefaults, for the
  # JavaScript SDK's own state. The iOS SDK brings its own manifest.
  s.resource_bundles = { "TracewayReactNative_privacy" => ["ios/PrivacyInfo.xcprivacy"] }

  s.pod_target_xcconfig = { "DEFINES_MODULE" => "YES" }

  if respond_to?(:install_modules_dependencies, true)
    install_modules_dependencies(s)
  else
    s.dependency "React-Core"
  end

  # React Native's helper for a pod that depends on a Swift package (0.75 and
  # later): `react_native_post_install` adds the package to the Pods project
  # and its product to this pod's target.
  unless respond_to?(:spm_dependency, true)
    raise "[TracewayReactNative] @tracewayapp/react-native needs the Traceway iOS SDK, a Swift package, and " \
          "React Native's `spm_dependency` to add it (React Native 0.75 or later, with a Podfile that loads " \
          "react-native/scripts/react_native_pods.rb and calls react_native_post_install). See ios/README.md."
  end
  spm_dependency(s, url: traceway_ios_url, requirement: traceway_ios_requirement, products: ["Traceway"])
end
