import type { Resource } from "./m3u8.js";

export class HttpError extends Error {
  constructor(readonly status: number) {
    super(`The server answered with status ${status}`);
  }
}

export type Progress = (loaded: number, total: number, seconds: number) => void;

const RETRY_DELAYS = [500, 1500, 4000];

export function delay(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
}

/** Tries again after network and server failures, but not after a definite refusal. */
export async function retry<T>(action: () => Promise<T>, signal: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await action();
    } catch (error) {
      signal.throwIfAborted();
      const refused = error instanceof HttpError && error.status < 500 && error.status !== 429;
      if (refused || attempt >= RETRY_DELAYS.length) throw error;
      await delay(RETRY_DELAYS[attempt], signal);
    }
  }
}

export function fetchText(url: string, signal: AbortSignal): Promise<string> {
  return retry(async () => {
    const response = await fetch(url, { signal });
    if (!response.ok) throw new HttpError(response.status);
    return response.text();
  }, signal);
}

export function fetchBytes(
  { url, range }: Resource,
  signal: AbortSignal,
  onProgress?: Progress,
): Promise<Uint8Array<ArrayBuffer>> {
  return retry(async () => {
    const headers: HeadersInit = range
      ? { Range: `bytes=${range.offset}-${range.offset + range.length - 1}` }
      : {};
    const started = performance.now();
    const response = await fetch(url, { signal, headers });
    if (!response.ok) throw new HttpError(response.status);
    // A server that ignores ranges sends the whole file, which would be appended as one segment.
    if (range && response.status !== 206) {
      throw new Error("The server does not support byte ranges");
    }
    const total = range?.length ?? (Number(response.headers.get("Content-Length")) || 0);
    const chunks: Uint8Array[] = [];
    let loaded = 0;
    const reader = response.body!.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.length;
      onProgress?.(loaded, total, (performance.now() - started) / 1000);
    }
    if (total && loaded < total) throw new Error("The connection was cut off");
    const data = new Uint8Array(loaded);
    let position = 0;
    for (const chunk of chunks) {
      data.set(chunk, position);
      position += chunk.length;
    }
    return data;
  }, signal);
}
