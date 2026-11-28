import type { Actions } from "../../server/src/actions";
type ActionName = keyof typeof Actions;
type RequestOf<K extends ActionName> = (typeof Actions)[K] extends { request: { _output: infer T } } ? T : never;
type ResponseOf<K extends ActionName> = (typeof Actions)[K] extends { response: { _output: infer T } } ? T : never;
const API_URL = String((import.meta as any).env?.VITE_API_URL ?? "").replace(/\\/$/, "");
async function callAction<K extends ActionName>(action: K, args: RequestOf<K>): Promise<ResponseOf<K>> {
  const response = await fetch(`${API_URL}/api/actions/${String(action)}`, {
    method: "POST", headers: { "content-type": "application/json" }, credentials: "include", body: JSON.stringify(args),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload?.error || "The request could not be completed.");
  return payload as ResponseOf<K>;
}
export const api = new Proxy({}, { get: (_target, action: string) => (args: unknown) => callAction(action as ActionName, args as never) }) as {
  [K in ActionName]: (args: RequestOf<K>) => Promise<ResponseOf<K>>
};
export type ApiRequest<K extends ActionName> = RequestOf<K>;
export type ApiResponse<TApi, K extends ActionName> = ResponseOf<K>;
