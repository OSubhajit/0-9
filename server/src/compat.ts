import { z } from "zod";

export { z };
export type ActionsModule = Record<string, ActionDefinition<any, any>>;
export type SpaceDb<TSchema> = any;

export type ActionContext = {
  db: <T>() => any;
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
