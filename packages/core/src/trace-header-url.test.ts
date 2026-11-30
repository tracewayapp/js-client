import { describe, expect, it } from "vitest";
import { traceHeaderUrlPattern } from "./trace-header-url.js";

function matches(entry: string, urls: string[]): Record<string, boolean> {
  const pattern = traceHeaderUrlPattern(entry);
  return Object.fromEntries(urls.map((url) => [url, pattern.test(url)]));
}

// The table every Traceway SDK tests `propagateTraceHeaderUrls` / `propagateTraceHeaderCorsUrls` with.
describe("traceHeaderUrlPattern (js-f3)", () => {
  it.each<[string, Record<string, boolean>]>([
    [
      "https://api.example.com",
      {
        "https://api.example.com": true,
        "https://api.example.com/x": true,
        "https://api.example.com?x=1": true,
        "https://api.example.com#top": true,
        "https://api.example.com:8443/x": true,
        "https://api.example.com:8443": true,
        "https://API.example.com/x": true,
        "HTTPS://api.example.com/x": true,
        "https://api.example.com.other.net/x": false,
        "https://api.example.com@other.host/x": false,
        "https://api.example.com:pass@other.host/x": false,
        "https://api.example.com:443@other.host/x": false,
        "https://api.example.com:/x": false,
        "https://api.example.com:8443x/": false,
        "https://api.example.community/x": false,
        "https://api.example.com\\@other.host/x": false,
        "http://api.example.com/x": false,
        "https://other.host/?next=https://api.example.com/": false,
        " https://api.example.com/x": false,
      },
    ],
    [
      "https://api.example.com/",
      {
        "https://api.example.com/": true,
        "https://api.example.com/x": true,
        "https://API.EXAMPLE.COM/x": true,
        "https://api.example.com": false,
        "https://api.example.com.other.net/": false,
      },
    ],
    [
      "https://api.example.com/v1",
      {
        "https://api.example.com/v1/users": true,
        "https://api.example.com/v1beta": true,
        "https://Api.Example.com/v1/users": true,
        "https://api.example.com/V1/users": false,
      },
    ],
    [
      "https://api.example.com?tenant=A",
      { "https://api.example.com?tenant=A&x=1": true, "https://api.example.com?tenant=a": false },
    ],
    [
      "https://api.example.com:8443",
      {
        "https://api.example.com:8443": true,
        "https://api.example.com:8443/x": true,
        "https://api.example.com:84430/x": false,
        "https://api.example.com:8443@h/": false,
        "https://api.example.com/x": false,
      },
    ],
    [
      "http://[::1]",
      { "http://[::1]/x": true, "http://[::1]:3000/x": true, "http://[::1]1/x": false },
    ],
    [
      "http://[::1]:3000",
      { "http://[::1]:3000/x": true, "http://[::1]:30000/x": false, "http://[::1]/x": false },
    ],
    [
      "https://user@api.example.com",
      { "https://user@api.example.com/x": true, "https://user@api.example.com.other.net/x": false },
    ],
    ["https://", { "https://anything.example.org/x": true, "http://anything.example.org/x": false }],
    ["http", { "http://a.example/": true, "https://a.example/": true, "HTTPS://a.example/": true, "ftp://a.example/": false }],
    ["HTTPS://API.EXAMPLE.COM", { "https://api.example.com/x": true, "https://api.example.com.other.net/x": false }],
    // What a pattern would read as its own syntax is text here.
    ["https://a.example.com", { "https://a.example.com/": true, "https://axexample.com/": false }],
    ["https://api.example.com/a+b(1)", { "https://api.example.com/a+b(1)/c": true, "https://api.example.com/aab1": false }],
  ])("the entry %s", (entry, urls) => {
    expect(matches(entry, Object.keys(urls))).toEqual(urls);
  });
});
