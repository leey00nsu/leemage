import {
  LeemageError,
  NetworkError,
  PermissionDeniedError,
  RateLimitError,
} from "../errors";
import type { ErrorResponse, RequestDeadlineOptions } from "../types/api";
import { resolveTimeouts, validateTimeout, withDeadline } from "./timeouts";

export interface FetchClientOptions {
  baseUrl: string;
  apiKey: string;
  timeout?: number;
  defaultTimeout?: number;
  allowInsecureHttp?: boolean;
}

type PostOptions = RequestDeadlineOptions & { defaultTimeout?: number };

export interface RequestOptions extends PostOptions {
  method?: "GET" | "POST" | "PUT" | "DELETE" | "PATCH";
  body?: unknown;
  headers?: Record<string, string>;
}

/**
 * HTTP 클라이언트 래퍼
 */
export class FetchClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeout?: number;
  private readonly defaultTimeout: number;

  constructor(options: FetchClientOptions) {
    let parsedBaseUrl: URL;
    try {
      parsedBaseUrl = new URL(options.baseUrl);
    } catch {
      throw new Error("baseUrl은 올바른 절대 URL이어야 합니다.");
    }

    const isHttps = parsedBaseUrl.protocol === "https:";
    const isHttp = parsedBaseUrl.protocol === "http:";
    if (!isHttps && !(options.allowInsecureHttp && isHttp)) {
      throw new Error(
        "보안을 위해 baseUrl은 https 프로토콜이어야 합니다. 로컬 개발 환경에서는 allowInsecureHttp 옵션을 사용할 수 있습니다.",
      );
    }

    this.baseUrl = parsedBaseUrl.toString().replace(/\/$/, "");
    this.apiKey = options.apiKey;
    this.timeout = options.timeout === undefined ? undefined : validateTimeout(options.timeout);
    this.defaultTimeout = options.defaultTimeout ?? resolveTimeouts().apiMs;
  }

  /**
   * API 요청 실행
   */
  async request<T>(path: string, options: RequestOptions = {}): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const { method = "GET", body, headers = {} } = options;
    const normalizedHeaders = this.createRequestHeaders(body, headers);

    const timeout = options.timeout ?? this.timeout ?? options.defaultTimeout ?? this.defaultTimeout;

    try {
      return await withDeadline(timeout, options.signal, "요청 시간이 초과되었습니다.", async (signal) => {
        const response = await fetch(url, {
          method,
          headers: normalizedHeaders,
          body: body ? JSON.stringify(body) : undefined,
          signal,
        });

        if (!response.ok) {
          const errorData = await this.parseErrorResponse(response);
          const retryAfter = parseRetryAfterSeconds(response.headers?.get?.("retry-after"));

          if (response.status === 403) {
            throw new PermissionDeniedError(
              errorData.message,
              response.status,
              errorData.errors,
            );
          }

          if (response.status === 429) {
            throw new RateLimitError(
              errorData.message,
              response.status,
              errorData.errors,
              retryAfter,
            );
          }

          throw LeemageError.fromResponse(errorData, response.status);
        }

        // 204 No Content 처리
        if (response.status === 204) {
          return undefined as T;
        }

        const contentLength = response.headers?.get?.("content-length");
        if (contentLength === "0") {
          return undefined as T;
        }

        if (typeof response.text === "function") {
          const responseText = await response.text();
          if (!responseText) {
            return undefined as T;
          }

          try {
            return JSON.parse(responseText) as T;
          } catch {
            return responseText as T;
          }
        }

        if (typeof response.json === "function") {
          return (await response.json()) as T;
        }

        return undefined as T;
      });
    } catch (error) {
      if (error instanceof LeemageError) {
        throw error;
      }

      if (error instanceof Error) {
        if (error.name === "AbortError") {
          throw new NetworkError("요청 시간이 초과되었습니다.");
        }
        throw new NetworkError(error.message);
      }

      throw new NetworkError("알 수 없는 오류가 발생했습니다.");
    }
  }

  private createRequestHeaders(
    body: unknown,
    headers: Record<string, string>,
  ): Record<string, string> {
    const normalizedHeaders: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      ...headers,
    };

    const hasContentTypeHeader = Object.keys(normalizedHeaders).some(
      (key) => key.toLowerCase() === "content-type",
    );

    if (body !== undefined && !hasContentTypeHeader) {
      normalizedHeaders["Content-Type"] = "application/json";
    }

    return normalizedHeaders;
  }

  private async parseErrorResponse(response: Response): Promise<ErrorResponse> {
    const defaultError: ErrorResponse = {
      message: response.statusText || "요청에 실패했습니다.",
    };

    let rawBody = "";
    if (typeof response.text === "function") {
      rawBody = await response.text();
    } else if (typeof response.json === "function") {
      try {
        const parsedJson = (await response.json()) as Partial<ErrorResponse>;
        if (typeof parsedJson.message === "string") {
          return {
            message: parsedJson.message,
            errors: parsedJson.errors,
            code: parsedJson.code,
            limitBytes: parsedJson.limitBytes,
            remaining: parsedJson.remaining,
          };
        }
      } catch {
        return defaultError;
      }
    }

    if (!rawBody) {
      return defaultError;
    }

    try {
      const parsed = JSON.parse(rawBody) as Partial<ErrorResponse>;
      if (typeof parsed.message === "string") {
        return {
          message: parsed.message,
          errors: parsed.errors,
          code: parsed.code,
          limitBytes: parsed.limitBytes,
          remaining: parsed.remaining,
        };
      }
    } catch {
      return {
        message: rawBody,
      };
    }

    return defaultError;
  }

  get<T>(path: string): Promise<T> {
    return this.request<T>(path, { method: "GET" });
  }

  post<T>(path: string, body?: unknown, options?: PostOptions): Promise<T> {
    return this.request<T>(path, { ...options, method: "POST", body });
  }

  patch<T>(path: string, body?: unknown): Promise<T> {
    return this.request<T>(path, { method: "PATCH", body });
  }

  put<T>(path: string, body?: unknown): Promise<T> {
    return this.request<T>(path, { method: "PUT", body });
  }

  delete<T>(path: string): Promise<T> {
    return this.request<T>(path, { method: "DELETE" });
  }
}

export function parseRetryAfterSeconds(value: string | null | undefined): number | undefined {
  const header = value?.trim();
  if (!header) return undefined;
  if (/^\d+$/.test(header)) {
    const seconds = Number(header);
    return Number.isSafeInteger(seconds) ? seconds : undefined;
  }

  if (!/^[a-z]{3,9}[, ]/i.test(header)) return undefined;
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.max(0, Math.ceil((date - Date.now()) / 1000)) : undefined;
}
