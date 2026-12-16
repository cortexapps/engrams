/** The coordinator runs this file in each orchestrator checkout. */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { Code, createClient } from "@connectrpc/connect";
import { z } from "zod";
import type { TaskLaunchPolicy } from "../db/schema.ts";
import type { ProfileRow } from "../db/profiles.ts";
import type { RouterModelRow } from "../db/model-routers.ts";
import { HarnessCatalogService } from "../gen/engram/app/v1/harness_pb.ts";
import { ImageService } from "../gen/engram/app/v1/image_pb.ts";
import { SessionService } from "../gen/engram/app/v1/session_pb.ts";
import type { SessionCompileDeps } from "../rpc/task-create.ts";

const overrides = {
  ENGRAM_MODEL_ROUTER_BASE_URL: "fixture",
  ENGRAM_MODEL_ROUTER_ID: "fixture",
  ENGRAM_MODEL_ROUTER_MODEL: "fixture",
  ENGRAM_MODEL_ROUTER_PROTOCOL: "fixture",
  ENGRAM_MODEL_ROUTER_PRICING: "fixture",
  ENGRAM_MODEL_ROUTER_API_KEY: "fixture",
};

// Reject extra fields before either compiler can discard a saved override.
const nativeFixture = z.strictObject({
  version: z.literal(1),
  profileId: z.literal("profile"),
  imageUri: z.string().min(1),
  harness: z.literal("codex"),
  model: z.literal("sol"),
  effort: z.string().optional(),
  includeUserTokens: z.literal(false),
  envVars: z.strictObject({ KEEP: z.enum(["seed", "upgrade"]) }),
  skills: z.tuple([]),
  capabilities: z.tuple([]),
  integrationPolicyJson: z.string().min(1),
  integrationGrants: z.tuple([]),
  integrationConnections: z.tuple([]),
  network: z.strictObject({
    default: z.literal("deny"), allowHosts: z.tuple([]), allowHostPatterns: z.tuple([]),
  }),
  secrets: z.tuple([]),
  repos: z.tuple([]),
  apps: z.tuple([]),
});

function checkNative(env: Record<string, string> | undefined) {
  for (const key of Object.keys(overrides)) expect(env?.[key] === undefined).toBe(true);
  expect(env?.ENGRAM_CODEX_MODEL).toBe("gpt-6.1-sol");
}

const {
  ROUTER_SESSION_HOST: host,
  ROUTER_SESSION_PHASE: phase,
  ROUTER_SESSION_RESULT: result,
  ROUTER_SESSION_SNAPSHOTS: snapshots,
  ROUTER_SESSION_IDS: saved,
} = process.env;
const skip = [host, phase, result, snapshots, saved].every((v) => v === undefined);

test.skipIf(skip)("compile and read stored router sessions", async () => {
  const { CONTROL_PLANE_GRPC_URL: url, CONTROL_PLANE_BEARER: token } = process.env;
  if (!host || !["us.openrouter.ai", "eu.openrouter.ai"].includes(host)
    || !snapshots || !result || !phase || !["seed", "upgrade", "rollback"].includes(phase)
    || !url || !/^http:\/\/127\.0\.0\.1:\d+$/.test(url)
    || token !== "router-session-test" || process.env.NODE_ENV !== "test") {
    throw new Error("Incomplete or unsafe router session fixture");
  }
  if ((phase === "seed") !== (saved === undefined)) throw new Error("Unexpected session ID list");
  const ids = saved?.split(",") ?? [];
  expect(ids).toHaveLength(phase === "seed" ? 0 : phase === "upgrade" ? 3 : 6);
  expect(new Set(ids).size).toBe(ids.length);
  for (const id of ids) expect(id).toMatch(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  const { makeTransport } = await import("../control-plane/transport.ts");
  let creates = 0;
  const transport = makeTransport(url, token, [(next) => (req) => {
    if (req.method.name === "CreateSession") creates++;
    return next(req);
  }]);
  const sessions = createClient(SessionService, transport);
  async function verify(sessionId: string) {
    const { session } = await sessions.getSession({ sessionId });
    expect(session?.id).toBe(sessionId);
    expect(session?.status).toBe("queued");
  }
  for (const id of ids) await verify(id);
  const { buildLaunchPolicy, compileSessionCreateInput } = await import("../rpc/task-create.ts");
  const images = createClient(ImageService, transport);
  const catalog = await images.listEnabledImages({});
  expect(catalog.images).toHaveLength(1);
  const epoch = new Date(0);
  const extraHarnessEnv = phase === "upgrade" ? { ...overrides } : undefined;
  const profile: ProfileRow = {
    id: "profile", name: "Test", description: "", icon: "Bot", imageId: catalog.images[0].id,
    harness: "codex", model: null, effort: null, programmaticOnly: true, includeUserTokens: false,
    envVars: { KEEP: phase, ...extraHarnessEnv }, skills: [], integrationGrants: [], secrets: [], repos: [], apps: [],
    network: { default: "deny", allowHosts: [], allowHostPatterns: [] },
    createdAt: epoch, updatedAt: epoch, deletedAt: null,
  };
  const row: RouterModelRow = {
    routerId: "openrouter", modelId: "a/model", canonicalSlug: "a/model", name: "Model",
    author: "a", description: null, contextLength: 200000, promptPrice: null, completionPrice: null,
    inputModalities: ["text"], outputModalities: ["text"], supportedParameters: ["tools"],
    huggingFaceId: null, upstream: {}, available: true, enabled: true, userEnabled: false, updatedAt: epoch,
  };
  const unused = async (): Promise<never> => { throw new Error("Unexpected launch dependency"); };
  const deps: SessionCompileDeps = {
    images,
    harnessCatalog: createClient(HarnessCatalogService, transport),
    connectors: { list: async () => [] },
    resolveUserToken: unused, resolveAllUserTokens: unused,
    orgSecret: { listSecrets: async () => ({ secrets: [{ name: "openrouter.api_key" }] }) },
    connections: {
      getDefault: async (provider) => ({
        provider, id: "router", alias: "router", displayName: "Router", isDefault: true,
        genericOidcIssuer: true, enabled: true, config: { settings: { api_host: host } },
        testedAt: epoch, createdAt: epoch, updatedAt: epoch,
      }),
      getMany: async () => [], list: unused, get: unused, create: unused, update: unused, delete: unused,
      markTested: unused, setEnabled: unused, setConfig: unused, ensureDefault: unused,
    },
    modelRouters: {
      getModel: async (router, id) => router === row.routerId && id === row.modelId ? row : null,
      listModels: unused, replaceCatalog: unused, updatePolicy: unused, getSyncState: unused, recordFailure: unused,
    },
  };

  if (phase !== "seed") {
    const from = phase === "upgrade" ? "seed" : "upgrade";
    const savedPolicy = await Bun.file(join(snapshots, from + ".json")).json();
    const snapshot: TaskLaunchPolicy = nativeFixture.parse(savedPolicy);
    expect(snapshot.imageUri).toBe(catalog.images[0].imageUri);
    expect(snapshot.envVars.KEEP).toBe(from);
    const child = await compileSessionCreateInput({
      ...profile, harness: snapshot.harness, model: snapshot.model ?? null,
      effort: snapshot.effort ?? null, envVars: snapshot.envVars,
      network: { ...profile.network, allowHosts: ["reader.example.test"] },
    }, deps, { programmatic: true, snapshot });
    expect(child.harness).toBe("codex");
    expect(child.model).toBe("sol");
    expect(child.modelRouter).toBeUndefined();
    expect(child.harnessEnv?.KEEP).toBe(from);
    expect(child.integrationPolicyJson === snapshot.integrationPolicyJson).toBe(true);
    checkNative(child.harnessEnv);
    expect(creates).toBe(0);
  }
  if (phase === "rollback") {
    await Bun.write(result, JSON.stringify({ phase, ids }));
    return;
  }

  const launch = async (harness: string, modelRouter: string, model: string, source = profile) => {
    const input = await compileSessionCreateInput(source, deps, {
      programmatic: true, harness, modelRouter, model, extraHarnessEnv,
    });
    expect(input.harness).toBe(harness);
    expect(input.model).toBe(model);
    expect(input.oauthCredential).toBeUndefined();
    expect(input.harnessEnv?.KEEP).toBe(phase);
    if (modelRouter) {
      const env = input.harnessEnv;
      expect(env?.ENGRAM_MODEL_ROUTER_BASE_URL).toBe("https://" + host + (harness === "claude" ? "/api" : "/api/v1"));
      expect(env?.ENGRAM_MODEL_ROUTER_ID).toBe("openrouter");
      expect(env?.ENGRAM_MODEL_ROUTER_MODEL).toBe("a/model");
      expect(env?.ENGRAM_MODEL_ROUTER_PROTOCOL).toBe(harness === "claude" ? "anthropic_messages" : "openai_responses");
      expect(env?.ENGRAM_MODEL_ROUTER_PRICING).toBeUndefined();
      expect(env?.ENGRAM_MODEL_ROUTER_API_KEY === undefined).toBe(true);
    } else {
      checkNative(input.harnessEnv);
      const snapshot = buildLaunchPolicy(source, input);
      expect(snapshot.integrationPolicyJson === input.integrationPolicyJson).toBe(true);
      await writeFile(join(snapshots, phase + ".json"), JSON.stringify(snapshot), { flag: "wx" });
    }
    const { sessionId } = await sessions.createSession(input);
    await verify(sessionId);
    return sessionId;
  };

  const created = [
    await launch("claude", "openrouter", "a/model"),
    await launch("codex", "openrouter", "a/model"),
    await launch("codex", "", "sol"),
  ];
  expect(new Set([...ids, ...created]).size).toBe(ids.length + 3);
  // Await the RPCs before matching errors. Bun can stall on pending HTTP/2 reads inside a matcher.
  if (phase === "upgrade") {
    const conflict = await launch("codex", "openrouter", "a/model", {
      ...profile,
      secrets: [{
        ref: "openrouter.api_key", envVar: "ENGRAM_MODEL_ROUTER_API_KEY",
        mode: "literal", allowHosts: [], allowHostPatterns: [],
      }],
    }).then(() => null, (error: unknown) => error);
    expect(conflict).toMatchObject({
      code: Code.FailedPrecondition,
      rawMessage: "A credential uses a reserved model router environment variable.",
    });
  }
  row.enabled = false;
  const denied = await launch("codex", "openrouter", "a/model").then(() => null, (error: unknown) => error);
  expect(denied).toMatchObject({ code: Code.PermissionDenied });
  row.enabled = true;
  row.available = false;
  const unavailable = await launch("claude", "openrouter", "a/model").then(() => null, (error: unknown) => error);
  expect(unavailable).toMatchObject({ code: Code.FailedPrecondition });
  expect(creates).toBe(3);
  await Bun.write(result, JSON.stringify({ phase, ids: created }));
}, 15000);
