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
async function callAction<K extends ActionName>(action: K, args: RequestOf<K>): Promise<ResponseOf<K>> {
  if (!API_URL) {
    throw new Error("The game server address (VITE_API_URL) is not configured in this build. Please tell the site owner to set VITE_API_URL and redeploy.");
  }
  // No credentials:"include": auth is a bearer token in the JSON body /
  // localStorage, not a cookie, so sending credentials only adds a CORS
  // failure mode with no benefit.
  // A fetch() that throws means NO HTTP response arrived at all (network
  // failure, preflight blocked, or the request turned away at an edge/WAF
  // before it reached the API). That is a different failure from an HTTP
  // error, so say so plainly instead of surfacing the bare
  // "Failed to fetch": on 2026-11-28 live signup failed exactly this way
  // while GET /health worked — the API was healthy, but Railway's edge
  // was turning API calls away (see DEPLOYMENT.md, Railway WAF section).
  let response: Response;
  try {
    response = await fetch(`${API_URL}/api/actions/${String(action)}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(args),
    });
  } catch {
    throw new Error(
      "Could not reach the game server — no response arrived. Check that the API is running and that its hosting edge is not blocking API calls (Railway: Under Attack Mode must be OFF for an API-only service).",
    );
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload?.error || "The request could not be completed.");
  return payload as ResponseOf<K>;
}
export const api = new Proxy({}, { get: (_target, action: string) => (args: unknown) => callAction(action as ActionName, args as never) }) as {
  [K in ActionName]: (args: RequestOf<K>) => Promise<ResponseOf<K>>
};
export type ApiRequest<K extends ActionName> = RequestOf<K>;
export type ApiResponse<TApi, K extends ActionName> = ResponseOf<K>;
