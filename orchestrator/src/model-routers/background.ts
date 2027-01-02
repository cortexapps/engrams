import { z } from "zod";

import { isSessionIdentifier } from "./registry.ts";

export const OPENROUTER_TITLE_MODEL = "deepseek/deepseek-v4-flash";

// PostgreSQL text cannot contain NUL. UTF-8 encoding replaces lone surrogates with U+FFFD.
export const backgroundIdentifier = z
  .string()
  .refine(isSessionIdentifier)
  .refine((value) => !/[\0\p{Surrogate}]/u.test(value));

const routeFields = {
  version: z.literal(1),
  kind: z.literal("route"),
  routerId: backgroundIdentifier,
  modelId: backgroundIdentifier,
  protocol: backgroundIdentifier,
  apiOperation: backgroundIdentifier,
  adapterVersion: backgroundIdentifier,
  configurationRevision: backgroundIdentifier,
  policyRevision: backgroundIdentifier,
};

const titleChoice = z.discriminatedUnion("kind", [
  z.strictObject({
    ...routeFields,
    purpose: z.literal("title"),
    operation: z.literal("generate_text"),
  }),
  z.strictObject({ version: z.literal(1), kind: z.literal("skip"), purpose: z.literal("title") }),
]);

const decisionRoute = z.strictObject({
  ...routeFields,
  purpose: z.enum(["decision", "slack_routing"]),
  operation: z.literal("decide"),
  scoringVersion: backgroundIdentifier,
});

export type TitleChoice = z.infer<typeof titleChoice>;
export type DecisionRoute = z.infer<typeof decisionRoute>;

export class InvalidBackgroundChoiceError extends Error {
  constructor() {
    super("Invalid saved background choice.");
  }
}

// Inputs are PostgreSQL JSONB or a choice built by the title resolver.
function decodeChoice<T>(schema: z.ZodType<T>, value: unknown): T {
  // Zod ignores this key when it copies fields into the parsed object.
  if (value && typeof value === "object" && Object.hasOwn(value, "__proto__")) {
    throw new InvalidBackgroundChoiceError();
  }
  const result = schema.safeParse(value);
  if (!result.success) throw new InvalidBackgroundChoiceError();
  return result.data;
}

export function decodeTitleChoice(value: unknown): TitleChoice {
  return decodeChoice(titleChoice, value);
}

export function decodeDecisionRoute(value: unknown): DecisionRoute {
  return decodeChoice(decisionRoute, value);
}
