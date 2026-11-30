/**
 * The pattern of a string entry of `propagateTraceHeaderCorsUrls`: the URLs that start with the entry. Its scheme
 * and authority compare without regard to case, the rest exactly.
 *
 * An entry that ends inside the authority (`https://api.example.com`) names that host and no other: after it the
 * URL ends, or goes on with `/`, `?` or `#`, or with a port when the entry names none. As a bare prefix it also
 * matched `https://api.example.com.other.net/` and `https://api.example.com@other.host/`, and those hosts were
 * sent the trace header. An entry without `://`, or with nothing after it, is a plain prefix.
 */
export function traceHeaderUrlPattern(entry: string): RegExp {
  const scheme = entry.indexOf("://");
  const authority = scheme > 0 ? entry.slice(scheme + 3) : "";
  const path = authority.search(/[/?#]/);
  const head = path < 0 ? entry : entry.slice(0, scheme + 3 + path);
  let source = "^" + literal(head, true) + literal(entry.slice(head.length), false);
  if (authority && path < 0) {
    // `[::1]` ends with a bracket, not with a port; what stands before an `@` is not the host.
    const port = /:\d*$/.test(authority.slice(authority.lastIndexOf("@") + 1));
    source += port ? "(?:[/?#]|$)" : "(?::\\d+)?(?:[/?#]|$)";
  }
  return new RegExp(source);
}

/** `text` as the source of a pattern that matches it and nothing else, or also its letters in the other case. */
function literal(text: string, anyCase: boolean): string {
  return text.replace(/[a-z]|[.*+?^${}()|[\]\\]/gi, (char) =>
    /[a-z]/i.test(char)
      ? anyCase
        ? `[${char.toLowerCase()}${char.toUpperCase()}]`
        : char
      : `\\${char}`,
  );
}
