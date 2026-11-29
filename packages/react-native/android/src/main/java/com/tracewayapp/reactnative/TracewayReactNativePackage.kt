package com.tracewayapp.reactnative

import com.facebook.react.BaseReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.module.model.ReactModuleInfo
import com.facebook.react.module.model.ReactModuleInfoProvider

/**
 * Registers [TracewayReactNativeModule]. Autolinking finds this class; an
 * app that lists its packages by hand adds `TracewayReactNativePackage()`.
 *
 * A [BaseReactPackage], not a plain `ReactPackage`: the module is created
 * when JavaScript first asks for it, on the old architecture and through
 * the legacy-module interop of the new one, which both read the module
 * table below. The module is not a TurboModule (no codegen spec), and the
 * table says so.
 */
class TracewayReactNativePackage : BaseReactPackage() {
    override fun getModule(name: String, reactContext: ReactApplicationContext): NativeModule? =
        if (name == TracewayReactNativeModule.NAME) TracewayReactNativeModule(reactContext) else null

    override fun getReactModuleInfoProvider(): ReactModuleInfoProvider = ReactModuleInfoProvider {
        mapOf(
            TracewayReactNativeModule.NAME to ReactModuleInfo(
                TracewayReactNativeModule.NAME,
                TracewayReactNativeModule::class.java.name,
                false, // canOverrideExistingModule
                false, // needsEagerInit
                false, // isCxxModule
                false, // isTurboModule
            ),
        )
    }
}
