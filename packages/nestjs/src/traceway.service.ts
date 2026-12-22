import { Inject, Injectable } from "@nestjs/common";
import {
  init,
  shutdown,
  captureException,
  captureExceptionWithAttributes,
  captureMessage,
  captureMetric,
  captureMetricWithTags,
  startSpan,
  endSpan,
  measureTask,
  setTraceAttribute,
  setTraceAttributes,
  getTraceId,
  getTraceContext,
  withTraceContext,
  type SpanHandle,
  type TraceContextOptions,
} from "@tracewayapp/backend";
import { TRACEWAY_MODULE_OPTIONS } from "./traceway.constants.js";
import type { TracewayModuleOptions } from "./traceway.interfaces.js";

@Injectable()
export class TracewayService {
  constructor(
    @Inject(TRACEWAY_MODULE_OPTIONS)
    private readonly options: TracewayModuleOptions,
  ) {}

  initialize(): void {
    init(this.options.connectionString, {
      debug: this.options.debug,
      version: this.options.version,
      serverName: this.options.serverName,
      sampleRate: this.options.sampleRate,
      errorSampleRate: this.options.errorSampleRate,
    });
  }

  async shutdownAsync(): Promise<void> {
    await shutdown();
  }

  captureException(error: Error): void {
    captureException(error);
  }

  captureExceptionWithAttributes(
    error: Error,
    attributes?: Record<string, string>,
    traceId?: string,
  ): void {
    captureExceptionWithAttributes(error, attributes, traceId);
  }

  captureMessage(msg: string, attributes?: Record<string, string>): void {
    captureMessage(msg, attributes);
  }

  captureMetric(name: string, value: number): void {
    captureMetric(name, value);
  }

  captureMetricWithTags(
    name: string,
    value: number,
    tags: Record<string, string>,
  ): void {
    captureMetricWithTags(name, value, tags);
  }

  startSpan(name: string): SpanHandle {
    return startSpan(name);
  }

  endSpan(span: SpanHandle, addToContext: boolean = true): void {
    endSpan(span, addToContext);
  }

  measureTask<T>(title: string, fn: () => Promise<T>): Promise<T>;
  measureTask<T>(title: string, fn: () => T): T;
  measureTask<T>(title: string, fn: () => T | Promise<T>): T | Promise<T> {
    return measureTask(title, fn as () => T);
  }

  setTraceAttribute(key: string, value: string): void {
    setTraceAttribute(key, value);
  }

  setTraceAttributes(attributes: Record<string, string>): void {
    setTraceAttributes(attributes);
  }

  getTraceId(): string | undefined {
    return getTraceId();
  }

  getTraceContext() {
    return getTraceContext();
  }

  withTraceContext<T>(options: TraceContextOptions, fn: () => T): T {
    return withTraceContext(options, fn);
  }

  getOptions(): TracewayModuleOptions {
    return this.options;
  }
}
