import * as zlib from "zlib";
import {
  nowISO,
  generateUUID,
  msToNanoseconds,
} from "@tracewayapp/core";
import { TypedRing } from "./typed-ring.js";
import type {
  CollectionFrame,
  ExceptionStackTrace,
  MetricRecord,
  Trace,
  Span,
  ReportRequest,
} from "@tracewayapp/core";
import { collectMetrics } from "./metrics.js";

const DEFAULT_UPLOAD_TIMEOUT_MS = 10_000;
const PERMANENT_FAILURE_STATUSES = new Set([400, 401, 403, 413, 422]);

export interface CollectionFrameStoreOptions {
  apiUrl: string;
  token: string;
  debug: boolean;
  maxCollectionFrames: number;
  collectionInterval: number;
  uploadThrottle: number;
  uploadTimeout?: number;
  metricsInterval: number;
  version: string;
  serverName: string;
  sampleRate: number;
  errorSampleRate: number;
}

export class CollectionFrameStore {
  private current: CollectionFrame | null = null;
  private currentSetAt: number = Date.now();
  private sendQueue: TypedRing<CollectionFrame>;
  private lastUploadStarted: number | null = null;
  private inFlight: Promise<void> | null = null;

  private collectionTimer: ReturnType<typeof setInterval> | null = null;
  private metricsTimer: ReturnType<typeof setInterval> | null = null;

  private readonly apiUrl: string;
  private readonly token: string;
  private readonly debug: boolean;
  private readonly collectionInterval: number;
  private readonly uploadThrottle: number;
  private readonly uploadTimeout: number;
  private readonly metricsInterval: number;
  private readonly version: string;
  private readonly serverName: string;

  readonly sampleRate: number;
  readonly errorSampleRate: number;

  constructor(options: CollectionFrameStoreOptions) {
    this.apiUrl = options.apiUrl;
    this.token = options.token;
    this.debug = options.debug;
    this.collectionInterval = options.collectionInterval;
    this.uploadThrottle = options.uploadThrottle;
    this.uploadTimeout = options.uploadTimeout ?? DEFAULT_UPLOAD_TIMEOUT_MS;
    this.metricsInterval = options.metricsInterval;
    this.version = options.version;
    this.serverName = options.serverName;
    this.sampleRate = options.sampleRate;
    this.errorSampleRate = options.errorSampleRate;
    this.sendQueue = new TypedRing<CollectionFrame>(
      options.maxCollectionFrames,
    );

    this.collectionTimer = setInterval(() => {
      this.tick();
    }, this.collectionInterval);
    if (this.collectionTimer && typeof this.collectionTimer.unref === "function") {
      this.collectionTimer.unref();
    }

    this.metricsTimer = setInterval(() => {
      this.collectSystemMetrics();
    }, this.metricsInterval);
    if (this.metricsTimer && typeof this.metricsTimer.unref === "function") {
      this.metricsTimer.unref();
    }
  }

  private tick(): void {
    if (this.current !== null) {
      if (this.currentSetAt < Date.now() - this.collectionInterval) {
        this.rotateCurrentCollectionFrame();
        this.processSendQueue();
      }
    } else if (this.sendQueue.length > 0) {
      this.processSendQueue();
    }
  }

  private ensureCurrent(): CollectionFrame {
    if (this.current === null) {
      this.current = { stackTraces: [], metrics: [], traces: [] };
      this.currentSetAt = Date.now();
    }
    return this.current;
  }

  addException(exception: ExceptionStackTrace): void {
    this.ensureCurrent().stackTraces.push(exception);
  }

  addMetric(metric: MetricRecord): void {
    this.ensureCurrent().metrics.push(metric);
  }

  addTrace(trace: Trace): void {
    this.ensureCurrent().traces.push(trace);
  }

  private rotateCurrentCollectionFrame(): void {
    if (this.current !== null) {
      this.sendQueue.push(this.current);
      this.current = null;
    }
  }

  private processSendQueue(): void {
    if (this.inFlight) return;
    if (
      this.lastUploadStarted === null ||
      this.lastUploadStarted < Date.now() - this.uploadThrottle
    ) {
      this.lastUploadStarted = Date.now();
      const frames = this.sendQueue.readAll();
      if (frames.length > 0) {
        this.triggerUpload(frames);
      }
    }
  }

  private triggerUpload(framesToSend: CollectionFrame[]): void {
    const payload: ReportRequest = {
      collectionFrames: framesToSend,
      appVersion: this.version,
      serverName: this.serverName,
    };

    let jsonData: string;
    try {
      jsonData = JSON.stringify(payload);
    } catch (err) {
      if (this.debug) {
        console.error("Traceway: failed to serialize frames:", err);
      }
      return;
    }

    let gzipped: Uint8Array;
    try {
      gzipped = new Uint8Array(zlib.gzipSync(Buffer.from(jsonData)));
    } catch (err) {
      if (this.debug) {
        console.error("Traceway: failed to gzip:", err);
      }
      return;
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.uploadTimeout);
    if (typeof timeout.unref === "function") {
      timeout.unref();
    }

    const request = fetch(this.apiUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Encoding": "gzip",
        Authorization: `Bearer ${this.token}`,
      },
      body: gzipped as unknown as BodyInit,
      signal: controller.signal,
    })
      .then((resp) => {
        if (resp.status >= 200 && resp.status < 300) {
          this.sendQueue.remove(framesToSend);
        } else if (PERMANENT_FAILURE_STATUSES.has(resp.status)) {
          this.sendQueue.remove(framesToSend);
          if (this.debug) {
            console.error(
              `Traceway: upload permanently rejected with status ${resp.status}`,
            );
          }
        } else if (this.debug) {
          console.error(`Traceway: upload returned status ${resp.status}`);
        }
      })
      .catch((err) => {
        if (this.debug) {
          console.error("Traceway: upload failed:", err);
        }
      })
      .finally(() => {
        clearTimeout(timeout);
        if (this.inFlight === request) {
          this.inFlight = null;
        }
      });
    this.inFlight = request;
  }

  private collectSystemMetrics(): void {
    try {
      const metrics = collectMetrics();
      for (const metric of metrics) {
        this.addMetric(metric);
      }
    } catch (err) {
      if (this.debug) {
        console.error("Traceway: failed to collect metrics:", err);
      }
    }
  }

  async shutdown(timeoutMs?: number): Promise<void> {
    if (this.collectionTimer !== null) {
      clearInterval(this.collectionTimer);
      this.collectionTimer = null;
    }
    if (this.metricsTimer !== null) {
      clearInterval(this.metricsTimer);
      this.metricsTimer = null;
    }

    const deadline =
      timeoutMs !== undefined ? Date.now() + timeoutMs : undefined;
    const raceWithDeadline = async (work: Promise<void>): Promise<void> => {
      if (deadline === undefined) {
        await work;
        return;
      }
      const remaining = Math.max(0, deadline - Date.now());
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          work,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, remaining);
            if (typeof timer.unref === "function") timer.unref();
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    };

    if (this.inFlight !== null) {
      await raceWithDeadline(this.inFlight);
      if (this.inFlight !== null) return;
    }

    this.rotateCurrentCollectionFrame();

    const frames = this.sendQueue.readAll();
    if (frames.length === 0) return;

    const uploadPromise = (async () => {
      const payload: ReportRequest = {
        collectionFrames: frames,
        appVersion: this.version,
        serverName: this.serverName,
      };

      try {
        const jsonData = JSON.stringify(payload);
        const gzipped = new Uint8Array(zlib.gzipSync(Buffer.from(jsonData)));

        const controller = new AbortController();
        const requestTimeout =
          deadline !== undefined
            ? Math.max(0, deadline - Date.now())
            : this.uploadTimeout;
        const timeout = setTimeout(() => controller.abort(), requestTimeout);
        if (typeof timeout.unref === "function") {
          timeout.unref();
        }
        try {
          const resp = await fetch(this.apiUrl, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Content-Encoding": "gzip",
              Authorization: `Bearer ${this.token}`,
            },
            body: gzipped as unknown as BodyInit,
            signal: controller.signal,
          });

          if (
            (resp.status >= 200 && resp.status < 300) ||
            PERMANENT_FAILURE_STATUSES.has(resp.status)
          ) {
            this.sendQueue.remove(frames);
          }
        } finally {
          clearTimeout(timeout);
        }
      } catch (err) {
        if (this.debug) {
          console.error("Traceway: shutdown upload failed:", err);
        }
      }
    })();

    await raceWithDeadline(uploadPromise);
  }
}
