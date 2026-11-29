/**
 * A `fetch` for the one request whose answer is bytes (OpAMP is protobuf). React Native's `fetch` reads a response
 * as a Blob, and turning that into an ArrayBuffer is not possible on every version; `XMLHttpRequest` with
 * `responseType = "arraybuffer"` is. Only what the OpAMP client uses of a response is there.
 */
export interface BinaryResponse {
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  arrayBuffer(): Promise<ArrayBuffer>;
}

export function binaryFetch(
  url: string,
  init: {
    method?: string;
    headers?: Record<string, string>;
    body?: Uint8Array | string | null;
    signal?: AbortSignal;
  } = {},
): Promise<BinaryResponse> {
  return new Promise((resolve, reject) => {
    const Xhr = (globalThis as { XMLHttpRequest?: typeof XMLHttpRequest })
      .XMLHttpRequest;
    if (typeof Xhr !== "function") {
      reject(new Error("XMLHttpRequest is not available"));
      return;
    }
    const xhr = new Xhr();
    let settled = false;
    const fail = (reason: string) => {
      if (settled) return;
      settled = true;
      reject(new Error(reason));
    };
    xhr.open(init.method ?? "GET", url);
    xhr.responseType = "arraybuffer";
    for (const [name, value] of Object.entries(init.headers ?? {}))
      xhr.setRequestHeader(name, value);
    xhr.onload = () => {
      if (settled) return;
      settled = true;
      const body =
        xhr.response instanceof ArrayBuffer ? xhr.response : new ArrayBuffer(0);
      resolve({
        ok: xhr.status >= 200 && xhr.status < 300,
        status: xhr.status,
        headers: {
          get: (name) => {
            try {
              return xhr.getResponseHeader(name);
            } catch {
              return null;
            }
          },
        },
        arrayBuffer: () => Promise.resolve(body),
      });
    };
    xhr.onerror = () => fail("network error");
    xhr.ontimeout = () => fail("timeout");
    xhr.onabort = () => fail("aborted");
    if (init.signal) {
      if (init.signal.aborted) {
        fail("aborted");
        return;
      }
      init.signal.addEventListener("abort", () => {
        try {
          xhr.abort();
        } catch {
          // Already over.
        }
        fail("aborted");
      });
    }
    xhr.send((init.body ?? null) as XMLHttpRequestBodyInit | null);
  });
}
