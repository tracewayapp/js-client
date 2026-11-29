import Foundation
import Traceway

/// The native module `TracewayReactNative`. The JavaScript SDK sends its
/// telemetry itself; this module gives it what only native code has:
/// session replay from the wireframe recorder of the Traceway iOS SDK
/// (`TracewayReplay`; the SDK is a Swift package this pod depends on), taps
/// as the device event `TracewayTap` while JavaScript listens, the app's
/// and the device's attributes, and a small key-value store for the SDK's
/// own state.
///
/// Every method takes what JavaScript sends as it comes (`null` arrives as
/// nil or `NSNull`, a wrong type as whatever it is) and contains its own
/// failures: a promise resolves false, a read returns nil, nothing raises.
/// The methods are listed for React Native in TracewayReactNative.m.
@objc(TracewayReactNative)
final class TracewayReactNative: RCTEventEmitter {
    static let tapEvent = "TracewayTap"
    static let storageSuite = "app.traceway.react-native"
    static let recordingsPath = "/api/recordings"
    static let maxKeyLength = 256
    static let maxValueBytes = 1024 * 1024

    /// The module JavaScript's tap listeners belong to: after a reload the
    /// module of the instance that went away must not silence the new one.
    /// Read and written under `observerLock`.
    private static var observer: ObjectIdentifier?
    private static let observerLock = NSLock()

    /// The constants are read where the module is made: the main thread
    /// (`requiresMainQueueSetup`, in TracewayReactNative.m), where the
    /// screen can be read. The new architecture asks for them later, on
    /// the JavaScript thread.
    private let constants = TracewayReactNativeConstants.values()
    private let storage = UserDefaults(suiteName: TracewayReactNative.storageSuite) ?? .standard

    // MARK: - Module

    /// The React instance is going away (a reload): what the next one starts
    /// is its own.
    override func invalidate() {
        stopTaps()
        TracewayReplay.stop()
        super.invalidate()
    }

    // MARK: - Storage

    @objc(storageGet:)
    func storageGet(_ key: Any?) -> Any? {
        guard let key = TracewayReactNative.storageKey(key) else { return nil }
        return storage.string(forKey: key)
    }

    /// A value that is null, not a string or over 1 MiB removes the key.
    @objc(storageSet:value:)
    func storageSet(_ key: Any?, value: Any?) {
        guard let key = TracewayReactNative.storageKey(key) else { return }
        if let value = TracewayReactNative.string(value), value.utf8.count <= TracewayReactNative.maxValueBytes {
            storage.set(value, forKey: key)
        } else {
            storage.removeObject(forKey: key)
        }
    }

    // MARK: - Replay

    /// Resolves false when the recorder could not start: no token, no
    /// recordings URL, or a Traceway iOS SDK client records the screen.
    @objc(replayStart:resolver:rejecter:)
    func replayStart(
        _ options: Any?,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard let options = options as? [String: Any],
              let token = TracewayReactNative.string(options["token"]),
              let baseUrl = TracewayReactNative.baseUrl(ofRecordings: TracewayReactNative.string(options["url"]))
        else {
            resolve(false)
            return
        }
        let started = TracewayReplay.start(options: TracewayReplayOptions(
            token: token,
            baseUrl: baseUrl,
            fps: TracewayReactNative.integer(options["fps"], fallback: 5, in: 0...60),
            maxBufferFrames: TracewayReactNative.integer(options["maxBufferFrames"], fallback: 150, in: 2...10_000),
            debug: TracewayReactNative.bool(options["debug"], fallback: false)
        ))
        resolve(started)
    }

    @objc(replayApply:)
    func replayApply(_ settings: Any?) {
        guard let settings = settings as? [String: Any] else { return }
        TracewayReplay.apply(
            mode: TracewayReactNative.string(settings["mode"]) ?? "off",
            maxAgeMs: TracewayReactNative.millis(TracewayReactNative.number(settings["maxAgeMs"]) ?? 0),
            sessionSampled: TracewayReactNative.bool(settings["sessionSampled"], fallback: false),
            // Without a word on masking, mask: the strictest.
            maskAllInputs: TracewayReactNative.bool(settings["maskAllInputs"], fallback: true),
            images: TracewayReactNative.string(settings["images"]) ?? "off"
        )
    }

    @objc(replaySetSession:)
    func replaySetSession(_ sessionId: Any?) {
        TracewayReplay.setSession(TracewayReactNative.string(sessionId))
    }

    /// `fatal` is Android's (a clip stored before the process dies): on iOS
    /// replay uploads are kept in memory only.
    @objc(replayFlush:exceptionId:fatal:resolver:rejecter:)
    func replayFlush(
        _ lookbackMs: Double,
        exceptionId: Any?,
        fatal: Bool,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        let promise = PromiseResolver(resolve)
        TracewayReplay.flush(
            lookbackMs: TracewayReactNative.millis(lookbackMs),
            exceptionId: TracewayReactNative.string(exceptionId)
        ) { made in promise.resolve(made) }
    }

    @objc(replaySetScreen:)
    func replaySetScreen(_ name: Any?) {
        TracewayReplay.setScreenName(TracewayReactNative.string(name))
    }

    @objc(replayStats:rejecter:)
    func replayStats(_ resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
        let promise = PromiseResolver(resolve)
        TracewayReplay.stats { stats in promise.resolve(stats) }
    }

    @objc(replayDrain:resolver:rejecter:)
    func replayDrain(
        _ timeoutMs: Double,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        let seconds = Double(TracewayReactNative.millis(timeoutMs)) / 1000
        let promise = PromiseResolver(resolve)
        TracewayReplay.drain(timeout: seconds) { sent in promise.resolve(sent) }
    }

    @objc(replayStop)
    func replayStop() {
        TracewayReplay.stop()
    }

    // MARK: - Taps

    override func supportedEvents() -> [String]! { [TracewayReactNative.tapEvent] }

    /// JavaScript added its first listener.
    override func startObserving() {
        TracewayReactNative.observerLock.lock()
        TracewayReactNative.observer = ObjectIdentifier(self)
        TracewayReactNative.observerLock.unlock()
        TracewayReplay.onTap = { [weak self] tap in self?.send(tap) }
    }

    /// JavaScript removed its last listener.
    override func stopObserving() {
        stopTaps()
    }

    private var isObserver: Bool {
        TracewayReactNative.observerLock.lock()
        defer { TracewayReactNative.observerLock.unlock() }
        return TracewayReactNative.observer == ObjectIdentifier(self)
    }

    private func stopTaps() {
        TracewayReactNative.observerLock.lock()
        let mine = TracewayReactNative.observer == ObjectIdentifier(self)
        if mine { TracewayReactNative.observer = nil }
        TracewayReactNative.observerLock.unlock()
        if mine { TracewayReplay.onTap = nil }
    }

    /// On the main thread, from the SDK's touch tracker.
    private func send(_ tap: TracewayTap) {
        guard isObserver, tap.x.isFinite, tap.y.isFinite else { return }
        var body: [String: Any] = ["x": tap.x, "y": tap.y]
        if let selector = tap.selector { body["selector"] = selector }
        if let tag = tap.tag { body["tag"] = tag }
        if let id = tap.id { body["id"] = id }
        if let text = tap.text { body["text"] = text }
        if let label = tap.label { body["label"] = label }
        sendEvent(withName: TracewayReactNative.tapEvent, body: body)
    }

    // MARK: - What JavaScript sent

    /// A string argument; nil for `null` (nil or `NSNull`) and for anything
    /// that is not a string.
    static func string(_ value: Any?) -> String? {
        value as? String
    }

    /// A finite number argument.
    static func number(_ value: Any?) -> Double? {
        guard let number = value as? NSNumber else { return nil }
        let double = number.doubleValue
        return double.isFinite ? double : nil
    }

    static func bool(_ value: Any?, fallback: Bool) -> Bool {
        (value as? NSNumber)?.boolValue ?? fallback
    }

    static func integer(_ value: Any?, fallback: Int, in range: ClosedRange<Int>) -> Int {
        guard let double = number(value) else { return fallback }
        return Int(min(max(double.rounded(), Double(range.lowerBound)), Double(range.upperBound)))
    }

    /// Milliseconds as a whole number: 0 for what is not a time (NaN, a
    /// negative), and no more than 9e15 (JavaScript's exact integers).
    static func millis(_ value: Double) -> Int64 {
        guard !value.isNaN, value > 0 else { return 0 }
        return Int64(min(value, 9.0e15))
    }

    static func storageKey(_ value: Any?) -> String? {
        guard let key = string(value), !key.isEmpty, key.utf16.count <= maxKeyLength else { return nil }
        return key
    }

    /// The Traceway server a recordings URL belongs to: JavaScript names the
    /// endpoint (`https://host/api/recordings`), `TracewayReplayOptions` the
    /// server, which it normalizes like every Traceway SDK. Nil without a
    /// URL: nothing is uploaded to a server JavaScript did not name.
    static func baseUrl(ofRecordings url: String?) -> String? {
        guard var text = url?.trimmingCharacters(in: .whitespacesAndNewlines) else { return nil }
        if let hash = text.firstIndex(of: "#") { text = String(text[..<hash]) }
        if let query = text.firstIndex(of: "?") { text = String(text[..<query]) }
        while text.hasSuffix("/") { text.removeLast() }
        if text.hasSuffix(recordingsPath) { text.removeLast(recordingsPath.count) }
        return text.isEmpty ? nil : text
    }
}

/// A promise's resolve block, handed to a completion of the SDK's, which
/// runs on a queue of its own: React Native's promise blocks may be called
/// from any thread.
private struct PromiseResolver: @unchecked Sendable {
    let resolve: RCTPromiseResolveBlock

    init(_ resolve: @escaping RCTPromiseResolveBlock) { self.resolve = resolve }
}

/// What `getConstants()` answers (`constantsToExport`, in
/// TracewayReactNative.m): the version of the iOS SDK the replay comes from,
/// the app's version, build and bundle identifier, and the device and OS
/// attributes the SDK sends. Read once per process.
@objc(TracewayReactNativeConstants)
final class TracewayReactNativeConstants: NSObject {
    private static let read: [String: Any] = {
        var constants: [String: Any] = [
            "nativeSdkVersion": TracewayReplay.sdkVersion,
            "device": TracewayReplay.deviceAttributes(),
        ]
        let info = Bundle.main.infoDictionary
        if let version = info?["CFBundleShortVersionString"] as? String { constants["appVersion"] = version }
        if let build = info?["CFBundleVersion"] as? String { constants["appBuild"] = build }
        if let id = Bundle.main.bundleIdentifier { constants["appId"] = id }
        return constants
    }()

    @objc static func values() -> [String: Any] { read }
}
