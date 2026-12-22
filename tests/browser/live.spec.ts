import { test, expect } from "@playwright/test";

// Point these at disposable servers seeded with the test project/user below.
// Never run against a production project: these tests create a temporary collection rule.
for (const kind of ["OLD", "NEW"]) {
  const base = process.env[`TRACEWAY_BROWSER_${kind}_URL`];
  test.describe(`${kind.toLowerCase()} Traceway persistence`, () => {
    test.skip(
      !base,
      "Set TRACEWAY_BROWSER_OLD_URL / TRACEWAY_BROWSER_NEW_URL to disposable Traceway servers",
    );
    test.describe.configure({ mode: "serial" });
    let token: string;
    let projectId: string;
    let ruleId: string;
    test.beforeAll(async ({ request }) => {
      const response = await request.post(`${base}/api/login`, {
        data: {
          email: "browser@example.test",
          password: "browser-test-password",
        },
      });
      expect(response.ok(), await response.text()).toBe(true);
      const login = await response.json();
      token = login.token || login.accessToken;
      projectId = login.projects[0].id;
      expect(token).toBeTruthy();
      if (kind === "NEW") {
        const rule = await request.post(
          `${base}/api/sdk-config/rules?projectId=${projectId}`,
          {
            headers: { Authorization: `Bearer ${token}` },
            data: {
              name: "Browser compatibility test",
              enabled: true,
              conditions: {},
              settings: { signals: { custom: { mode: "stream" } } },
            },
          },
        );
        expect(rule.ok(), await rule.text()).toBe(true);
        ruleId = (await rule.json()).id;
      }
    });
    test.afterAll(async ({ request }) => {
      if (ruleId)
        await request.delete(
          `${base}/api/sdk-config/rules/${ruleId}?projectId=${projectId}`,
          { headers: { Authorization: `Bearer ${token}` } },
        );
    });
    test("session reporting begins on the page that enables it", async ({
      page,
      request,
    }) => {
      await page.route(`${base}/opt-in/**`, (route) =>
        route.fulfill({
          contentType: "text/html",
          body: "<!doctype html><h1>Checkout</h1>",
        }),
      );
      const visit = async (path: string, sessions: boolean) => {
        const url = `${base}/opt-in/${path}`;
        if (page.url() === "about:blank") await page.goto(url);
        else {
          await Promise.all([
            page.waitForURL(url),
            page.evaluate((href) => location.assign(href), url),
          ]);
        }
        await page.addScriptTag({
          path: "packages/frontend/dist/traceway.iife.global.js",
        });
        return page.evaluate(async ({ base, sessions }) => {
          const sdk = (window as any).Traceway;
          sdk.init(`browser-test-token@${base}`, {
            sessions,
            sessionRecording: false,
            captureMetrics: false,
            remoteConfig: false,
          });
          const id = sdk.currentSessionId();
          await sdk.shutdown();
          return id;
        }, { base, sessions });
      };
      const previous = await visit("private", false);
      const current = await visit("allowed", true);
      expect(await page.evaluate(() => document.referrer)).toContain("/opt-in/private");
      expect(previous).toBeTruthy();
      expect(current).toBeTruthy();
      await expect.poll(async () => {
        const response = await request.post(`${base}/api/sessions?projectId=${projectId}`, {
          headers: { Authorization: `Bearer ${token}` },
          data: {
            fromDate: new Date(Date.now() - 3_600_000).toISOString(),
            toDate: new Date(Date.now() + 60_000).toISOString(),
            pagination: { page: 1, pageSize: 100 },
          },
        });
        expect(response.ok()).toBe(true);
        const { data } = await response.json();
        const attrs = data.find((row: any) => row.id === current)?.attributes;
        return [attrs?.path, attrs?.referrer];
      }, { timeout: 10000 }).toEqual(["/opt-in/allowed", undefined]);
      expect(current).not.toBe(previous);
      expect(await visit("continued", true)).toBe(current);
    });

    for (const framework of ["vanilla", "react", "svelte", "vue"]) {
      test(`${framework} persists linked issues, messages, sessions and real replay`, async ({
        page,
        request,
      }) => {
        const marker = `live-${kind}-${framework}-${Date.now()}`;
        const errors: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        const api = async (path: string, data: any) => {
          const response = await request.post(
            `${base}/api${path}?projectId=${projectId}`,
            { headers: { Authorization: `Bearer ${token}` }, data },
          );
          expect(response.ok(), await response.text()).toBe(true);
          return response.json();
        };
        await page.goto(
          `/${framework}?token=browser-test-token&baseUrl=${encodeURIComponent(base!)}`,
        );
        await page.waitForFunction(() => (window as any).ready);
        await page.evaluate(() => (window as any).sdk.refreshConfig());
        if (kind === "NEW")
          expect(
            await page.evaluate(
              () =>
                (window as any).sdk.getClient().control.settings().signals
                  .custom.mode,
            ),
          ).toBe("stream");
        await page.locator("#private").fill("live-secret-must-be-masked");
        await page.locator("#checkout").click();
        await expect(page.locator("#result")).toHaveText("Checkout completed");
        await page.evaluate(async (marker) => {
          const sdk = (window as any).sdk;
          sdk.setAttribute("test.marker", marker);
          sdk.captureException(new Error(marker));
          sdk.captureMessage(`${marker}-message`);
          sdk.track(marker);
          await sdk.flush();
        }, marker);
        const session = await page.evaluate(() =>
          (window as any).sdk.getClient().currentSessionId(),
        );
        const range = {
          fromDate: new Date(Date.now() - 3600000).toISOString(),
          toDate: new Date(Date.now() + 60000).toISOString(),
          pagination: { page: 1, pageSize: 100 },
        };
        let issue: any;
        await expect
          .poll(
            async () => {
              const result = await api("/exception-stack-traces", range);
              issue = result.data.find(
                (e: any) =>
                  e.stackTrace.includes(marker) &&
                  !e.stackTrace.includes(`${marker}-message`),
              );
              return (
                Boolean(issue) &&
                result.data.some((e: any) =>
                  e.stackTrace.includes(`${marker}-message`),
                )
              );
            },
            { timeout: 20000 },
          )
          .toBe(true);
        await expect
          .poll(
            async () => {
              const detail = await api(
                `/exception-stack-traces/${issue.exceptionHash}`,
                range,
              );
              return JSON.stringify(detail.sessionRecording);
            },
            { timeout: 20000 },
          )
          .toContain("Checkout completed");
        const detail = await api(
          `/exception-stack-traces/${issue.exceptionHash}`,
          range,
        );
        expect(detail.sessionId).toBe(session);
        expect(JSON.stringify(detail.sessionRecording)).not.toContain(
          "live-secret-must-be-masked",
        );
        const sessions = await api("/sessions", range);
        expect(sessions.data.some((s: any) => s.id === session)).toBe(true);
        if (kind === "NEW") {
          const logs = await api("/logs", {
            ...range,
            attributeFilters: [
              { scope: "log", key: "event.name", value: marker },
            ],
          });
          expect(
            logs.data.some(
              (l: any) => l.logAttributes["event.name"] === marker,
            ),
          ).toBe(true);
        }
        await page.evaluate(() => (window as any).sdk.shutdown());
        expect(errors).toEqual([]);
      });
    }

    if (kind === "NEW") {
      const fixture = `/vanilla?token=browser-test-token&baseUrl=${encodeURIComponent(base!)}`;

      test("the last replay events reach Traceway when closing with large pictures", async ({ page, request }) => {
        const options = {
          sessionRecording: true,
          replayImages: "always",
          collection: { replay: { mode: "stream", images: "always", sessionSampleRate: 1 } },
        };
        await page.goto(fixture + "&options=" + encodeURIComponent(JSON.stringify(options)));
        await page.waitForFunction(() => (window as any).ready);
        await page.evaluate(() => (window as any).sdk.refreshConfig());
        await page.waitForFunction(() => {
          const replay = (window as any).sdk.getClient().replay;
          return replay.currentMode() === "stream" && replay.recorder.isRecording();
        });
        const { session, start } = await page.evaluate(async () => {
          const sdk = (window as any).sdk;
          const client = sdk.getClient();
          const session = client.currentSessionId();
          const start = new Date(client.sessions.current().startedAtMs).toISOString();
          await sdk.flush();
          // Two independently textured images make the compressed clip too
          // large for keepalive, without exceeding the recorder's copy limit.
          for (let seed of [123, 456]) {
            const canvas = document.createElement("canvas");
            canvas.width = canvas.height = 280;
            const context = canvas.getContext("2d")!;
            const pixels = context.createImageData(280, 280);
            for (let i = 0; i < pixels.data.length; i++) {
              seed ^= seed << 13;
              seed ^= seed >>> 17;
              seed ^= seed << 5;
              pixels.data[i] = i % 4 === 3 ? 255 : seed & 255;
            }
            context.putImageData(pixels, 0, 0);
            const image = new Image(280, 280);
            image.src = canvas.toDataURL();
            await image.decode();
            document.body.append(image);
            await new Promise(requestAnimationFrame);
          }
          // Copies are taken only for full snapshots, including the one taken on resume.
          // Make the fixture size independent of the test machine’s canvas speed.
          client.replay.recorder.images.budgetMs = 1000;
          client.replay.onVisible();
          document.querySelector("#result")!.textContent = "Reached the last checkout step";
          return { session, start };
        });
        await page.waitForFunction(() => {
          const recorder = (window as any).sdk.getClient().replay.recorder;
          return recorder.current.images.unsent() > 65_536 &&
            JSON.stringify(recorder.peekCurrent()).includes("Reached the last checkout step");
        });
        // Closing gives a Worker no guarantee it will get another turn.
        // Leave the tab alive so we can inspect the real server's answer.
        await page.evaluate(() => {
          (window as any).sdk.getClient().recordings.gzipOffThread = () => new Promise(() => {});
          window.dispatchEvent(new Event("pagehide"));
        });
        let saved = "";
        await expect.poll(async () => {
          const url = base + "/api/sessions/" + session + "/recording";
          const reply = await request.get(url, {
            headers: { Authorization: "Bearer " + token }, params: { projectId, startedAt: start },
          });
          if (reply.ok()) saved = JSON.stringify((await reply.json()).events);
          return saved.includes("Reached the last checkout step");
        }, { timeout: 10_000 }).toBe(true);
        expect(saved).not.toContain("data:image/");
      });

      test("disabling replay drops a recording still being compressed", async ({
        page,
        request,
      }) => {
        const uploads: string[] = [];
        page.on("request", (r) => {
          if (r.method() === "POST" && r.url().endsWith("/recordings"))
            uploads.push(r.url());
        });
        await page.goto(fixture);
        await page.waitForFunction(() => (window as any).ready);
        await page.evaluate(async () => {
          const w = window as any;
          await w.sdk.refreshConfig();
          // Hold just the worker response. The policy arrives through real OpAMP.
          const transport = w.sdk.getClient().recordings;
          const gzip = transport.gzipOffThread.bind(transport);
          transport.gzipOffThread = async (text: string) => {
            await new Promise((resolve) => {
              w.finishCompression = resolve;
            });
            return gzip(text);
          };
        });
        await page.locator("#error").click();
        await page.waitForFunction(
          () => (window as any).finishCompression !== undefined,
        );
        const rules = base + "/api/sdk-config/rules";
        const headers = { Authorization: "Bearer " + token };
        const rule = await request.post(`${rules}?projectId=${projectId}`, {
          headers,
          data: {
            name: "Pause replay",
            enabled: true,
            conditions: {},
            settings: { replay: { mode: "off" } },
          },
        });
        expect(rule.ok()).toBe(true);
        const id = (await rule.json()).id;
        try {
          await page.evaluate(() => (window as any).sdk.refreshConfig());
          expect(
            await page.evaluate(() =>
              (window as any).sdk.getClient().replay.currentMode(),
            ),
          ).toBe("off");
          await page.evaluate(async () => {
            const w = window as any;
            w.finishCompression();
            await w.sdk.shutdown();
          });
          expect(uploads).toEqual([]);
        } finally {
          const removed = await request.delete(
            `${rules}/${id}?projectId=${projectId}`,
            { headers },
          );
          expect(removed.ok()).toBe(true);
        }
      });


      test("evicts the oldest recording if a retry would exceed the queue limit", async ({ page }) => {
        let reply!: () => void;
        const blocked = new Promise<void>(resolve => { reply = resolve; });
        const saved: number[] = [];
        let first = true;
        await page.route("**/api/recordings", async route => {
          if (route.request().method() !== "POST") return route.continue();
          if (first) {
            first = false;
            await blocked;
            return route.fulfill({
              status: 429,
              headers: { "Retry-After": "1", "Access-Control-Allow-Origin": "*", "Access-Control-Expose-Headers": "Retry-After" },
            });
          }
          const result = await route.fetch();
          saved.push(result.status());
          await route.fulfill({ response: result });
        });
        await page.goto(fixture);
        await page.waitForFunction(() => (window as any).ready);
        await page.evaluate(() => (window as any).sdk.refreshConfig());
        const enqueue = ({ from, to }: { from: number; to: number }) => {
          const client = (window as any).sdk.getClient();
          const sessionId = client.currentSessionId();
          for (let i = from; i <= to; i++) {
            const timestamp = Date.now();
            client.recordings.send([{
              sessionId,
              segmentIndex: i,
              events: [{ type: 4, timestamp, data: { href: location.origin, width: 800, height: 600 } }],
            }]);
          }
        };
        await page.evaluate(enqueue, { from: 0, to: 0 });
        await expect.poll(() => first).toBe(false);
        await page.evaluate(enqueue, { from: 1, to: 20 });
        // Let the extra sends schedule their drain before the first upload fails.
        await page.evaluate(() => new Promise<void>(resolve => setTimeout(resolve, 0)));
        reply();
        const state = await page.evaluate(async () => {
          const transport = (window as any).sdk.getClient().recordings;
          await transport.inFlight;
          return { pending: transport.pending(), failed: transport.failedSegments };
        });
        await expect.poll(() => saved.length, { timeout: 10_000 }).toBeGreaterThanOrEqual(20);
        await page.evaluate(() => (window as any).sdk.shutdown());
        expect(state).toEqual({ pending: 20, failed: 1 });
        expect(saved).toEqual(Array(20).fill(200));
      });

      for (const action of ["flush", "shutdown"]) {
        test(`replay honors Retry-After on ${action}`, async ({ page }) => {
          const attempts: number[] = [];
          const accepted: number[] = [];
          await page.route("**/api/recordings", async (route) => {
            if (route.request().method() !== "POST") return route.continue();
            attempts.push(Date.now());
            if (action === "shutdown" || attempts.length === 1) {
              return route.fulfill({
                status: 429,
                headers: {
                  "Retry-After": "1",
                  "Access-Control-Allow-Origin": "*",
                  "Access-Control-Expose-Headers": "Retry-After",
                },
              });
            }
            const result = await route.fetch();
            accepted.push(result.status());
            await route.fulfill({ response: result });
          });
          await page.goto(fixture);
          await page.waitForFunction(() => (window as any).ready);
          await page.evaluate(() => (window as any).sdk.refreshConfig());
          await page.locator("#error").click();
          await page.evaluate(
            (action) => (window as any).sdk[action](),
            action,
          );
          if (action === "shutdown") {
            // Keep the page alive past the retry deadline to catch a surviving timer.
            await page.waitForTimeout(1250);
            expect(attempts).toHaveLength(1);
            expect(accepted).toHaveLength(0);
          } else {
            await expect.poll(() => accepted).toEqual([200]);
            expect(attempts).toHaveLength(2);
            expect(attempts[1]! - attempts[0]!).toBeGreaterThanOrEqual(990);
            await page.evaluate(() => (window as any).sdk.shutdown());
          }
        });
      }
    }
  });
}
