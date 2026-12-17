import { z } from "zod";

import { isSessionIdentifier, ROUTER_PROTOCOLS } from "../model-routers/registry.ts";

const identifier = z.string().refine(isSessionIdentifier);
const common = {
  version: z.literal(1),
  operation: z.literal("session"),
  harness: identifier,
  policyRevision: identifier,
};

export const sessionRouteBinding = z.discriminatedUnion("kind", [
  z.strictObject({
    ...common,
    kind: z.literal("native"),
    modelId: identifier.nullable(),
  }),
  z.strictObject({
    ...common,
    kind: z.literal("routed"),
    routerId: identifier,
    modelId: identifier,
    apiOperation: identifier,
    adapterVersion: identifier,
    configurationRevision: identifier,
    protocol: z.enum(ROUTER_PROTOCOLS),
  }),
]);

export type SessionRouteBinding = z.infer<typeof sessionRouteBinding>;
