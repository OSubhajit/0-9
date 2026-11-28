import { z } from "zod";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

export { z };
export type SpaceDb<TSchema extends Record<string, unknown>> = NodePgDatabase<TSchema> & {
  batch: (statements: any[]) => Promise<void>;
};
export type ActionsModule = Record<string, ActionDefinition<any, any>>;
export type ActionContext = {
  db: <T extends Record<string, unknown>>() => SpaceDb<T>;
  invalidateQueries: () => void;
};
export type ActionDefinition<TRequest = any, TResponse = any> = {
  description?: string;
  request: z.ZodType<TRequest>;
  response: z.ZodType<TResponse>;
  handler: (ctx: ActionContext, args: TRequest) => Promise<TResponse> | TResponse;
};
export function defineAction<TRequest, TResponse>(
  definition: ActionDefinition<TRequest, TResponse>,
): ActionDefinition<TRequest, TResponse> {
  return definition;
}
