type RetryableFetchOptions = RequestInit & {
  timeoutMs?: number;
  retries?: number;
  retryDelayMs?: number;
};

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_RETRIES = 1;
const DEFAULT_RETRY_DELAY_MS = 500;
const RETRYABLE_STATUS_CODES = new Set([408, 409, 425, 429, 500, 502, 503, 504]);

export async function fetchWithRetry(url: string, options: RetryableFetchOptions = {}): Promise<Response> {
  const retries = Math.max(0, Number(options.retries ?? DEFAULT_RETRIES));
  const retryDelayMs = Math.max(0, Number(options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS));
  let lastError: unknown = null;

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const response = await fetchWithTimeout(url, options);

      if (!isRetryableStatus(response.status) || attempt >= retries) {
        return response;
      }

      await response.body?.cancel().catch(() => undefined);
      await delay(retryDelayMs * (attempt + 1));
    } catch (error) {
      lastError = error;

      if (!isRetryableFetchError(error) || attempt >= retries) {
        throw error;
      }

      await delay(retryDelayMs * (attempt + 1));
    }
  }

  throw lastError instanceof Error ? lastError : new Error("fetch failed");
}

export async function fetchWithTimeout(url: string, options: RetryableFetchOptions = {}): Promise<Response> {
  const timeoutMs = Math.max(1, Number(options.timeoutMs ?? DEFAULT_TIMEOUT_MS));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const { timeoutMs: _timeoutMs, retries: _retries, retryDelayMs: _retryDelayMs, signal: _signal, ...fetchOptions } = options;

  try {
    return await fetch(url, {
      ...fetchOptions,
      signal: controller.signal
    });
  } catch (error) {
    if (isAbortError(error)) {
      throw new Error(`fetch timeout after ${timeoutMs}ms: ${url}`);
    }

    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function isRetryableStatus(status: number): boolean {
  return RETRYABLE_STATUS_CODES.has(status);
}

function isRetryableFetchError(error: unknown): boolean {
  if (isAbortError(error)) {
    return true;
  }

  const message = error instanceof Error ? error.message : String(error || "");
  return /timeout|network|socket|econnreset|etimedout|eai_again|fetch failed/i.test(message);
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function delay(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }

  return new Promise((resolve) => setTimeout(resolve, ms));
}
