type Listener = () => void;

/** An `XMLHttpRequest` a test completes by hand. */
export class FakeXhr {
  static instances: FakeXhr[] = [];
  method = "";
  url = "";
  status = 0;
  responseType = "";
  response: unknown = null;
  body: unknown;
  requestHeaders: Record<string, string> = {};
  responseHeaders: Record<string, string> = {};
  onload: Listener | null = null;
  onerror: Listener | null = null;
  ontimeout: Listener | null = null;
  onabort: Listener | null = null;
  private listeners = new Map<string, Set<Listener>>();

  constructor() {
    FakeXhr.instances.push(this);
  }

  open(method: string, url: string): void {
    this.method = method;
    this.url = url;
  }

  setRequestHeader(name: string, value: string): void {
    this.requestHeaders[name.toLowerCase()] = value;
  }

  getResponseHeader(name: string): string | null {
    return this.responseHeaders[name.toLowerCase()] ?? null;
  }

  addEventListener(type: string, listener: Listener): void {
    let set = this.listeners.get(type);
    if (!set) this.listeners.set(type, (set = new Set()));
    set.add(listener);
  }

  removeEventListener(type: string, listener: Listener): void {
    this.listeners.get(type)?.delete(listener);
  }

  send(body?: unknown): void {
    this.body = body;
  }

  abort(): void {
    this.fire("abort");
  }

  respond(status: number, headers: Record<string, string> = {}, response: unknown = null): void {
    this.status = status;
    this.response = response;
    for (const [name, value] of Object.entries(headers))
      this.responseHeaders[name.toLowerCase()] = value;
    this.fire("load");
  }

  fire(type: "load" | "error" | "abort" | "timeout"): void {
    (this[`on${type}`] as Listener | null)?.();
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener();
  }

  listenerCount(): number {
    let count = 0;
    for (const set of this.listeners.values()) count += set.size;
    return count;
  }
}
