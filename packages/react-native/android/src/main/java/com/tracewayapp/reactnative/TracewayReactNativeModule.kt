package com.tracewayapp.reactnative

import android.app.Application
import android.content.Context
import android.content.SharedPreferences
import android.os.Build
import android.util.Log
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.bridge.ReadableType
import com.facebook.react.bridge.WritableMap
import com.facebook.react.module.annotations.ReactModule
import com.tracewayapp.traceway.TracewayReplay
import com.tracewayapp.traceway.TracewayReplayOptions
import com.tracewayapp.traceway.TracewayTap
import com.tracewayapp.traceway.TracewayTapListener
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/**
 * What the JavaScript SDK takes from Android: session replay from the
 * Traceway Android SDK's wireframe recorder ([TracewayReplay]), the taps
 * its touch tracker sees, the device's resource attributes and a small
 * key-value store for the SDK's own state. Sessions, settings, triggers
 * and every other record are JavaScript's; this module only does what it
 * is told.
 *
 * A legacy native module: it works on the old architecture and, through the
 * legacy-module interop, on the new one. No method throws into JavaScript:
 * a failure resolves the promise with false (or an empty map), returns null,
 * or does nothing.
 */
@ReactModule(name = TracewayReactNativeModule.NAME)
class TracewayReactNativeModule(reactContext: ReactApplicationContext) : ReactContextBaseJavaModule(reactContext) {
    private val describer = ReactNativeViewDescriber()

    /** How many JavaScript listeners the tap event has; taps are sent only while there is one. */
    private var tapListeners = 0
    private val tapListener = TracewayTapListener { tap -> sendTap(tap) }

    /** Where [replayDrain] waits, so that it holds up neither the main thread nor the other native modules. */
    private val waiter: ExecutorService by lazy {
        Executors.newSingleThreadExecutor { task -> Thread(task, "TracewayReactNative").apply { isDaemon = true } }
    }

    override fun getName(): String = NAME

    override fun initialize() {
        super.initialize()
        // From the start, not from replayStart: in an app that records the screen with Traceway.init,
        // that recorder reads React Native's views through it too.
        guarded("initialize") { TracewayReplay.viewDescriber = describer }
    }

    override fun invalidate() {
        // The React instance is going away (a reload): what the next one starts is its own.
        guarded("invalidate") {
            synchronized(this) { tapListeners = 0 }
            if (TracewayReplay.tapListener === tapListener) TracewayReplay.tapListener = null
            TracewayReplay.stop()
        }
        super.invalidate()
    }

    override fun getConstants(): Map<String, Any> = guarded("getConstants", emptyMap()) {
        val context = reactApplicationContext.applicationContext ?: reactApplicationContext
        val constants = HashMap<String, Any>()
        constants["nativeSdkVersion"] = com.tracewayapp.traceway.BuildConfig.SDK_VERSION
        constants["appId"] = context.packageName
        guarded("app version") {
            val info = context.packageManager.getPackageInfo(context.packageName, 0)
            info.versionName?.let { constants["appVersion"] = it }
            @Suppress("DEPRECATION")
            val build = if (Build.VERSION.SDK_INT >= 28) info.longVersionCode else info.versionCode.toLong()
            constants["appBuild"] = build.toString()
        }
        constants["device"] = HashMap(TracewayReplay.deviceAttributes(context))
        constants
    }

    // ---- storage ----------------------------------------------------------------

    private val storage: SharedPreferences
        get() = reactApplicationContext.getSharedPreferences(STORAGE, Context.MODE_PRIVATE)

    /** Synchronous: the JavaScript SDK reads its state before it sends its first record. */
    @ReactMethod(isBlockingSynchronousMethod = true)
    fun storageGet(key: String?): String? = guarded("storageGet", null) {
        if (key == null) null else storage.getString(key, null)
    }

    @ReactMethod
    fun storageSet(key: String?, value: String?) = guarded("storageSet") {
        if (key == null) return@guarded
        val edit = storage.edit()
        if (value == null) edit.remove(key) else edit.putString(key, value)
        edit.apply()
    }

    // ---- replay -----------------------------------------------------------------

    @ReactMethod
    fun replayStart(options: ReadableMap?, promise: Promise?) {
        val started = guarded("replayStart", false) {
            TracewayReplay.viewDescriber = describer
            val application = reactApplicationContext.applicationContext as? Application
            if (options == null || application == null) return@guarded false
            debug = boolean(options, "debug", false)
            TracewayReplay.start(
                application,
                TracewayReplayOptions(
                    token = string(options, "token"),
                    baseUrl = baseUrlOf(string(options, "url")),
                    fps = number(options, "fps")?.toInt() ?: 5,
                    maxBufferFrames = number(options, "maxBufferFrames")?.toInt() ?: 150,
                    debug = debug,
                ),
            )
        }
        resolve(promise, started)
    }

    @ReactMethod
    fun replayApply(settings: ReadableMap?) = guarded("replayApply") {
        if (settings == null) return@guarded
        TracewayReplay.apply(
            string(settings, "mode"),
            number(settings, "maxAgeMs")?.toLong() ?: 0L,
            boolean(settings, "sessionSampled", false),
            // Without a word on masking, mask: the strictest.
            boolean(settings, "maskAllInputs", true),
            string(settings, "images"),
        )
    }

    @ReactMethod
    fun replaySetSession(sessionId: String?) = guarded("replaySetSession") { TracewayReplay.setSession(sessionId) }

    /** [fatal]: the app is about to die; the clip is assembled and written to disk before the promise resolves. */
    @ReactMethod
    fun replayFlush(lookbackMs: Double, exceptionId: String?, fatal: Boolean, promise: Promise?) {
        resolve(promise, guarded("replayFlush", false) { TracewayReplay.flush(millis(lookbackMs), exceptionId, fatal) })
    }

    @ReactMethod
    fun replaySetScreen(name: String?) = guarded("replaySetScreen") { TracewayReplay.setScreenName(name) }

    @ReactMethod
    fun replayStats(promise: Promise?) {
        val stats = guarded<WritableMap?>("replayStats", null) {
            val map = Arguments.createMap()
            for ((key, value) in TracewayReplay.stats()) {
                if (value is Number) map.putDouble(key, value.toDouble())
            }
            map
        }
        // Null when the map could not be made: the promise still settles.
        guarded("replayStats resolve") { promise?.resolve(stats) }
    }

    @ReactMethod
    fun replayDrain(timeoutMs: Double, promise: Promise?) {
        val queued = guarded("replayDrain", false) {
            waiter.execute { resolve(promise, guarded("replayDrain", false) { TracewayReplay.drain(millis(timeoutMs)) }) }
            true
        }
        if (!queued) resolve(promise, false)
    }

    @ReactMethod
    fun replayStop() = guarded("replayStop") { TracewayReplay.stop() }

    // ---- taps -------------------------------------------------------------------

    /** `NativeEventEmitter` calls this for every listener JavaScript adds. */
    @ReactMethod
    fun addListener(event: String?) = guarded("addListener") {
        if (event != TAP_EVENT) return@guarded
        synchronized(this) {
            tapListeners++
            TracewayReplay.tapListener = tapListener
        }
    }

    @ReactMethod
    fun removeListeners(count: Double) = guarded("removeListeners") {
        synchronized(this) {
            tapListeners = (tapListeners - count.toInt()).coerceAtLeast(0)
            if (tapListeners == 0 && TracewayReplay.tapListener === tapListener) TracewayReplay.tapListener = null
        }
    }

    /** On the main thread, from the SDK's touch tracker. */
    private fun sendTap(tap: TracewayTap) = guarded("tap") {
        if (synchronized(this) { tapListeners } == 0 || !reactApplicationContext.hasActiveReactInstance()) return@guarded
        val event = Arguments.createMap()
        event.putDouble("x", tap.x.toDouble())
        event.putDouble("y", tap.y.toDouble())
        tap.selector?.let { event.putString("selector", it) }
        tap.tag?.let { event.putString("tag", it) }
        tap.id?.let { event.putString("id", it) }
        tap.text?.let { event.putString("text", it) }
        tap.label?.let { event.putString("label", it) }
        reactApplicationContext.emitDeviceEvent(TAP_EVENT, event)
    }

    // ---- helpers ----------------------------------------------------------------

    private fun resolve(promise: Promise?, value: Boolean) = guarded("resolve") { promise?.resolve(value) }

    companion object {
        const val NAME = "TracewayReactNative"
        const val TAP_EVENT = "TracewayTap"
        private const val STORAGE = "traceway_react_native"
        private const val TAG = "Traceway"
        private const val RECORDINGS_PATH = "/api/recordings"

        /** Whether contained failures are logged: the `debug` of the last `replayStart`. */
        @Volatile
        private var debug = false

        /**
         * The Traceway server a recordings URL belongs to: JavaScript names
         * the endpoint (`https://host/api/recordings`), the Android SDK
         * takes the server and adds the path itself.
         */
        internal fun baseUrlOf(recordingsUrl: String?): String? {
            val url = recordingsUrl?.trim()?.substringBefore('#')?.substringBefore('?')?.trimEnd('/') ?: return null
            return if (url.endsWith(RECORDINGS_PATH)) url.dropLast(RECORDINGS_PATH.length) else url
        }

        /** A JavaScript number as milliseconds: NaN and negative numbers are 0. */
        internal fun millis(value: Double): Long = if (value.isNaN() || value <= 0.0) 0L else value.toLong()

        private fun string(map: ReadableMap, key: String): String? =
            if (map.hasKey(key) && map.getType(key) == ReadableType.String) map.getString(key) else null

        private fun number(map: ReadableMap, key: String): Double? =
            if (map.hasKey(key) && map.getType(key) == ReadableType.Number) map.getDouble(key).takeIf { !it.isNaN() } else null

        private fun boolean(map: ReadableMap, key: String, fallback: Boolean): Boolean =
            if (map.hasKey(key) && map.getType(key) == ReadableType.Boolean) map.getBoolean(key) else fallback

        /**
         * Runs [block] and contains any failure in it, as the Android SDK's
         * helper of the same name does: nothing here may throw into
         * JavaScript or take the app down.
         */
        internal inline fun guarded(where: String, block: () -> Unit) {
            try {
                block()
            } catch (e: Throwable) {
                failed(where, e)
            }
        }

        internal inline fun <T> guarded(where: String, fallback: T, block: () -> T): T =
            try {
                block()
            } catch (e: Throwable) {
                failed(where, e)
                fallback
            }

        @JvmStatic
        internal fun failed(where: String, error: Throwable) {
            if (error is InterruptedException) Thread.currentThread().interrupt()
            if (!debug) return
            try {
                Log.d(TAG, "TracewayReactNative.$where failed (contained): $error")
            } catch (_: Throwable) {
            }
        }
    }
}
