import type { Actions } from "../../server/src/actions";
type ActionName = keyof typeof Actions;
type RequestOf<K extends ActionName> = (typeof Actions)[K] extends { request: { _output: infer T } } ? T : never;
type ResponseOf<K extends ActionName> = (typeof Actions)[K] extends { response: { _output: infer T } } ? T : never;
let API_URL = String((import.meta as any).env?.VITE_API_URL ?? "");
while (API_URL.endsWith("/")) API_URL = API_URL.slice(0, -1);
// Temporary shim (2026-12-09): the Railway service was renamed, so the
// stale VITE_API_URL value below no longer resolves. Rewrite only that
// exact value; a correctly set VITE_API_URL is untouched. Remove this
// once VITE_API_URL is corrected in Vercel and the site is redeployed.
if (API_URL === "https://0-9-production.up.railway.app") {
  API_URL = "https://endingworldlottery.up.railway.app";
}
// Fail loudly instead of silently calling the same origin: with an empty
// VITE_API_URL every action used to POST to Vercel itself, 404, and surface
// only as the generic "The request could not be completed." VITE_API_URL
// is inlined at build time, so a missing value here means the deployment
// was built without it and needs a rebuild with it set.
if (!API_URL) {
  console.error("VITE_API_URL is not set. Set it to the backend URL (for example https://0-9-production.up.railway.app) and rebuild.");
}
// Mutations where duplicate execution would corrupt state. Every one
// carries an idempotency key; the key is retained for the same payload
// until success, so a manual retry after a timeout/lost response reuses
// it and the backend returns the original result instead of re-executing.
// Player keyed actions only: admin action names must not appear in the
// initial player bundle. Admin mutations opt in with { idempotent: true }
// from the lazy admin chunk instead.
const KEYED_ACTIONS = new Set(["placeBuy", "requestWithdrawal", "qrSend"]);
const READ_ACTIONS = new Set([
  "checkAccount", "getSession", "getState", "getLastResults",
  "getResultsByDate", "getWallet", "getNotifications", "getMyPayCode",
  "getOperationStatus",
]);
const inFlightCalls = new Map<string, Promise<unknown>>();
const retainedKeys = new Map<string, string>();
export type ApiCallOptions = { signal?: AbortSignal; timeoutMs?: number; retries?: number; idempotent?: boolean };

export class ApiError extends Error {
  status: number;
  retryable: boolean;
  ambiguous: boolean;
  retryAfterMs: number | null;
  constructor(message: string, init: { status?: number; retryable?: boolean; ambiguous?: boolean; retryAfterMs?: number | null } = {}) {
    super(message);
    this.name = "ApiError";
    this.status = init.status ?? 0;
    this.retryable = init.retryable ?? false;
    this.ambiguous = init.ambiguous ?? false;
    this.retryAfterMs = init.retryAfterMs ?? null;
  }
}

function timeoutFor(action: string, options?: ApiCallOptions): number {
  if (options?.timeoutMs) return options.timeoutMs;
  if (options?.idempotent) return 30_000;
  if (KEYED_ACTIONS.has(action)) return 30_000;
  return 20_000;
}

async function callWithRetry<K extends ActionName>(
  action: K,
  args: RequestOf<K>,
  options?: ApiCallOptions,
): Promise<ResponseOf<K>> {
  const name = String(action);
  const safeToRetry = READ_ACTIONS.has(name) || KEYED_ACTIONS.has(name) || options?.idempotent === true || options?.retries !== undefined || Boolean((args as Record<string, unknown>).idempotencyKey);
  const maxRetries = safeToRetry ? (options?.retries ?? 2) : 0;
  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await callActionOnce(action, args, options);
    } catch (error) {
      lastError = error;
      if (options?.signal?.aborted) throw error;
      const apiError = error instanceof ApiError ? error : null;
      if (!apiError?.retryable || attempt === maxRetries) throw error;
      const backoff = Math.min(4000, 400 * 2 ** attempt);
      const jitter = Math.floor(Math.random() * 250);
      const wait = apiError.retryAfterMs ?? backoff + jitter;
      await new Promise((resolve) => setTimeout(resolve, wait));
      if (options?.signal?.aborted) throw error;
    }
  }
  throw lastError;
}

async function callAction<K extends ActionName>(action: K, args: RequestOf<K>, options?: ApiCallOptions): Promise<ResponseOf<K>> {
  const name = String(action);
  if (KEYED_ACTIONS.has(name) || options?.idempotent) {
    const supplied = (args as Record<string, unknown>).idempotencyKey as string | undefined;
    const payloadKey = `${name}:${JSON.stringify({ ...(args as Record<string, unknown>), idempotencyKey: undefined })}`;
    const key = supplied ?? retainedKeys.get(payloadKey) ?? crypto.randomUUID();
    if (!supplied) retainedKeys.set(payloadKey, key);
    const withKey = { ...(args as Record<string, unknown>), idempotencyKey: key };
    const flightKey = `${name}:${JSON.stringify(withKey)}`;
    const existing = inFlightCalls.get(flightKey);
    if (existing) return existing as Promise<ResponseOf<K>>;
    const promise = callWithRetry(action, withKey as RequestOf<K>, options)
      .then((result) => {
        retainedKeys.delete(payloadKey);
        return result;
      })
      .finally(() => inFlightCalls.delete(flightKey));
    inFlightCalls.set(flightKey, promise);
    return promise;
  }
  if (READ_ACTIONS.has(name) && !options?.signal) {
    const flightKey = `${name}:${JSON.stringify(args)}`;
    const existing = inFlightCalls.get(flightKey);
    if (existing) return existing as Promise<ResponseOf<K>>;
    const promise = callWithRetry(action, args, options)
      .finally(() => inFlightCalls.delete(flightKey));
    inFlightCalls.set(flightKey, promise);
    return promise;
  }
  return callWithRetry(action, args, options);
}

async function callActionOnce<K extends ActionName>(action: K, args: RequestOf<K>, options?: ApiCallOptions): Promise<ResponseOf<K>> {
  if (!API_URL) {
    throw new ApiError("The game server address (VITE_API_URL) is not configured in this build. Please tell the site owner to set VITE_API_URL and redeploy.");
  }
  const name = String(action);
  const isMutation = !READ_ACTIONS.has(name);
  let response: Response;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutFor(name, options));
  const onExternalAbort = () => controller.abort();
  options?.signal?.addEventListener("abort", onExternalAbort, { once: true });
  try {
    response = await fetch(`${API_URL}/api/actions/${name}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(args),
      signal: controller.signal,
    });
  } catch (error) {
    if (options?.signal?.aborted) throw error;
    if (controller.signal.aborted) {
      // A client timeout does not prove the server rolled back. For a
      // keyed mutation the same-key retry / operation-status lookup
      // recovers the original result.
      throw new ApiError(
        isMutation
          ? "The server took too long to respond. Your request may already have completed — retrying safely with the same reference."
          : "The game server took too long to respond. Please try again.",
        { retryable: true, ambiguous: isMutation },
      );
    }
    throw new ApiError(
      "Could not reach the game server — no response arrived. Check that the API is running and that its hosting edge is not blocking API calls (Railway: Under Attack Mode must be OFF for an API-only service).",
      { retryable: true, ambiguous: isMutation },
    );
  } finally {
    clearTimeout(timer);
    options?.signal?.removeEventListener("abort", onExternalAbort);
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const retryAfter = response.headers.get("retry-after");
    const retryAfterMs = retryAfter
      ? Number.isFinite(Number(retryAfter))
        ? Number(retryAfter) * 1000
        : Math.max(0, Date.parse(retryAfter) - Date.now())
      : null;
    throw new ApiError(payload?.error || "The request could not be completed.", {
      status: response.status,
      retryable: response.status === 429 || response.status >= 500,
      ambiguous: false,
      retryAfterMs,
    });
  }
  return payload as ResponseOf<K>;
}
export const api = new Proxy({}, { get: (_target, action: string) => (args: unknown, options?: ApiCallOptions) => callAction(action as ActionName, args as never, options) }) as {
  [K in ActionName]: (args: RequestOf<K>, options?: ApiCallOptions) => Promise<ResponseOf<K>>
};
export type ApiRequest<K extends ActionName> = RequestOf<K>;
export type ApiResponse<TApi, K extends ActionName> = ResponseOf<K>;
