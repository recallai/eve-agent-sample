import axios, { type AxiosRequestConfig, type AxiosResponse } from "axios";

import { providerError } from "./errors.ts";
import { errorLog, networkErrorDetails } from "./debug.ts";

/** Shared HTTP transport for Recall, AssemblyAI, and approved external actions. */
export async function request<T>(name: string, config: AxiosRequestConfig): Promise<T> {
  const response = await send<T>(name, config);
  throwUnlessOk(name, response);
  return response.data;
}

async function send<T>(name: string, config: AxiosRequestConfig): Promise<AxiosResponse<T>> {
  const startedAt = Date.now();
  try {
    return await axios.request<T>({ timeout: 15_000, ...config, validateStatus: () => true });
  } catch (err) {
    const failure = networkErrorDetails(err);
    errorLog("provider.request_failed", {
      provider: name,
      elapsedMs: Date.now() - startedAt,
      ...failure,
    });
    throw providerError(name, failure.timedOut ? 504 : undefined);
  }
}

function throwUnlessOk(name: string, response: AxiosResponse): void {
  if (response.status >= 200 && response.status < 300) return;
  errorLog("provider.http_failed", { provider: name, status: response.status });
  throw providerError(name, response.status);
}

/**
 * Recall's required retry behavior: wait Retry-After on 429, 10 s on 503,
 * and 30 s on 507 (ad-hoc bot pool drained), plus a few seconds of jitter.
 * https://docs.recall.ai/docs/agent-quickstarts
 */
export async function requestWithRecallRetries<T>(
  config: AxiosRequestConfig,
  maxAttempts = 6,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const response = await send<T>("Recall", config);
    const waitSeconds =
      response.status === 429
        ? Number(response.headers["retry-after"] ?? 0)
        : response.status === 503
          ? 10
          : response.status === 507
            ? 30
            : null;
    if (waitSeconds === null || attempt === maxAttempts) {
      throwUnlessOk("Recall", response);
      return response.data;
    }
    const jitter = Math.ceil(Math.random() * 5);
    console.warn(`Recall returned ${response.status}; retrying in ${waitSeconds + jitter} s`);
    await new Promise((resolve) => setTimeout(resolve, (waitSeconds + jitter) * 1000));
  }
}
