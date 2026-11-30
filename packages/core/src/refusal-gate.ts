import { debugLog } from "./guarded.js";

/** The server refuses the token or the address, and with it every upload: the sender pauses. */
const REFUSALS = [401, 403, 404];
/** The pause after a refusal: it doubles with each one in a row, up to half an hour. */
const REFUSED_PAUSE_MS = 60_000;
const REFUSED_PAUSE_MAX_MS = 30 * 60_000;

/**
 * What a sender does about a server that refuses its token or its address (401, 403, 404): it asks again after a
 * pause, not with every batch. One gate stands for one endpoint. Before a request the sender asks `paused()`, and
 * drops what it would have posted instead of posting it; every answer it reports with `answered(status)`. The first
 * refusal pauses the endpoint for a minute and each further one in a row doubles that, up to 30 minutes. The first
 * request after a pause shows whether the server takes uploads again: a 2xx ends the doubling, so the next refusal
 * pauses for a minute. Any other answer, or none, changes nothing. An app with a bad token asked the server again
 * with every batch, for as long as it ran.
 */
export class RefusalGate {
  /** Refusals in a row; a 2xx sets it back to none. */
  private refusals = 0;
  /** Until when nothing is sent. */
  private until = 0;

  /** `url` names the endpoint in the debug log. */
  constructor(private readonly url = "") {}

  /** Whether the endpoint is paused: nothing may be posted to it. */
  paused(now = Date.now()): boolean {
    const left = this.until - now;
    // A pause longer than the longest there is means the clock was set back: it is over.
    return left > 0 && left <= REFUSED_PAUSE_MAX_MS;
  }

  /**
   * The server refused a request: the pause begins. A refusal that arrives during a pause answers a request that
   * left before it began, and does not lengthen it.
   */
  refused(now = Date.now()): void {
    if (this.paused(now)) return;
    this.until = now + Math.min(REFUSED_PAUSE_MS * 2 ** this.refusals++, REFUSED_PAUSE_MAX_MS);
  }

  /** The server took a request: the next refusal pauses for a minute again. */
  accepted(): void {
    this.refusals = 0;
  }

  /**
   * The server answered a request with `status`: `refused` for a 401, 403 or 404, `accepted` for a 2xx, nothing
   * for any other. Returns whether it was a refusal, which the debug log says once per endpoint and status.
   */
  answered(status: number, now = Date.now()): boolean {
    if (status >= 200 && status < 300) this.accepted();
    if (!REFUSALS.includes(status)) return false;
    debugLog(
      `${this.url} answered ${status}: the token or the address is refused. Uploads to it pause, for a minute at first and up to 30 minutes while it keeps refusing`,
      undefined,
      true,
    );
    this.refused(now);
    return true;
  }
}

/** The gates of a client, one per endpoint URL: senders that post to the same URL share one. */
export class RefusalGates {
  private readonly gates = new Map<string, RefusalGate>();

  of(url: string): RefusalGate {
    let gate = this.gates.get(url);
    if (!gate) this.gates.set(url, (gate = new RefusalGate(url)));
    return gate;
  }
}
