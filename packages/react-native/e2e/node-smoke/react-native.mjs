// `react-native` for the Node smoke run: just enough of it for the SDK to start, with a native module that stands
// in for the recorder. The stand-in uploads hand-made rrweb events of the shape the Android and iOS wireframes
// produce, so the run exercises everything on the JavaScript side and the server (the session, the issue, its clip
// by exception id, streamed segments) without a device. It says nothing about the real recorders.
import { gzipSync } from "node:zlib";

const listeners = new Map();
let recorder = null;
let session = null;
let settings = null;
let segmentIndex = 0;
let screen = "/home";
const uploads = [];

function frame(texts, at) {
  let id = 16;
  const text = (value) => ({
    type: 2,
    tagName: "div",
    attributes: { class: "t" },
    childNodes: [{ type: 3, textContent: value, id: id++ }],
    id: id++,
  });
  return [
    { type: 4, data: { href: screen, width: 360, height: 780 }, timestamp: at },
    {
      type: 2,
      timestamp: at + 1,
      data: {
        initialOffset: { left: 0, top: 0 },
        node: {
          type: 0,
          id: 1,
          childNodes: [
            { type: 1, name: "html", publicId: "", systemId: "", id: 2 },
            {
              type: 2,
              tagName: "html",
              attributes: {},
              id: 3,
              childNodes: [
                { type: 2, tagName: "head", attributes: {}, childNodes: [], id: 4 },
                {
                  type: 2,
                  tagName: "body",
                  attributes: {},
                  id: 7,
                  childNodes: [
                    {
                      type: 2,
                      tagName: "div",
                      attributes: { id: "tw" },
                      id: 8,
                      childNodes: [
                        ...texts.map(text),
                        { type: 2, tagName: "div", attributes: { class: "mk" }, childNodes: [], id: id++ },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      },
    },
    { type: 3, data: { source: 2, type: 7, id: 8, x: 120, y: 300, pointerType: 2 }, timestamp: at + 200 },
    { type: 3, data: { source: 2, type: 9, id: 8, x: 120, y: 300, pointerType: 2 }, timestamp: at + 260 },
    { type: 3, data: { source: 2, type: 2, id: 8, x: 120, y: 300, pointerType: 2 }, timestamp: at + 261 },
    { type: 5, data: { tag: "traceway.end", payload: {} }, timestamp: at + 900 },
  ];
}

const SCREENS = ["Traceway Shop", "Browse the catalog", "Catalog", "Product 1", "Buy now", "Checkout", "Card number", "Confirm payment"];

// The recorder uploads from native code, not through React Native's networking, which run.mjs stands in for.
const nativeFetch = globalThis.fetch;

function upload(segment) {
  if (!recorder) return Promise.resolve(false);
  const body = gzipSync(JSON.stringify({ segments: [segment] }));
  const sent = nativeFetch(recorder.url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${recorder.token}`,
      "Content-Type": "application/json",
      "Content-Encoding": "gzip",
    },
    body,
  }).then(
    (response) => response.ok,
    () => false,
  );
  uploads.push(sent);
  return sent;
}

function segment(extra) {
  const now = Date.now();
  return {
    events: frame(SCREENS, now - 1000),
    startedAt: new Date(now - 1000).toISOString(),
    endedAt: new Date(now).toISOString(),
    ...extra,
  };
}

const native = {
  getConstants: () => ({
    nativeSdkVersion: "2.1.0",
    appVersion: "1.0.0",
    appBuild: "1",
    appId: "com.tracewayapp.rndemo",
    device: {
      "os.name": Platform.OS,
      "os.version": String(Platform.Version),
      "os.major": String(Platform.Version),
      "device.model.identifier": "node-smoke",
      "device.manufacturer": "Traceway",
      "device.form_factor": "phone",
    },
  }),
  storageGet: () => null,
  storageSet: () => {},
  replayStart: async (options) => ((recorder = options), true),
  replayApply: (next) => (settings = next),
  replaySetSession: (id) => {
    // The session that ends gets its last segment, as a streaming recorder cuts one.
    if (session && session !== id && settings?.mode === "stream")
      void upload(segment({ sessionId: session, segmentIndex: segmentIndex++ }));
    if (id !== session) segmentIndex = 0;
    session = id;
  },
  replaySetScreen: (name) => (screen = name ?? screen),
  replayFlush: async (_lookbackMs, exceptionId) => {
    if (!session && !exceptionId) return false;
    if (settings?.mode === "stream" && exceptionId) return upload(segment({ exceptionId }));
    return upload(
      segment({ sessionId: session ?? undefined, segmentIndex: segmentIndex++, ...(exceptionId ? { exceptionId } : {}) }),
    );
  },
  replayStats: async () => ({
    "traceway.collection.bytes": 4096 * uploads.length,
    "traceway.collection.events": 6 * uploads.length,
    "traceway.collection.dropped": 0,
    "traceway.replay.failed_segments": 0,
  }),
  replayDrain: async () => (await Promise.all(uploads), true),
  replayStop: () => {
    if (session && settings?.mode === "stream")
      void upload(segment({ sessionId: session, segmentIndex: segmentIndex++ }));
    recorder = null;
  },
  addListener: () => {},
  removeListeners: () => {},
};

export const NativeModules = { TracewayReactNative: native };
export const Platform = { OS: process.env.SMOKE_PLATFORM ?? "android", Version: 35 };
export const Dimensions = { get: () => ({ width: 360, height: 780 }) };
export const PixelRatio = { get: () => 2 };
export const AppState = {
  currentState: "active",
  addEventListener: () => ({ remove() {} }),
};
export class NativeEventEmitter {
  addListener(event, listener) {
    let set = listeners.get(event);
    if (!set) listeners.set(event, (set = new Set()));
    set.add(listener);
    return { remove: () => set.delete(listener) };
  }
}
export function emitNative(event, payload) {
  for (const listener of [...(listeners.get(event) ?? [])]) listener(payload);
}
export const View = "View";
export const pendingUploads = () => Promise.all(uploads);
