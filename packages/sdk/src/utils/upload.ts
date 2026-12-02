import { NetworkError, RateLimitError } from "../errors";
import { parseRetryAfterSeconds } from "./fetch";

function checkPutStatus(status: number, statusText: string, retryAfter?: string | null) {
  if (status >= 200 && status < 300) return;
  if (status === 429) {
    throw new RateLimitError(
      "파일 업로드 요청 한도를 초과했습니다.",
      status,
      undefined,
      parseRetryAfterSeconds(retryAfter),
    );
  }
  throw new NetworkError(`파일 업로드에 실패했습니다: ${statusText || status}`);
}

function putWithProgress(
  url: string,
  body: ArrayBuffer,
  contentType: string,
  signal: AbortSignal,
  idleTimeout: number,
  onProgress?: (percent: number) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let lastLoaded = 0;

    const clearIdle = () => clearTimeout(idleTimer);
    const abort = () => xhr.abort();
    const cleanup = () => {
      clearIdle();
      signal.removeEventListener("abort", abort);
    };
    const startIdle = () => {
      clearIdle();
      idleTimer = setTimeout(() => {
        cleanup();
        reject(new NetworkError("파일 업로드 진행이 중단되어 시간이 초과되었습니다."));
        xhr.abort();
      }, idleTimeout);
    };

    xhr.open("PUT", url);
    xhr.setRequestHeader("Content-Type", contentType);
    xhr.upload.onprogress = (event) => {
      if (event.loaded <= lastLoaded) return;
      lastLoaded = event.loaded;
      startIdle();
      if (event.lengthComputable && event.loaded < event.total) {
        onProgress?.(Math.floor(event.loaded / event.total * 100));
      }
    };
    xhr.upload.onloadend = clearIdle;
    xhr.onload = () => {
      cleanup();
      try {
        checkPutStatus(xhr.status, xhr.statusText, xhr.getResponseHeader("Retry-After"));
        resolve();
      } catch (error) {
        reject(error);
      }
    };
    xhr.onerror = xhr.onabort = () => {
      cleanup();
      reject(new NetworkError("파일 업로드 연결이 중단되었습니다."));
    };

    if (signal.aborted) {
      reject(new NetworkError("요청이 취소되었습니다."));
      return;
    }
    signal.addEventListener("abort", abort, { once: true });
    startIdle();
    try {
      xhr.send(body);
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}

export async function putFile(
  url: string,
  body: ArrayBuffer,
  contentType: string,
  signal: AbortSignal,
  idleTimeout: number,
  onProgress?: (percent: number) => void,
): Promise<void> {
  if (typeof XMLHttpRequest === "function") {
    return putWithProgress(url, body, contentType, signal, idleTimeout, onProgress);
  }
  const response = await fetch(url, {
    method: "PUT",
    headers: { "Content-Type": contentType },
    body,
    signal,
  });
  await response.body?.cancel().catch(() => undefined);
  checkPutStatus(response.status, response.statusText, response.headers?.get("Retry-After"));
}
