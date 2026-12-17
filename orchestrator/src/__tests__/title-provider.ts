import { spyOn } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { drizzle } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";

import { integrationOp, orgSecret } from "../control-plane/client.ts";
import { makeBackgroundModelGrantStore } from "../db/background-model-grants.ts";
import { makeIntegrationConnectionStore } from "../db/integration-connections.ts";
import { makeRouterInventoryStore } from "../db/router-inventory.ts";
import * as schema from "../db/schema.ts";
import { ResolveIntegrationCredentialResponseSchema } from "../gen/engram/app/v1/integration_op_pb.ts";
import { ListSecretsResponseSchema } from "../gen/engram/app/v1/org_secret_pb.ts";
import { invalidateIntegrationClient } from "../integrations/clients.ts";
import type { TitleChoice } from "../model-routers/background.ts";
import { withTitleDatabase } from "./title-database.ts";

export const key = {
  purpose: "title",
  routerId: "openrouter",
  modelId: "deepseek/deepseek-v4-flash",
  configurationRevision: "openrouter:v1:openrouter.ai",
} as const;
export const original = {
  ...key,
  version: 1,
  kind: "route",
  operation: "generate_text",
  protocol: "openai_chat_completions",
  apiOperation: "chat.completions",
  adapterVersion: "1",
  policyRevision: "title:v1:original:1",
} satisfies TitleChoice;
export const selection = {
  ...original,
  modelId: "text/only",
  policyRevision: "title:v1:inventory:1",
};
export const target = {
  id: selection.modelId,
  label: "Text",
  protocols: [original.protocol],
  features: ["text"],
};
export const skip = { version: 1, kind: "skip", purpose: "title" } as const;
export const safe = /^Could not generate a task title\.$/;
export const title = "Check a saved target";

export function completion(
  content = JSON.stringify({ title: " " + title + " " }),
  finish = "stop",
) {
  return Response.json({
    id: "reply",
    created: 1,
    model: "test-model",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: finish }],
    usage: { total_tokens: 3, prompt_tokens: 2, completion_tokens: 1, cost: 0.1 },
  });
}

function setup(pool: Pool) {
  const db = drizzle(pool, { schema });
  const grants = makeBackgroundModelGrantStore(db);
  const inventory = makeRouterInventoryStore(db);
  const requests: Request[] = [];
  const state = {
    connected: true,
    generation: 1,
    beforeCredential: async (): Promise<void> => {},
    reply: (): Response | Promise<Response> => completion(),
  };
  invalidateIntegrationClient(key.routerId);
  const list = spyOn(orgSecret, "listSecrets").mockImplementation(async () =>
    create(ListSecretsResponseSchema, {
      secrets: state.connected
        ? [{ name: "openrouter.api_key", createdAt: "1", updatedAt: String(state.generation) }]
        : [],
    }),
  );
  const resolve = spyOn(integrationOp, "resolveIntegrationCredential").mockImplementation(
    async () => {
      await state.beforeCredential();
      return create(ResolveIntegrationCredentialResponseSchema, {
        credential: { cred: { case: "bearer", value: { token: "private-token" } } },
      });
    },
  );
  const http = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (url: URL | RequestInfo, init?: RequestInit) => {
        requests.push(new Request(url, init));
        return state.reply();
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  return {
    db,
    pool,
    grants,
    inventory,
    async allowTextTarget() {
      await grants.compareAndSet(selection, null, "granted");
      await inventory.publish(selection, [target], new Date(1));
    },
    async setHost(host?: string) {
      const store = makeIntegrationConnectionStore(db);
      const connection = await store.ensureDefault(key.routerId, "Router");
      await store.setConfig(connection.id, host === undefined ? {} : { settings: { api_host: host } });
    },
    state,
    requests,
    list,
    resolve,
    restore() {
      http.mockRestore();
      resolve.mockRestore();
      list.mockRestore();
      invalidateIntegrationClient(key.routerId);
    },
  };
}

export type TitleFixture = ReturnType<typeof setup>;

export function withTitleProvider(run: (context: TitleFixture) => Promise<void>) {
  return withTitleDatabase(async (pool) => {
    const context = setup(pool);
    try {
      await run(context);
    } finally {
      context.restore();
    }
  });
}
