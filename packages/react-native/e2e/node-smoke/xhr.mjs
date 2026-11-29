// An `XMLHttpRequest` over Node's fetch, with the part of the interface React Native's has and the SDK uses:
// requests of the app are traced through it, and the OpAMP exchange reads its answer as bytes from it.
export class XMLHttpRequest {
  status = 0;
  response = null;
  responseType = "";
  onload = null;
  onerror = null;
  ontimeout = null;
  onabort = null;
  #method = "GET";
  #url = "";
  #headers = {};
  #responseHeaders = new Headers();
  #listeners = new Map();
  #controller = new AbortController();

  open(method, url) {
    this.#method = method;
    this.#url = String(url);
  }
  setRequestHeader(name, value) {
    this.#headers[name] = value;
  }
  getResponseHeader(name) {
    return this.#responseHeaders.get(name);
  }
  addEventListener(type, listener) {
    if (!this.#listeners.has(type)) this.#listeners.set(type, new Set());
    this.#listeners.get(type).add(listener);
  }
  removeEventListener(type, listener) {
    this.#listeners.get(type)?.delete(listener);
  }
  abort() {
    this.#controller.abort();
  }
  #fire(type) {
    this[`on${type}`]?.();
    for (const listener of [...(this.#listeners.get(type) ?? [])]) listener();
  }
  send(body) {
    fetch(this.#url, {
      method: this.#method,
      headers: this.#headers,
      body: body ?? undefined,
      signal: this.#controller.signal,
    }).then(
      async (response) => {
        this.status = response.status;
        this.#responseHeaders = response.headers;
        this.response =
          this.responseType === "arraybuffer" ? await response.arrayBuffer() : await response.text();
        this.#fire("load");
      },
      (error) => this.#fire(error?.name === "AbortError" ? "abort" : "error"),
    );
  }
}
