import { useEffect, useState } from "react";
import { T } from "@telemetry";
import { failRequest, slowRequest } from "../data";
import { BUILD, BUILD_ID, settings } from "../settings";
import { L } from "../labels";

/** The diagnostics buttons of 02-APP-SPEC.md §2.7. */
export function Diagnostics() {
  const [session, setSession] = useState<string | null>(T.sessionId());
  const [last, setLast] = useState("");
  useEffect(() => {
    const id = setInterval(() => setSession(T.sessionId()), 1000);
    return () => clearInterval(id);
  }, []);
  const did = (s: string) => setLast(s);

  const buttons: Array<{ id: string; label: string; run: () => void }> = [
    {
      id: "fm-diag-handled",
      label: "Report a handled exception",
      run: () => {
        try {
          throw new Error(`FM handled ${settings.run}`);
        } catch (e) {
          T.captureException(e);
        }
        did("Handled exception reported");
      },
    },
    {
      id: "fm-diag-unhandled",
      label: "Throw an uncaught error",
      run: () => {
        did("Throwing an uncaught error");
        throw new Error(`FM unhandled ${settings.run}`);
      },
    },
    {
      id: "fm-diag-reject",
      label: "Unhandled promise rejection",
      run: () => {
        did("Rejecting a promise");
        void Promise.reject(new Error(`FM rejected ${settings.run}`));
      },
    },
    {
      id: "fm-diag-hang",
      label: "Block the main thread 300 ms",
      run: () => {
        const end = performance.now() + 300;
        while (performance.now() < end) {
          /* busy */
        }
        did("Blocked for 300 ms");
      },
    },
    {
      id: "fm-diag-logs",
      label: "Write 1,000 log lines",
      run: () => {
        for (let i = 1; i <= 1000; i++) {
          // 50 characters per line, numbered.
          const head = `FM burst ${String(i).padStart(4, "0")} `;
          console.log(head + "x".repeat(50 - head.length));
        }
        did("Wrote 1,000 log lines");
      },
    },
    {
      id: "fm-diag-http500",
      label: "Request that fails with 500",
      run: () => {
        failRequest().then(
          (r) => did(`HTTP ${r.status}`),
          (e) => did(`Request failed: ${String(e)}`),
        );
      },
    },
    {
      id: "fm-diag-slow",
      label: "Slow request (1.5 s)",
      run: () => {
        const t0 = performance.now();
        slowRequest(1500).then(
          (r) => did(`HTTP ${r.status} after ${Math.round(performance.now() - t0)} ms`),
          (e) => did(`Request failed: ${String(e)}`),
        );
      },
    },
    {
      id: "fm-diag-event",
      label: "Custom event and metric",
      run: () => {
        T.track("fm.checkout.step", { step: "payment", "fm.run": settings.run });
        T.metric("fm.cart.value", 12345, { currency: "EUR" });
        did("Event and metric recorded");
      },
    },
    {
      id: "fm-diag-message",
      label: "Capture a message",
      run: () => {
        T.captureMessage(`FM message ${settings.run}`);
        did("Message captured");
      },
    },
  ];

  return (
    <div className="fm-diag">
      <dl className="fm-diag-facts">
        <dt>{L.diag.run}</dt>
        <dd className="fm-select" data-testid="fm-diag-run" id="fm-diag-run">
          {settings.run}
        </dd>
        <dt>{L.diag.variant}</dt>
        <dd>{BUILD === "off" ? "off (no SDK)" : settings.variant}</dd>
        <dt>{L.diag.scenario}</dt>
        <dd>{settings.scenario}</dd>
        <dt>{L.diag.build}</dt>
        <dd className="fm-small">{BUILD_ID}</dd>
        <dt>{L.diag.session}</dt>
        <dd className="fm-select" data-testid="fm-diag-session" id="fm-diag-session">
          {session ?? "none"}
        </dd>
      </dl>
      <div className="fm-diag-buttons">
        {buttons.map((b) => (
          <button key={b.id} className="fm-secondary" data-testid={b.id} id={b.id} onClick={b.run}>
            {(L.diag.buttons as Record<string, string>)[b.id] ?? b.label}
          </button>
        ))}
      </div>
      {last ? (
        <p className="fm-muted" role="status">
          {last}
        </p>
      ) : null}
    </div>
  );
}
