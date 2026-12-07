import { describe, expect, test } from "bun:test";

import type { IntegrationConnectionSnapshot } from "../../db/schema.ts";
import { snapshotConnection } from "../../integrations/grants.ts";
import { connectionIssuer } from "../../integrations/oidc.ts";
import { snapshotConnectionStore } from "../coordination.ts";

const BASE = "https://tenant.example";

function parentConnection(extra: Partial<IntegrationConnectionSnapshot>): IntegrationConnectionSnapshot {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    alias: "prod-readonly",
    provider: "gcp",
    displayName: "Production read only",
    config: { serviceAccountEmail: "reader@customer.iam.gserviceaccount.com" },
    ...extra,
  };
}

// A child session compiles its input from the connections its parent launched
// with, then snapshots them again. Each step must keep the issuer flag, or a
// child of a migrated connection signs with an issuer its WIF pool rejects.
describe("a spawned child's connection snapshot", () => {
  const cases: Array<[string, Partial<IntegrationConnectionSnapshot>, string]> = [
    ["a parent on the generic issuer", { genericOidcIssuer: true }, `${BASE}/api/v1/oidc`],
    [
      "a parent launched by an earlier build",
      {},
      `${BASE}/api/v1/integrations/google-cloud/oidc`,
    ],
  ];
  test.each(cases)("%s keeps its issuer", async (_label, extra, issuer) => {
    const parent = parentConnection(extra);
    const store = snapshotConnectionStore({ integrationConnections: [parent] });

    const row = await store.get(parent.id);
    expect(row?.genericOidcIssuer).toBe(extra.genericOidcIssuer ?? false);
    expect(await store.getMany([parent.id])).toEqual([row!]);

    const child = snapshotConnection(row!);
    expect(child).toEqual(parent);
    expect(connectionIssuer(child, BASE)).toBe(issuer);
  });
});
