import { oauthCredential } from "../control-plane/client.ts";
import { OauthSubjectKind } from "../gen/engram/app/v1/oauth_pb.ts";
import { makeBindingStore } from "../db/integration-bindings.ts";
import { log } from "../log.ts";

export async function credential(provider: string, revision: string) {
  const subject = { kind: OauthSubjectKind.MCP, id: revision };
  const { credentials } = await oauthCredential.listCredentials({ subject }, { timeoutMs: 10000 });
  return credentials.find((c) => c.provider === provider);
}

export async function revoke(provider: string, revision: string) {
  const subject = { kind: OauthSubjectKind.MCP, id: revision };
  const row = await credential(provider, revision);
  if (row)
    await oauthCredential.disconnect(
      { subject, provider, expectedVersion: row.version },
      { timeoutMs: 15000 },
    );
}

/** Only a confirmed local revocation permits reuse after an issuer failure. */
export async function disconnectAccount(
  provider: string,
  revision: string,
  store: Store,
  disconnect = revoke,
  lookup: (
    provider: string,
    revision: string,
  ) => Promise<{ status: string } | undefined> = credential,
) {
  try {
    await disconnect(provider, revision);
  } catch (error) {
    if ((await lookup(provider, revision))?.status !== "revoked") throw error;
    await store.deferRevocation(provider, revision);
    log.warn("Local MCP credential revoked. Issuer cleanup will retry.");
  }
}

export async function retireMcpAccounts(
  now: Date,
  disconnect = revoke,
  store = makeBindingStore(),
  lookup = credential,
) {
  const pending = await store.retireInactive(now);
  const due = await store.due(now);
  let failed = 0;
  async function worker() {
    for (let job = due.pop(); job; job = due.pop()) {
      try {
        await disconnect(job.provider, job.revision);
        await store.retired(job.revision);
      } catch {
        failed++;
      }
    }
    for (let item = pending.pop(); item; item = pending.pop()) {
      const { row, provider } = item;
      try {
        await disconnectAccount(provider, row.revision, store, disconnect, lookup);
        await store.release(row, row);
      } catch {
        failed++;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(pending.length + due.length, 4) }, worker));
  return failed;
}

export function startMcpAccountCleanup() {
  let running: Promise<void> | undefined;
  function tick() {
    running ??= retireMcpAccounts(new Date())
      .then((failed) => {
        if (failed) log.warn({ failed }, "MCP account revocation will retry");
      })
      .catch(() => log.error("MCP account cleanup failed"))
      .finally(() => {
        running = undefined;
      });
  }
  tick();
  const timer = setInterval(tick, 30000);
  timer.unref();
  return {
    async stop() {
      clearInterval(timer);
      await running;
    },
  };
}

type Store = ReturnType<typeof makeBindingStore>;

/** Both grant types use a new revision. The RPC deadline precedes cleanup. */
export async function replaceAccount(
  authority: Parameters<Store["publish"]>[0],
  provider: string,
  revision: string,
  slot: NonNullable<Awaited<ReturnType<Store["read"]>>>,
  acquire: () => Promise<{ revision: string }>,
  store = makeBindingStore(),
  disconnect = revoke,
) {
  await store.stage(provider, revision, new Date(Date.now() + 5 * 60_000));
  const result = await acquire();
  if (result.revision !== revision) throw new Error("Unexpected credential revision");
  await store.publishStaged(authority, revision, slot, new Date());
  if (slot.status === "active") {
    try {
      await disconnect(provider, slot.revision);
      await store.retired(slot.revision);
    } catch {
      log.warn("Previous MCP credential retirement will retry");
    }
  }
}
