import {
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
  Inject,
  ExceptionFilter,
} from "@nestjs/common";
import type { Request, Response } from "express";
import {
  captureExceptionWithAttributes,
  getTraceId,
  getTraceContext,
} from "@tracewayapp/backend";
import { TRACEWAY_MODULE_OPTIONS } from "./traceway.constants.js";
import type { TracewayModuleOptions } from "./traceway.interfaces.js";

const BODY_LIMIT = 64 * 1024;

function recordJson(attributes: Record<string, string>, key: string, value: unknown): void {
  try {
    const json = JSON.stringify(value);
    if (json !== undefined)
      attributes[key] = key === "body" ? json.slice(0, BODY_LIMIT) : json;
  } catch {
    // Middleware can add circular references or BigInts. Skip just this field.
  }
}

@Catch()
export class TracewayExceptionFilter implements ExceptionFilter {
  constructor(
    @Inject(TRACEWAY_MODULE_OPTIONS)
    private readonly options: TracewayModuleOptions,
  ) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const httpException = this.asHttpException(exception);
    const status = httpException
      ? httpException.getStatus()
      : HttpStatus.INTERNAL_SERVER_ERROR;

    const hostType =
      typeof host.getType === "function" ? host.getType() : "http";
    if (hostType !== "http") {
      if (status >= 500 || !httpException) {
        this.captureError(exception);
      }
      return;
    }

    const ctx = host.switchToHttp();
    const request = ctx.getRequest<Request>();
    const response = ctx.getResponse<Response>();

    if (status >= 500 || !httpException) {
      this.captureError(exception, request);
    }

    if (!response.headersSent) {
      if (httpException) {
        const body = httpException.getResponse();
        response.status(status).json(
          typeof body === "string" ? { statusCode: status, message: body } : body,
        );
      } else {
        response.status(status).json({
          statusCode: status,
          message: "Internal server error",
        });
      }
    }
  }

  private asHttpException(exception: unknown): HttpException | null {
    if (exception instanceof HttpException) {
      return exception;
    }
    if (
      exception !== null &&
      typeof exception === "object" &&
      typeof (exception as HttpException).getStatus === "function" &&
      typeof (exception as HttpException).getResponse === "function"
    ) {
      return exception as HttpException;
    }
    return null;
  }

  private captureError(exception: unknown, request?: Request): void {
    const error =
      exception instanceof Error ? exception : new Error(String(exception));

    const attributes: Record<string, string> = {};
    const traceCtx = getTraceContext();

    if (traceCtx?.attributes) {
      Object.assign(attributes, traceCtx.attributes);
    }

    if (request) {
      attributes["user agent"] =
        typeof request.get === "function" ? request.get("user-agent") || "" : "";

      const recordingFields = this.options.onErrorRecording || [];

      if (recordingFields.includes("url")) {
        attributes["url"] = request.path;
      }

      if (recordingFields.includes("query") && request.query) {
        const query = request.query;
        if (Object.keys(query).length > 0) {
          recordJson(attributes, "query", query);
        }
      }

      if (recordingFields.includes("body")) {
        const contentType =
          typeof request.get === "function"
            ? request.get("content-type") || ""
            : "";
        if (contentType.includes("application/json") && request.body) {
          recordJson(attributes, "body", request.body);
        }
      }

      if (recordingFields.includes("headers") && request.headers) {
        const headers = { ...request.headers };
        delete headers["authorization"];
        delete headers["cookie"];
        recordJson(attributes, "headers", headers);
      }
    }

    const traceId = getTraceId();
    captureExceptionWithAttributes(error, attributes, traceId);
  }
}
