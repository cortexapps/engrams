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

function decodeChoice<T>(schema: z.ZodType<T>, value: unknown): T {
  try {
    if (value === null || typeof value !== "object") throw new Error();
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== null && prototype !== Object.prototype) throw new Error();

    // Read only own JSON fields. Accessors can run caller code.
    const record: Record<string, unknown> = Object.create(null);
    for (const key of Reflect.ownKeys(value)) {
      const field = Object.getOwnPropertyDescriptor(value, key);
      if (
        typeof key !== "string" ||
        key === "__proto__" ||
        !field?.enumerable ||
        !("value" in field)
      ) {
        throw new Error();
      }
      record[key] = field.value;
    }
    return schema.parse(record);
  } catch {
    // Both reflection and schema errors can contain the saved value.
    throw new InvalidBackgroundChoiceError();
  }
}

export function decodeTitleChoice(value: unknown): TitleChoice {
  return decodeChoice(titleChoice, value);
}

export function decodeDecisionRoute(value: unknown): DecisionRoute {
  return decodeChoice(decisionRoute, value);
}
