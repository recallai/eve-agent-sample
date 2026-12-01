import type { MessageResult } from "eve/client";

/** Only messages written by this app may be returned to a browser or spoken in a meeting. */
export class ServiceError extends Error {
  readonly status: number;

  constructor(message: string, status = 502) {
    super(message);
    this.status = status;
  }
}

export function publicError(error: unknown): string {
  return error instanceof ServiceError
    ? error.message
    : "The meeting service could not complete this operation. Check its terminal and the organizer's job queue.";
}

export function providerError(provider: string, status?: number): ServiceError {
  const credentials = provider.startsWith("Recall")
    ? "RECALL_API_KEY and RECALL_REGION"
    : provider === "AssemblyAI"
      ? "ASSEMBLY_API_KEY"
      : provider === "OpenAI GPT-Live"
        ? "OPENAI_API_KEY and access to gpt-live-1"
        : null;
  if (status === 401 || status === 403)
    return new ServiceError(
      credentials
        ? `${provider} rejected authentication or access. Check ${credentials} in the meeting service.`
        : `${provider} rejected access. Check the source permissions or download URL.`,
      502,
    );
  if (status === 402)
    return new ServiceError(
      `${provider} requires billing or credits. Check the provider account's billing settings.`,
    );
  if (status === 429)
    return new ServiceError(
      `${provider} has reached a rate or quota limit. Check account limits before trying again.`,
      429,
    );
  if (status === 408 || status === 504)
    return new ServiceError(
      `${provider} timed out. Check connectivity and provider status. Inspect the provider before repeating a request that could create or change something.`,
      504,
    );
  if (status === undefined)
    return new ServiceError(
      `Could not reach ${provider}. Check the meeting service's outbound network connection and provider status.`,
    );
  return new ServiceError(
    `${provider} rejected the request (HTTP ${status}). Check its configuration and provider status before retrying.`,
  );
}

export function eveConnectionError(error: unknown): ServiceError {
  if (error instanceof ServiceError) return error;
  const failure = error as { status?: number; code?: string; name?: string } | null;
  if (failure?.status === 401 || failure?.status === 403)
    return new ServiceError(
      "Eve rejected the service credential. Check any EVE_API_KEY override in .env, then restart with npm start so both services receive the same key.",
    );
  if (failure?.code === "session_stranded" || failure?.status === 404)
    return new ServiceError(
      "Eve could not find a usable session or route. Restart with npm start, then create a new meeting.",
    );
  if (failure?.name === "TimeoutError" || failure?.name === "AbortError")
    return new ServiceError(
      "Eve did not finish within two minutes. Check the terminal for a stalled model or company-source request.",
      504,
    );
  if (failure?.status)
    return new ServiceError(
      `Eve returned HTTP ${failure.status}. Check the terminal; the meeting service could not complete the agent request.`,
    );
  return new ServiceError(
    "Could not connect to Eve. Restart with npm start; it launches Eve automatically. Check the terminal for a startup failure.",
  );
}

interface EveFailure {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export function eveResponseError(result: MessageResult<unknown>): ServiceError {
  const failures = result.events.flatMap((event) =>
    event.type === "step.failed" || event.type === "turn.failed" || event.type === "session.failed"
      ? [event.data]
      : [],
  );
  if (failures.length) return eveTurnError(failures);
  if (result.events.some((event) => event.type === "authorization.required"))
    return new ServiceError(
      "Eve is waiting for company-source authorization. Check the configured connector's app-scoped Vercel Connect grant and project identity. This meeting page cannot complete an interactive sign-in.",
    );
  if (result.inputRequests.length)
    return new ServiceError(
      "Eve requested interactive input that this meeting page cannot collect. Create a new meeting and restate the full question, including any missing details.",
    );
  if (result.events.some((event) => event.type === "turn.cancelled"))
    return new ServiceError("Eve's response was cancelled. Ask the question again.");
  if (result.status === "completed")
    return new ServiceError(
      "Eve finished without the structured answer this app requires. Check the selected model's structured-output support and the Eve terminal.",
    );
  return new ServiceError(
    "Eve stopped without an answer or a specific error. Check the terminal's [meeting-error] eve.failed details and nearby model errors. If this meeting previously failed, create a new meeting and restate the full question.",
  );
}

/** Inspect failure metadata to choose a fixed message; never echo provider text or details. */
export function eveTurnError(failures: EveFailure[]): ServiceError {
  if (failures.some((failure) => failure.code === "OUTPUT_SCHEMA_NOT_FULFILLED"))
    return new ServiceError(
      "Eve's model did not return the required structured result (OUTPUT_SCHEMA_NOT_FULFILLED). Check the request's output schema and eve__reply instructions.",
    );
  for (const failure of failures) {
    const details = failure.details ?? {};
    const signals = [
      failure.code,
      failure.message,
      details.name,
      details.semanticErrorId,
      details.gatewayName,
      details.gatewayType,
      details.apiErrorMessage,
      details.upstreamType,
      details.upstreamMessage,
    ]
      .filter((value) => typeof value === "string")
      .join(" ");
    if (!/gateway|AI_GATEWAY_API_KEY/i.test(signals)) continue;
    if (/auth|credential|api.key/i.test(signals))
      return new ServiceError(
        "Vercel AI Gateway rejected or is missing model credentials. Check AI_GATEWAY_API_KEY in .env (or refresh Vercel identity with vercel env pull), then restart with npm start.",
      );
    if (/credit|billing|budget|insufficient.funds|quota_for_entity/i.test(signals))
      return new ServiceError(
        "Vercel AI Gateway could not run the model because of billing, credits, or a spending limit. Check AI Gateway credits and limits on the team that owns AI_GATEWAY_API_KEY.",
      );
    if (/model.?not.?found|model.*unavailable|free.tier.*model/i.test(signals))
      return new ServiceError(
        "Vercel AI Gateway cannot use the selected model. Check EVE_MODEL and the project's model access in .env.",
      );
    if (/rate.?limit|quota/i.test(signals))
      return new ServiceError(
        "Vercel AI Gateway rate-limited the model request. Wait before trying again and check the project's limits.",
        429,
      );
    if (/timeout|timed.out|overload/i.test(signals))
      return new ServiceError(
        "Vercel AI Gateway or its model provider timed out or is overloaded. Check provider status and try again shortly.",
        504,
      );
    return new ServiceError(
      "Eve could not complete its Vercel AI Gateway request. Check the app's network access, AI_GATEWAY_API_KEY, and EVE_MODEL; the terminal has further diagnostics.",
    );
  }
  return new ServiceError(
    "Eve could not complete the agent request. Check the terminal for the model or company-source failure, including model credentials and Vercel Connect grants.",
  );
}
