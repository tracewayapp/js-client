#import <React/RCTBridgeModule.h>
#import <React/RCTEventEmitter.h>

// The native module `TracewayReactNative`, implemented in
// TracewayReactNative.swift. These macros register it and tell React Native
// its methods; each one names a selector of the Swift class, argument label
// for argument label.
//
// It is a legacy module: the old architecture loads it as such, the new one
// through its legacy-module interop. An app that compiles that interop out
// (RCT_REMOVE_LEGACY_MODULE_INTEROP and RCT_REMOVE_LEGACY_COMPONENT_INTEROP,
// React Native 0.88 and later) has no way to register it: there the module
// is left out, and the JavaScript SDK runs without session replay.
#if !(defined(RCT_REMOVE_LEGACY_MODULE_INTEROP) && defined(RCT_REMOVE_LEGACY_COMPONENT_INTEROP))

// Defined in TracewayReactNative.swift. Declared by hand: the generated
// Swift header would declare TracewayReactNative a second time.
@interface TracewayReactNativeConstants : NSObject
+ (NSDictionary<NSString *, id> *)values;
@end

@interface RCT_EXTERN_MODULE(TracewayReactNative, RCTEventEmitter)

// The module is made on the main thread, where the screen can be read for
// the constants.
+ (BOOL)requiresMainQueueSetup
{
  return YES;
}

- (NSDictionary *)constantsToExport
{
  return [TracewayReactNativeConstants values];
}

// Synchronous: the JavaScript SDK reads its state before it sends its first record.
RCT_EXTERN__BLOCKING_SYNCHRONOUS_METHOD(storageGet:(NSString *)key)

RCT_EXTERN_METHOD(storageSet:(NSString *)key
                  value:(NSString *)value)

RCT_EXTERN_METHOD(replayStart:(NSDictionary *)options
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(replayApply:(NSDictionary *)settings)

RCT_EXTERN_METHOD(replaySetSession:(NSString *)sessionId)

RCT_EXTERN_METHOD(replayFlush:(double)lookbackMs
                  exceptionId:(NSString *)exceptionId
                  fatal:(BOOL)fatal
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(replaySetScreen:(NSString *)name)

RCT_EXTERN_METHOD(replayStats:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(replayDrain:(double)timeoutMs
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(replayStop)

@end

#endif
