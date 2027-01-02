import { PR_REVIEW_DEFINITION } from "../automations/builtins/pr-review.ts";
import { SLACK_BRAIN_DEFINITION } from "../automations/builtins/slack-brain.ts";
import { describe, expect, test } from "bun:test";
import { Code, ConnectError, createClient, createRouterTransport } from "@connectrpc/connect";

import type { ProfileApp } from "../db/schema.ts";
import type {
  AutomationMetaRow,
  AutomationRow,
  AutomationRunRow,
  AutomationStepRunRow,
  AutomationStore,
  AutomationVersionRow,
  AutomationDispatchStore,
  CreateAutomationInput,
  WebhookRegistrationRow,
  WebhookSampleRow,
} from "../db/automations.ts";
import type { ProfileRow } from "../db/profiles.ts";
import type { RouterModelRow } from "../db/model-routers.ts";
import type { HarnessCatalogClient } from "../rpc/task-create.ts";
import type { AutomationDefinition, BlockOverrides } from "../automations/engine/definition.ts";
import type { AutomationInbox } from "../automations/engine/inbox.ts";
import { registerEngineBlocks } from "../automations/engine/blocks/index.ts";
import {
  AutomationRunService,
  AutomationService,
  WebhookRegistrationService,
} from "../gen/engram/app/v1/automation_pb.ts";
import {
  registerAutomations,
  triggerSummary,
  EVAL_CODE_LIMIT_PER_MINUTE,
  type AutomationDeps,
  type GetSession,
} from "../rpc/automations.ts";

registerEngineBlocks();

const NOW = new Date("2026-08-21T12:00:00Z");

function session(userId: string | null, role: "user" | "admin" = "user"): GetSession {
  return async () => (userId ? { user: { id: userId, role } } : null);
}

const profile = (apps: ProfileApp[] = []): ProfileRow => ({
  id: "profile-1",
  name: "Automation profile",
  description: "",
  icon: "Bot",
  imageId: "image-1",
  harness: "claude",
  model: null,
  effort: null,
  programmaticOnly: false,
  includeUserTokens: false,
  envVars: {},
  skills: [],
  integrationGrants: [],
  network: { default: "deny", allowHosts: [], allowHostPatterns: [] },
  secrets: [],
  repos: [],
  apps,
  createdAt: NOW,
  updatedAt: NOW,
  deletedAt: null,
});

const catalog = (): HarnessCatalogClient => ({
  listHarnesses: async () => ({
    harnesses: [
      {
        name: "claude",
        descriptor: {
          routerProtocols: ["anthropic_messages"],
          models: [{ id: "opus", default: true, env: {} }, { id: "sonnet", default: false, env: {} }],
          effort: [{ id: "high", default: true, env: {} }],
        },
      },
      {
        name: "codex",
        descriptor: { models: [{ id: "gpt", default: true, env: {} }], effort: [] },
      },
    ],
  }),
});

// ---------------------------------------------------------------------------
// In-memory store (AutomationStore + AutomationDispatchStore)
// ---------------------------------------------------------------------------

interface Stored {
  meta: AutomationMetaRow;
  versions: Map<number, AutomationVersionRow>;
}

function fakeStore(seed?: {
  registrations?: WebhookRegistrationRow[];
  samples?: WebhookSampleRow[];
  automations?: Stored[];
  runs?: AutomationRunRow[];
  steps?: AutomationStepRunRow[];
}) {
  const automations = new Map<string, Stored>((seed?.automations ?? []).map((a) => [a.meta.id, a]));
  const registrations = new Map((seed?.registrations ?? []).map((row) => [row.id, row]));
  const samples = new Map((seed?.samples ?? []).map((row) => [row.id, row]));
  const runs = new Map<string, AutomationRunRow>((seed?.runs ?? []).map((r) => [r.id, r]));
  const steps = seed?.steps ?? [];
  const claims = new Map<string, string>();
  let sequence = 0;

  const row = (stored: Stored): AutomationRow => ({
    ...stored.meta,
    version: stored.versions.get(stored.meta.currentVersion)!,
  });
  const versionOf = (automationId: string, version: number, d: AutomationDefinition, by: string | null): AutomationVersionRow => ({
    automationId,
    version,
    trigger: d.trigger,
    entrypoints: d.entrypoints ?? [],
    agent: d.agent ?? null,
    role: d.role ?? null, promptTemplate: d.promptTemplate ?? null,
    blocks: d.blocks,
    inputsSchema: d.inputsSchema,
    settings: d.settings,
    createdByUserId: by,
    createdAt: NOW,
  });

  const store: AutomationStore & AutomationDispatchStore = {
    async list({ includeArchived }) {
      return [...automations.values()].filter((a) => includeArchived || !a.meta.archivedAt).map(row);
    },
    async get(id) {
      const a = automations.get(id);
      return a ? row(a) : null;
    },
    async getActive(id) {
      const a = automations.get(id);
      return a && !a.meta.archivedAt ? row(a) : null;
    },
    async setDraftSession(automationId, sessionId) {
      const a = automations.get(automationId);
      if (a) a.meta.draftSessionId = sessionId;
    },
    async getByDraftSession(sessionId) {
      const a = [...automations.values()].find(
        (x) => x.meta.draftSessionId === sessionId && !x.meta.archivedAt,
      );
      return a ? row(a) : null;
    },
    async getByBuiltinKey(key) {
      const a = [...automations.values()].find((x) => x.meta.builtinKey === key);
      return a ? row(a) : null;
    },
    async listBoundToWebhookRegistration(registrationId) {
      return [...automations.values()]
        .filter((a) => {
          const t = a.versions.get(a.meta.currentVersion)!.trigger;
          return !a.meta.archivedAt && t.kind === "webhook" && t.registrationId === registrationId;
        })
        .map((a) => a.meta);
    },
    async listEnabledForWebhookRegistration() {
      return [];
    },
    async listEnabledForIntegrationTrigger() {
      return [];
    },
    async create(input: CreateAutomationInput, createdByUserId) {
      const id = input.id ?? `automation-${++sequence}`;
      if (automations.has(id)) {
        const dup = new Error("duplicate key") as Error & { code: string };
        dup.code = "23505";
        throw dup;
      }
      const meta: AutomationMetaRow = {
        id,
        name: input.name,
        description: input.description,
        enabled: input.enabled,
        kind: input.kind ?? "user",
        builtinKey: input.builtinKey ?? null,
        currentVersion: 1,
        inputs: input.inputs ?? {},
        blockOverrides: {},
        endSessionsOnFinish: input.definition.settings.endSessionsOnFinish,
        createdByUserId,
        nextFireAt: input.nextFireAt,
        lastFiredAt: null,
        draftSessionId: null,
        createdAt: NOW,
        updatedAt: NOW,
        archivedAt: null,
      };
      automations.set(id, { meta, versions: new Map([[1, versionOf(id, 1, input.definition, createdByUserId)]]) });
      return row(automations.get(id)!);
    },
    async saveVersion(automationId, definition, by, patch) {
      const a = automations.get(automationId);
      if (!a || a.meta.archivedAt) return null;
      const next = a.meta.currentVersion + 1;
      a.versions.set(next, versionOf(automationId, next, definition, by));
      a.meta = {
        ...a.meta,
        currentVersion: next,
        endSessionsOnFinish: definition.settings.endSessionsOnFinish,
        ...(patch?.name !== undefined ? { name: patch.name } : {}),
        ...(patch?.description !== undefined ? { description: patch.description } : {}),
        ...(patch?.nextFireAt !== undefined ? { nextFireAt: patch.nextFireAt } : {}),
      };
      return row(a);
    },
    async updateMeta(id, patch) {
      const a = automations.get(id);
      if (!a || a.meta.archivedAt) return null;
      a.meta = { ...a.meta, ...(patch.name !== undefined ? { name: patch.name } : {}), ...(patch.description !== undefined ? { description: patch.description } : {}) };
      return row(a);
    },
    async setInputs(id, inputs) {
      const a = automations.get(id);
      if (!a) return null;
      a.meta = { ...a.meta, inputs };
      return row(a);
    },
    async setInputValue(id, inputKey, value) {
      const a = automations.get(id);
      if (!a) return null;
      a.meta = { ...a.meta, inputs: { ...a.meta.inputs, [inputKey]: value } };
      return row(a);
    },
    async setMapInputEntry(id, inputKey, entryKey, value, enable) {
      const a = automations.get(id);
      if (!a) return null;
      const map = { ...((a.meta.inputs[inputKey] as Record<string, unknown> | undefined) ?? {}) };
      if (value === null) delete map[entryKey];
      else map[entryKey] = value;
      a.meta = { ...a.meta, inputs: { ...a.meta.inputs, [inputKey]: map }, ...(enable ? { enabled: true } : {}) };
      return row(a);
    },
    async setBlockOverrides(id, overrides: BlockOverrides) {
      const a = automations.get(id);
      if (!a) return null;
      a.meta = { ...a.meta, blockOverrides: overrides };
      return row(a);
    },
    async archive(id) {
      const a = automations.get(id);
      if (!a) return null;
      a.meta = { ...a.meta, archivedAt: NOW, enabled: false, nextFireAt: null };
      return row(a);
    },
    async setEnabled(id, enabled, nextFireAt) {
      const a = automations.get(id);
      if (!a || a.meta.archivedAt) return null;
      a.meta = { ...a.meta, enabled, ...(nextFireAt !== undefined ? { nextFireAt } : {}) };
      return row(a);
    },
    async getVersion(automationId, version) {
      return automations.get(automationId)?.versions.get(version) ?? null;
    },
    async listVersions(automationId) {
      return [...(automations.get(automationId)?.versions.values() ?? [])].sort((x, y) => y.version - x.version);
    },
    async listRuns(automationId, limit, opts) {
      return [...runs.values()]
        .filter((r) => r.automationId === automationId)
        .filter((r) => opts?.instanceId === undefined || r.instanceId === opts.instanceId)
        .sort((x, y) => y.createdAt.getTime() - x.createdAt.getTime())
        .slice(0, limit);
    },
    async listActiveRuns(automationId) {
      return [...runs.values()]
        .filter((r) => r.automationId === automationId)
        .filter((r) => r.status === "pending" || r.status === "running" || r.status === "waiting")
        .sort((x, y) => x.createdAt.getTime() - y.createdAt.getTime());
    },
    async getRun(id) {
      return runs.get(id) ?? null;
    },
    async listStepRuns(runId) {
      return steps.filter((s) => s.runId === runId);
    },
    async listRunSessionIds() {
      return [{ sessionId: "sess-1", blockId: "launch" }];
    },
    async latestRuns(ids) {
      const out = new Map<string, AutomationRunRow>();
      for (const id of ids) {
        const latest = (await this.listRuns(id, 1))[0];
        if (latest) out.set(id, latest);
      }
      return out;
    },
    async runCounts7d(ids) {
      const out = new Map();
      for (const id of ids) {
        const day = NOW.toISOString().slice(0, 10);
        const mine = [...runs.values()].filter((r) => r.automationId === id);
        if (mine.length === 0) continue;
        out.set(id, [
          {
            day,
            completed: mine.filter((r) => r.status === "completed").length,
            failed: mine.filter((r) => r.status === "failed").length,
            filtered: mine.filter((r) => r.status === "filtered").length,
            other: 0,
          },
        ]);
      }
      return out;
    },
    async createRegistration(input) {
      const r: WebhookRegistrationRow = { ...input, disabledReason: null, createdAt: NOW, updatedAt: NOW };
      registrations.set(r.id, r);
      return r;
    },
    async getRegistration(id) {
      return registrations.get(id) ?? null;
    },
    async listRegistrations() {
      return [...registrations.values()];
    },
    async deleteRegistration(id) {
      return registrations.delete(id);
    },
    async setRegistrationDisabledReason(id, reason) {
      const r = registrations.get(id);
      if (!r) return false;
      registrations.set(id, { ...r, disabledReason: reason });
      return true;
    },
    async replaceCurrentDefinition(automationId, definition) {
      const saved = await this.saveVersion(automationId, definition, null);
      return saved;
    },
    async getSample(id) {
      return samples.get(id) ?? null;
    },
    async recordWebhookSample(input) {
      const id = `sample-${samples.size + 1}`;
      samples.set(id, { id, ...input });
    },
    async getLatestSample(registrationId, eventKey) {
      return (
        [...samples.values()]
          .filter((r) => r.registrationId === registrationId && (eventKey === undefined || r.eventKey === eventKey))
          .sort((x, y) => y.receivedAt.getTime() - x.receivedAt.getTime())[0] ?? null
      );
    },
    async listSamples(registrationId, eventKey, limit) {
      return [...samples.values()]
        .filter((r) => r.registrationId === registrationId && (eventKey === undefined || r.eventKey === eventKey))
        .slice(0, limit);
    },
    async listObservedEventKeys(registrationId) {
      return [...new Set([...samples.values()].filter((r) => r.registrationId === registrationId).map((r) => r.eventKey))].sort();
    },
    // dispatch admission
    async insertRun(input) {
      if (!runs.has(input.id)) {
        runs.set(input.id, {
          id: input.id,
          automationId: input.automationId,
          entrypointId: input.entrypointId ?? "main",
          instanceId: input.instanceId ?? "",
          version: input.version,
          trigger: input.trigger,
          deliveryKey: input.deliveryKey,
          concurrencyKey: input.concurrencyKey,
          renderedPrompt: null,
          renderedTitle: null,
          taskId: null,
          sessionId: null,
          status: input.status ?? "pending",
          error: input.error ?? null,
          scheduledFor: input.scheduledFor,
          leaseOwner: null,
          leaseExpiresAt: null,
          startedAt: null,
          endedAt: input.endedAt ?? null,
          dryRun: input.dryRun ?? false,
          createdAt: NOW,
        });
      }
      return runs.get(input.id)!;
    },
    async claimConcurrency(automationId, key, runId) {
      const k = `${automationId}:${key}`;
      const holder = claims.get(k);
      if (holder === undefined || holder === runId) {
        claims.set(k, runId);
        return { claimed: true };
      }
      return { claimed: false, holderRunId: holder };
    },
    async getConcurrencyHolder(automationId, key) {
      return claims.get(`${automationId}:${key}`) ?? null;
    },
    async casConcurrency(automationId, key, from, to) {
      const k = `${automationId}:${key}`;
      if (claims.get(k) !== from) return false;
      claims.set(k, to);
      return true;
    },
  };
  return { store, automations, runs, registrations };
}

function clients(deps: AutomationDeps) {
  const transport = createRouterTransport((router) => registerAutomations(router, deps));
  return {
    automations: createClient(AutomationService, transport),
    runsApi: createClient(AutomationRunService, transport),
    registrations: createClient(WebhookRegistrationService, transport),
  };
}

async function expectCode(promise: Promise<unknown>, code: Code): Promise<ConnectError> {
  try {
    await promise;
    throw new Error(`expected ${Code[code]}`);
  } catch (error) {
    if (!(error instanceof ConnectError)) throw error;
    expect(error.code).toBe(code);
    return error;
  }
}

function cronDefinition(overrides: Partial<AutomationDefinition> = {}): AutomationDefinition {
  return {
    engine: 1,
    trigger: { kind: "cron", schedule: "0 9 * * *", timezone: "America/Los_Angeles" },
    blocks: [
      {
        id: "launch",
        type: "create_session",
        config: { profileId: "profile-1", promptTemplate: "Triage ${{ trigger.automation.name }}" },
        tunable: ["promptTemplate", "model"],
      },
    ],
    inputsSchema: [{ key: "mention", label: "Mention", type: "string", default: "@engrams" }],
    settings: { endSessionsOnFinish: false },
    ...overrides,
  };
}

function adminDeps(overrides: Partial<AutomationDeps> = {}): AutomationDeps & { fake: ReturnType<typeof fakeStore> } {
  const fake = fakeStore();
  return {
    getSession: session("admin-1", "admin"),
    store: fake.store,
    profiles: { getActive: async (id: string) => (id === "profile-1" ? profile() : null) },
    harnessCatalog: catalog(),
    connectors: { async list() { return []; } },
    workflowStarter: { async start() {} },
    sender: { async send() {} },
    now: () => NOW,
    randomId: () => "fixed-id",
    fake,
    ...overrides,
  };
}

function builtinStored(id = "builtin-1"): Stored {
  const d = cronDefinition();
  return {
    meta: {
      id,
      name: "PR review",
      description: "",
      enabled: true,
      kind: "builtin",
      builtinKey: "pr_review",
      currentVersion: 1,
      inputs: { mention: "@engrams" },
      blockOverrides: {},
      endSessionsOnFinish: false,
      createdByUserId: null,
      nextFireAt: null,
      lastFiredAt: null,
      draftSessionId: null,
      createdAt: NOW,
      updatedAt: NOW,
      archivedAt: null,
    },
    versions: new Map([[1, { automationId: id, version: 1, trigger: d.trigger, blocks: d.blocks, entrypoints: d.entrypoints ?? [], agent: d.agent ?? null, role: d.role ?? null, promptTemplate: d.promptTemplate ?? null, inputsSchema: d.inputsSchema, settings: d.settings, createdByUserId: null, createdAt: NOW }]]),
  };
}

// ---------------------------------------------------------------------------

describe("automation session selection", () => {
  const routed = { ...profile(), modelRouter: "openrouter", model: "a/first" };
  const base = { profileId: routed.id, promptTemplate: "Triage ${{ inputs.mention }}" };
  const launch = (overrides: Record<string, unknown>, id = "launch") => ({
    id,
    type: "create_session",
    config: { ...base, ...overrides },
    tunable: ["promptTemplate", "model"],
  });
  const routerModel = (modelId: string): RouterModelRow => ({
    routerId: "openrouter", modelId, canonicalSlug: modelId, name: modelId,
    author: null, description: null, contextLength: 100_000,
    promptPrice: null, completionPrice: null, huggingFaceId: null,
    inputModalities: ["text"], outputModalities: ["text"], supportedParameters: ["tools"],
    upstream: {}, available: true, enabled: false, userEnabled: false, updatedAt: NOW,
  });

  function editor(
    active: ProfileRow = routed,
    lookup: (modelId: string) => RouterModelRow | null = routerModel,
  ) {
    const lookups: [string, string][] = [];
    const deps = adminDeps({
      profiles: { getActive: async (id) => id === active.id ? active : null },
      modelRouters: {
        async getModel(routerId, modelId) {
          lookups.push([routerId, modelId]);
          return lookup(modelId);
        },
      },
    });
    const { automations } = clients(deps);
    const create = (definition: AutomationDefinition) =>
      automations.createAutomation({ name: "Triage", definitionJson: JSON.stringify(definition) });
    return { automations, create, lookups, fake: deps.fake };
  }

  test("create and save pin the profile route even for a model that also exists natively", async () => {
    const { automations, create, lookups } = editor();
    const created = await create(cronDefinition({ blocks: [launch({ model: "a/Mixed:2" })] }));
    expect(lookups).toEqual([["openrouter", "a/Mixed:2"]]);
    const first: AutomationDefinition = JSON.parse(created.automation!.version!.definitionJson);
    expect(first.blocks).toEqual([launch({ harness: "claude", modelRouter: "openrouter", model: "a/Mixed:2" })]);

    const saved = await automations.saveVersion({
      automationId: created.automation!.id,
      definitionJson: JSON.stringify(cronDefinition({ blocks: [launch({ model: "opus" })] })),
    });
    expect(lookups).toEqual([["openrouter", "a/Mixed:2"], ["openrouter", "opus"]]);
    const second: AutomationDefinition = JSON.parse(saved.automation!.version!.definitionJson);
    expect(second.blocks).toEqual([launch({ harness: "claude", modelRouter: "openrouter", model: "opus" })]);
  });

  test("a matching route keeps the agent model and a model-less profile uses the router default", async () => {
    const { create, lookups } = editor();
    const agent = { ...base, scope: { kind: "automation" } as const, modelRouter: "openrouter" };
    const created = await create(cronDefinition({ agent, blocks: [] }));
    const saved: AutomationDefinition = JSON.parse(created.automation!.version!.definitionJson);
    expect(saved.agent).toEqual({ ...agent, harness: "claude", model: "a/first" });
    expect(lookups).toEqual([["openrouter", "a/first"]]);

    const native = editor(profile());
    const block = launch({ modelRouter: "openrouter" });
    const other = await native.create(cronDefinition({ blocks: [block] }));
    const version: AutomationDefinition = JSON.parse(other.automation!.version!.definitionJson);
    expect(version.blocks[0]!.config["model"]).toBe("deepseek/deepseek-v4-pro-0813");
    expect(native.lookups).toEqual([["openrouter", "deepseek/deepseek-v4-pro-0813"]]);
  });

  test("changing the router of a named model requires an explicit replacement", async () => {
    const { create, lookups, fake } = editor({ ...profile(), model: "opus" });
    const error = await expectCode(
      create(cronDefinition({ blocks: [launch({ modelRouter: "openrouter" })] })),
      Code.InvalidArgument,
    );
    expect(error.rawMessage).toBe("launch.model: Select a model when you change the model router.");
    expect(lookups).toEqual([]);
    expect(fake.automations.size).toBe(0);

    const replacement = launch({ modelRouter: "openrouter", model: "a/next" });
    await create(cronDefinition({ blocks: [replacement] }));
    expect(lookups).toEqual([["openrouter", "a/next"]]);
  });

  test("nested, named entrypoint and finalize blocks use the same profile route", async () => {
    const active: ProfileRow = { ...routed };
    const { create, automations, lookups, fake } = editor(active);
    const created = await create(cronDefinition({
      blocks: [{
        id: "gate", type: "branch",
        config: { conditions: { mode: "all", conditions: [{ path: "inputs.mention", op: "is_empty" }] } },
        then: [launch({ model: "a/nested" })],
      }],
      entrypoints: [{ id: "manual", trigger: { kind: "manual" }, blocks: [launch({ model: "a/extra" }, "extra")] }],
    }));
    const id = created.automation!.id;
    const settings = (model: string) => JSON.stringify({
      endSessionsOnFinish: false,
      onFinalize: [{ when: ["completed"], block: launch({ model }, "cleanup") }],
    });
    const updated = await automations.updateAutomationMeta({ id, settingsJson: settings("a/end") });
    const version: AutomationDefinition = JSON.parse(updated.automation!.version!.definitionJson);
    expect(version.blocks[0]!.then![0]!.config["modelRouter"]).toBe("openrouter");
    expect(version.entrypoints![0]!.blocks[0]!.config["modelRouter"]).toBe("openrouter");
    expect(version.settings.onFinalize![0]!.block.config["modelRouter"]).toBe("openrouter");
    expect(lookups).toEqual(["a/nested", "a/extra", "a/nested", "a/extra", "a/end"].map((id) => ["openrouter", id]));
    active.modelRouter = null;
    active.model = "opus";
    const error = await expectCode(
      automations.updateAutomationMeta({ id, settingsJson: settings(" padded ") }),
      Code.InvalidArgument,
    );
    expect(error.rawMessage).toBe("cleanup.model: Select a nonempty model ID without leading or trailing spaces.");
    expect(lookups.slice(-2)).toEqual([["openrouter", "a/nested"], ["openrouter", "a/extra"]]);
    expect(fake.automations.get(id)!.versions.size).toBe(2);
  });

  test("a settings edit preserves finalize choices that resolve at run time", async () => {
    const { automations, fake, lookups } = editor();
    const onFinalize: AutomationDefinition["settings"]["onFinalize"] = [
      { profileId: { $ref: "inputs.profile" } },
      { profileId: "${{ inputs.profile }}", model: "a/first" },
      { harness: { $ref: "inputs.harness" }, model: "a/first" },
      { harness: "${{ inputs.harness }}", effort: "high" },
      { model: "a/${{ inputs.model }}" },
      { modelRouter: { $ref: "inputs.router" }, model: "a/first" },
      { modelRouter: "${{ inputs.router }}", model: { $ref: "inputs.model" } },
      { effort: "${{ inputs.effort }}" },
    ].map((choice, i) => ({ when: ["completed"], block: launch(choice, `cleanup${i}`) }));
    const settings = { endSessionsOnFinish: false, onFinalize };
    const inputs = {
      profile: routed.id, harness: "claude", model: "first", router: "openrouter", effort: "high", mention: "team",
    };
    const { id } = await fake.store.create({
      name: "Triage", description: "", enabled: false, nextFireAt: null,
      definition: cronDefinition({
        settings,
        inputsSchema: Object.entries(inputs).map(([key, value]) => ({ key, label: key, type: "string", default: value })),
      }),
    }, "admin-1");
    const updated = await automations.updateAutomationMeta({
      id, settingsJson: JSON.stringify({ ...settings, endSessionsOnFinish: true }),
    });
    const version: AutomationDefinition = JSON.parse(updated.automation!.version!.definitionJson);
    expect(version.settings).toEqual({ endSessionsOnFinish: true, onFinalize });
    expect(lookups).toEqual([]);
  });

  test("a profile model cannot become a template when the route is pinned", async () => {
    const { create, lookups, fake } = editor({ ...routed, model: "a/${{ inputs.mention }}" });
    const block = launch({ modelRouter: "openrouter" });
    const error = await expectCode(create(cronDefinition({ blocks: [block] })), Code.InvalidArgument);
    expect(error.rawMessage).toContain("launch.model:");
    expect(lookups).toEqual([]);
    expect(fake.automations.size).toBe(0);
  });

  test("an effort override cannot save a profile harness as a template", async () => {
    const harness = "${{ inputs.mention }}";
    const deps = adminDeps({
      profiles: { getActive: async () => ({ ...profile(), harness }) },
      harnessCatalog: {
        listHarnesses: async () => ({
          harnesses: [{ name: harness, descriptor: { models: [], effort: [{ id: "high", default: true, env: {} }] } }],
        }),
      },
    });
    const { automations } = clients(deps);
    const error = await expectCode(automations.createAutomation({
      name: "Triage",
      definitionJson: JSON.stringify(cronDefinition({ blocks: [launch({ effort: "high" })] })),
    }), Code.InvalidArgument);
    expect(error.rawMessage).toContain("launch.harness:");
    expect(deps.fake.automations.size).toBe(0);
  });

  for (const row of [null, routerModel("other"), { ...routerModel("opus"), routerId: "other" }]) {
    test(`reject a routed row that is ${row ? `for ${row.routerId}/${row.modelId}` : "missing"}`, async () => {
      const { create, lookups, fake } = editor(routed, () => row);
      const agent = { ...base, scope: { kind: "event" } as const, model: "opus" };
      const error = await expectCode(create(cronDefinition({ agent, blocks: [] })), Code.InvalidArgument);
      expect(error.message).toContain("__agent__.model:");
      expect(lookups).toEqual([["openrouter", "opus"]]);
      expect(fake.automations.size).toBe(0);
    });
  }

  test("catalog errors keep their status", async () => {
    const { create, fake } = editor(routed, () => { throw new ConnectError("catalog offline", Code.Unavailable); });
    await expectCode(create(cronDefinition({ blocks: [launch({ model: "opus" })] })), Code.Unavailable);
    expect(fake.automations.size).toBe(0);
  });

  for (const [overrides, field] of [
    [{ harness: "codex", model: "gpt" }, "modelRouter"],
    [{ modelRouter: "unknown", model: "opus" }, "modelRouter"],
    [{ modelRouter: "" }, "modelRouter"],
    [{ profileId: "${{ inputs.mention }}", model: "opus" }, "harness"],
    [{ model: "${{ inputs.mention }}" }, "model"],
    [{ harness: { $ref: "inputs.mention" }, model: "a/first" }, "model"],
    [{ effort: "unknown" }, "effort"],
  ] as const) {
    test(`reject ${JSON.stringify(overrides)} before the router lookup`, async () => {
      const { create, lookups, fake } = editor();
      const error = await expectCode(create(cronDefinition({ blocks: [launch(overrides)] })), Code.InvalidArgument);
      expect(error.message).toContain(`launch.${field}:`);
      expect(lookups).toEqual([]);
      expect(fake.automations.size).toBe(0);
    });
  }

  test("only explicit literal choices pin a route", async () => {
    const { create, lookups } = editor();
    const blocks = [
      launch({}), launch({ effort: "high" }, "effort"), launch({ harness: "claude" }, "harness"),
      launch({ model: { $ref: "inputs.mention" }, modelRouter: "openrouter" }, "reference"),
      launch({ modelRouter: { $ref: "inputs.mention" }, model: "opus" }, "route"),
    ];
    const dynamicHarness = launch({ harness: { $ref: "inputs.mention" }, model: "opus" }, "dynamic");
    const created = await create(cronDefinition({ blocks: [dynamicHarness, ...blocks] }));
    const saved: AutomationDefinition = JSON.parse(created.automation!.version!.definitionJson);
    expect(saved.blocks).toEqual([
      dynamicHarness, blocks[0],
      ...blocks.slice(1).map((block) => ({ ...block, config: { ...block.config, harness: "claude" } })),
    ]);
    expect(lookups).toEqual([]);
  });
});

describe("AutomationService v2", () => {
  test("all services are admin-gated", async () => {
    const member = clients(adminDeps({ getSession: session("user-1", "user") }));
    await expectCode(member.automations.listAutomations({}), Code.PermissionDenied);
    await expectCode(member.runsApi.listRuns({ automationId: "x" }), Code.PermissionDenied);
    await expectCode(member.registrations.listWebhookRegistrations({}), Code.PermissionDenied);
    const anonymous = clients(adminDeps({ getSession: session(null) }));
    await expectCode(anonymous.automations.listAutomations({}), Code.Unauthenticated);
  });

  test("create → version 1; save → version 2; list carries summaries", async () => {
    const deps = adminDeps();
    const { automations } = clients(deps);
    const created = await automations.createAutomation({
      name: "Daily triage",
      description: "",
      enabled: true,
      definitionJson: JSON.stringify(cronDefinition()),
      inputsJson: "{}",
    });
    expect(created.automation?.currentVersion).toBe(1);
    expect(created.automation?.nextFireAt).toBeDefined();
    const parsed = JSON.parse(created.automation!.version!.definitionJson) as AutomationDefinition;
    expect(parsed.blocks[0]!.type).toBe("create_session");

    const saved = await automations.saveVersion({
      automationId: created.automation!.id,
      definitionJson: JSON.stringify(cronDefinition({ settings: { endSessionsOnFinish: true } })),
    });
    expect(saved.automation?.currentVersion).toBe(2);
    const versions = await automations.listVersions({ automationId: created.automation!.id });
    expect(versions.versions.map((v) => v.number)).toEqual([2, 1]);

    const list = await automations.listAutomations({});
    expect(list.automations[0]!.triggerSummary).toBe("Cron · 0 9 * * * America/Los_Angeles");
    expect(list.automations[0]!.runs7d).toEqual([]);
  });

  test("validation answers with block-addressed errors", async () => {
    const { automations } = clients(adminDeps());
    const err = await expectCode(
      automations.createAutomation({
        name: "x",
        description: "",
        enabled: true,
        definitionJson: JSON.stringify(
          cronDefinition({
            blocks: [{ id: "launch", type: "create_session", config: { profileId: "profile-1", promptTemplate: "${{ broken" } }],
          }),
        ),
        inputsJson: "{}",
      }),
      Code.InvalidArgument,
    );
    expect(err.message).toContain("launch.promptTemplate");

    const cron = await expectCode(
      automations.createAutomation({
        name: "x",
        description: "",
        enabled: true,
        definitionJson: JSON.stringify(cronDefinition({ trigger: { kind: "cron", schedule: "nope", timezone: "UTC" } })),
        inputsJson: "{}",
      }),
      Code.InvalidArgument,
    );
    expect(cron.message).toContain("trigger.schedule");

    await expectCode(
      automations.createAutomation({
        name: "x",
        description: "",
        enabled: true,
        definitionJson: JSON.stringify(
          cronDefinition({ blocks: [{ id: "launch", type: "create_session", config: { profileId: "ghost", promptTemplate: "hi" } }] }),
        ),
        inputsJson: "{}",
      }),
      Code.InvalidArgument,
    );
  });

  test("a model/effort override pins the effective harness; foreign ids are rejected", async () => {
    const { automations } = clients(adminDeps());
    const created = await automations.createAutomation({
      name: "x",
      description: "",
      enabled: false,
      definitionJson: JSON.stringify(
        cronDefinition({
          blocks: [{ id: "launch", type: "create_session", config: { profileId: "profile-1", promptTemplate: "hi", model: "sonnet" } }],
        }),
      ),
      inputsJson: "{}",
    });
    const d = JSON.parse(created.automation!.version!.definitionJson) as AutomationDefinition;
    expect(d.blocks[0]!.config).toEqual({ profileId: "profile-1", promptTemplate: "hi", model: "sonnet", harness: "claude" });

    const bad = await expectCode(
      automations.createAutomation({
        name: "x",
        description: "",
        enabled: false,
        definitionJson: JSON.stringify(
          cronDefinition({
            blocks: [{ id: "launch", type: "create_session", config: { profileId: "profile-1", promptTemplate: "hi", harness: "codex", model: "opus" } }],
          }),
        ),
        inputsJson: "{}",
      }),
      Code.InvalidArgument,
    );
    expect(bad.message).toContain("launch.model:");
  });

  test("builtin protection matrix: save/archive/settings denied; inputs/overrides/enable allowed", async () => {
    const deps = adminDeps();
    deps.fake.automations.set("builtin-1", builtinStored());
    const { automations } = clients(deps);
    await expectCode(
      automations.saveVersion({ automationId: "builtin-1", definitionJson: JSON.stringify(cronDefinition()) }),
      Code.PermissionDenied,
    );
    await expectCode(automations.archiveAutomation({ id: "builtin-1" }), Code.PermissionDenied);
    await expectCode(
      automations.updateAutomationMeta({ id: "builtin-1", settingsJson: JSON.stringify({ endSessionsOnFinish: true }) }),
      Code.PermissionDenied,
    );
    const renamed = await automations.updateAutomationMeta({ id: "builtin-1", name: "PR review (ours)" });
    expect(renamed.automation?.name).toBe("PR review (ours)");
    const inputs = await automations.setInputs({ automationId: "builtin-1", inputsJson: JSON.stringify({ mention: "@bot" }) });
    expect(JSON.parse(inputs.automation!.inputsJson)).toEqual({ mention: "@bot" });
    const disabled = await automations.setAutomationEnabled({ id: "builtin-1", enabled: false });
    expect(disabled.automation?.enabled).toBe(false);
    const fetched = await automations.getAutomation({ lookup: { case: "builtinKey", value: "pr_review" } });
    expect(fetched.automation?.id).toBe("builtin-1");
  });

  test("SetMapInputEntry sets one entry, validates it against the map's value shape, enables, and removes", async () => {
    const deps = adminDeps();
    // The PR-review built-in's real `repos` map spec (mode enum + autofix
    // boolean) beside the fixture's `mention` string.
    const stored = builtinStored();
    const repos = PR_REVIEW_DEFINITION.inputsSchema.find((f) => f.key === "repos")!;
    stored.versions.get(1)!.inputsSchema = [...stored.versions.get(1)!.inputsSchema, repos];
    deps.fake.automations.set("builtin-1", stored);
    const { automations } = clients(deps);
    const set = await automations.setMapInputEntry({
      automationId: "builtin-1",
      inputKey: "repos",
      entryKey: "acme/app",
      valueJson: JSON.stringify({ mode: "auto", autofix: true }),
      enable: true,
    });
    const inputs = JSON.parse(set.automation!.inputsJson) as { repos: Record<string, unknown> };
    expect(inputs.repos["acme/app"]).toEqual({ mode: "auto", autofix: true });
    expect(set.automation?.enabled).toBe(true);

    await expectCode(
      automations.setMapInputEntry({ automationId: "builtin-1", inputKey: "repos", entryKey: "acme/app", valueJson: JSON.stringify({ mode: "sometimes" }) }),
      Code.InvalidArgument,
    );
    await expectCode(
      automations.setMapInputEntry({ automationId: "builtin-1", inputKey: "mention", entryKey: "x", valueJson: "\"y\"" }),
      Code.InvalidArgument,
    );

    const removed = await automations.setMapInputEntry({ automationId: "builtin-1", inputKey: "repos", entryKey: "acme/app" });
    expect((JSON.parse(removed.automation!.inputsJson) as { repos: Record<string, unknown> }).repos["acme/app"]).toBeUndefined();
  });

  test("SetInputValue sets one non-map input, validated against its spec, leaving the others alone", async () => {
    const deps = adminDeps();
    const stored = builtinStored();
    const defaultProfile = SLACK_BRAIN_DEFINITION.inputsSchema.find((f) => f.key === "default_profile")!;
    const channels = SLACK_BRAIN_DEFINITION.inputsSchema.find((f) => f.key === "channels")!;
    stored.versions.get(1)!.inputsSchema = [...stored.versions.get(1)!.inputsSchema, defaultProfile, channels];
    stored.meta.inputs = { ...stored.meta.inputs, channels: { C0123456789: "prof-a" } };
    deps.fake.automations.set("builtin-1", stored);
    const { automations } = clients(deps);
    const set = await automations.setInputValue({ automationId: "builtin-1", inputKey: "default_profile", valueJson: JSON.stringify("prof-d") });
    const inputs = JSON.parse(set.automation!.inputsJson) as Record<string, unknown>;
    expect(inputs["default_profile"]).toBe("prof-d");
    expect(inputs["channels"]).toEqual({ C0123456789: "prof-a" }); // untouched
    await expectCode(
      automations.setInputValue({ automationId: "builtin-1", inputKey: "default_profile", valueJson: JSON.stringify(7) }),
      Code.InvalidArgument,
    );
    await expectCode(
      automations.setInputValue({ automationId: "builtin-1", inputKey: "channels", valueJson: "{}" }),
      Code.InvalidArgument,
    );
  });

  test("SetMapInputEntry accepts a scalar-valued map entry (the Slack channels map)", async () => {
    const deps = adminDeps();
    const stored = builtinStored();
    const channels = SLACK_BRAIN_DEFINITION.inputsSchema.find((f) => f.key === "channels")!;
    stored.versions.get(1)!.inputsSchema = [...stored.versions.get(1)!.inputsSchema, channels];
    deps.fake.automations.set("builtin-1", stored);
    const { automations } = clients(deps);
    const set = await automations.setMapInputEntry({
      automationId: "builtin-1",
      inputKey: "channels",
      entryKey: "C0123456789",
      valueJson: JSON.stringify("prof-a"),
      enable: true,
    });
    expect((JSON.parse(set.automation!.inputsJson) as { channels: Record<string, unknown> }).channels).toEqual({
      C0123456789: "prof-a",
    });
    await expectCode(
      automations.setMapInputEntry({ automationId: "builtin-1", inputKey: "channels", entryKey: "C0123456789", valueJson: JSON.stringify({ id: "x" }) }),
      Code.InvalidArgument,
    );
  });

  test("SetBlockOverrides enforces tunable fields and re-validates the merged config", async () => {
    const deps = adminDeps();
    deps.fake.automations.set("builtin-1", builtinStored());
    const { automations } = clients(deps);
    const ok = await automations.setBlockOverrides({
      automationId: "builtin-1",
      overridesJson: JSON.stringify({ launch: { promptTemplate: "Review it carefully" } }),
    });
    expect(JSON.parse(ok.automation!.blockOverridesJson)).toEqual({ launch: { promptTemplate: "Review it carefully" } });

    const notTunable = await expectCode(
      automations.setBlockOverrides({ automationId: "builtin-1", overridesJson: JSON.stringify({ launch: { profileId: "other" } }) }),
      Code.InvalidArgument,
    );
    expect(notTunable.message).toContain("not tunable");

    await expectCode(
      automations.setBlockOverrides({ automationId: "builtin-1", overridesJson: JSON.stringify({ ghost: { promptTemplate: "x" } }) }),
      Code.InvalidArgument,
    );
    // Tunable but the merged config fails the block's schema (promptTemplate must be a string).
    await expectCode(
      automations.setBlockOverrides({ automationId: "builtin-1", overridesJson: JSON.stringify({ launch: { promptTemplate: 42 } }) }),
      Code.InvalidArgument,
    );
  });

  test("SetInputs rejects undeclared keys", async () => {
    const deps = adminDeps();
    deps.fake.automations.set("builtin-1", builtinStored());
    const { automations } = clients(deps);
    const err = await expectCode(
      automations.setInputs({ automationId: "builtin-1", inputsJson: JSON.stringify({ nope: 1 }) }),
      Code.InvalidArgument,
    );
    expect(err.message).toContain("inputs.nope");
  });

  test("SetInputs rejects VALUES the schema refuses, one routed line per error (phase 4.3b)", async () => {
    // The schema declares `mention` as a string. A number is declared-but-wrong:
    // the undeclared-key check passes and the value check must catch it, in
    // the `inputs.<key>: message` form the web routes back to the field.
    const deps = adminDeps();
    deps.fake.automations.set("builtin-1", builtinStored());
    const { automations } = clients(deps);
    const err = await expectCode(
      automations.setInputs({ automationId: "builtin-1", inputsJson: JSON.stringify({ mention: 42 }) }),
      Code.InvalidArgument,
    );
    expect(err.rawMessage).toBe("inputs.mention: must be text");
    // Nothing was stored.
    expect(deps.fake.automations.get("builtin-1")!.meta.inputs).not.toHaveProperty("mention", 42);
  });

  test("SetInputs routes map-row errors by path (review-shaped schema)", async () => {
    const deps = adminDeps();
    const b = builtinStored();
    b.versions.get(1)!.inputsSchema = [
      {
        key: "repos",
        label: "Repositories",
        type: "map",
        keyNoun: "repository",
        required: true,
        valueShape: {
          mode: { type: "enum", values: ["auto", "on_request"] },
          autofix: { type: "boolean" },
        },
      },
    ];
    deps.fake.automations.set("builtin-1", b);
    const { automations } = clients(deps);
    const err = await expectCode(
      automations.setInputs({
        automationId: "builtin-1",
        inputsJson: JSON.stringify({ repos: { "acme/x": { mode: "never", autofix: true }, bad: { mode: "auto", autofix: false } } }),
      }),
      Code.InvalidArgument,
    );
    expect(err.rawMessage).toBe(
      "inputs.repos.acme/x.mode: must be one of auto, on_request; inputs.repos.bad: not a valid owner/repo",
    );
  });

  test("CreateAutomation and RunNow validate input values too", async () => {
    const deps = adminDeps();
    const { automations } = clients(deps);
    const schema = cronDefinition({
      trigger: { kind: "manual" },
      inputsSchema: [{ key: "limit", label: "Limit", type: "number", required: true }],
    });
    const err = await expectCode(
      automations.createAutomation({
        name: "x",
        description: "",
        enabled: false,
        definitionJson: JSON.stringify(schema),
        inputsJson: JSON.stringify({ limit: "ten" }),
      }),
      Code.InvalidArgument,
    );
    expect(err.rawMessage).toBe("inputs.limit: must be a number");

    const created = await automations.createAutomation({
      name: "x",
      description: "",
      enabled: false,
      definitionJson: JSON.stringify(schema),
      inputsJson: JSON.stringify({ limit: 10 }),
    });
    const id = created.automation!.id;
    // RunNow validates the MERGED values (its override persists), so a bad
    // override is refused before anything is stored or started.
    const runErr = await expectCode(
      automations.runNow({ automationId: id, inputsJson: JSON.stringify({ limit: false }) }),
      Code.InvalidArgument,
    );
    expect(runErr.rawMessage).toBe("inputs.limit: must be a number");
    expect(deps.fake.automations.get(id)!.meta.inputs).toEqual({ limit: 10 });
    // And an undeclared override key is refused like SetInputs.
    const strayErr = await expectCode(
      automations.runNow({ automationId: id, inputsJson: JSON.stringify({ stray: 1 }) }),
      Code.InvalidArgument,
    );
    expect(strayErr.rawMessage).toContain("inputs.stray");
  });

  test("Duplicate folds overrides into an editable user copy", async () => {
    const deps = adminDeps();
    const b = builtinStored();
    b.meta.blockOverrides = { launch: { promptTemplate: "overridden" } };
    deps.fake.automations.set("builtin-1", b);
    const { automations } = clients(deps);
    const copy = await automations.duplicateAutomation({ automationId: "builtin-1" });
    expect(copy.automation?.kind).toBe("user");
    expect(copy.automation?.name).toBe("PR review (copy)");
    expect(copy.automation?.enabled).toBe(false);
    const d = JSON.parse(copy.automation!.version!.definitionJson) as AutomationDefinition;
    expect(d.blocks[0]!.config["promptTemplate"]).toBe("overridden");
    expect(JSON.parse(copy.automation!.blockOverridesJson)).toEqual({});
    // The copy is editable.
    const saved = await automations.saveVersion({ automationId: copy.automation!.id, definitionJson: JSON.stringify(cronDefinition()) });
    expect(saved.automation?.currentVersion).toBe(2);
  });

  test("TestRender renders every block against the scope and reports filter verdicts", async () => {
    const deps = adminDeps();
    const { automations } = clients(deps);
    const created = await automations.createAutomation({
      name: "Gate",
      description: "",
      enabled: false,
      definitionJson: JSON.stringify(
        cronDefinition({
          trigger: { kind: "manual" },
          blocks: [
            { id: "gate", type: "filter", config: { conditions: { mode: "all", conditions: [{ path: "inputs.mention", op: "equals", value: "@engrams" }] } } },
            { id: "launch", type: "create_session", config: { profileId: "profile-1", promptTemplate: "Hi ${{ inputs.mention }}" } },
          ],
        }),
      ),
      inputsJson: "{}",
    });
    const pass = await automations.testRender({ automationId: created.automation!.id, sample: { case: undefined } });
    expect(pass.errors).toEqual([]);
    expect(pass.blocks.map((b) => b.blockId)).toEqual(["gate", "launch"]);
    expect(pass.blocks[0]!.filterPass).toBe(true);
    expect(JSON.parse(pass.blocks[1]!.renderedJson)).toMatchObject({ promptTemplate: "Hi @engrams" });
    expect(JSON.parse(pass.blocks[1]!.scopeJson)).toMatchObject({ inputs: { mention: "@engrams" } });

    const fail = await automations.testRender({
      automationId: created.automation!.id,
      inputsJson: JSON.stringify({ mention: "@other" }),
      sample: { case: undefined },
    });
    expect(fail.blocks.map((b) => b.blockId)).toEqual(["gate"]);
    expect(fail.blocks[0]!.filterPass).toBe(false);

    const broken = await automations.testRender({
      automationId: created.automation!.id,
      draftDefinitionJson: JSON.stringify(
        cronDefinition({ trigger: { kind: "manual" }, blocks: [{ id: "launch", type: "create_session", config: { profileId: "profile-1", promptTemplate: "${{ inputs.missing }}" } }] }),
      ),
      sample: { case: undefined },
    });
    expect(broken.errors[0]).toMatchObject({ blockId: "launch", field: "promptTemplate" });
  });

  test("TestRender previews an unsaved draft with no automation row", async () => {
    const { automations } = clients(adminDeps());
    const draft = cronDefinition({
      trigger: { kind: "manual" },
      inputsSchema: [{ key: "mention", label: "Mention", type: "string", default: "@engrams" }],
      blocks: [
        { id: "launch", type: "create_session", config: { profileId: "profile-1", promptTemplate: "Hi ${{ inputs.mention }}" } },
      ],
    });
    const rendered = await automations.testRender({
      automationId: "",
      draftDefinitionJson: JSON.stringify(draft),
      sample: { case: undefined },
    });
    expect(rendered.errors).toEqual([]);
    expect(JSON.parse(rendered.blocks[0]!.renderedJson)).toMatchObject({ promptTemplate: "Hi @engrams" });

    await expect(
      automations.testRender({ automationId: "", sample: { case: undefined } }),
    ).rejects.toThrow(/draft_definition_json is required/);
  });

  test("DryRun and RunNow admit through dispatch; DryRun flags the run", async () => {
    const starts: string[] = [];
    const deps = adminDeps({ workflowStarter: { async start(_i, id) { starts.push(id); } } });
    const { automations } = clients(deps);
    const created = await automations.createAutomation({
      name: "Manual",
      description: "",
      enabled: true,
      definitionJson: JSON.stringify(cronDefinition({ trigger: { kind: "manual" } })),
      inputsJson: "{}",
    });
    const dry = await automations.dryRun({ automationId: created.automation!.id, sample: { case: undefined } });
    expect(dry.runId).toBe(`autorun:${created.automation!.id}:dryrun:fixed-id`);
    expect(deps.fake.runs.get(dry.runId)?.dryRun).toBe(true);
    const live = await automations.runNow({ automationId: created.automation!.id });
    expect(deps.fake.runs.get(live.runId)?.dryRun).toBe(false);
    expect(deps.fake.runs.get(live.runId)?.trigger.source).toBe("manual");
    expect(starts).toEqual([dry.runId, live.runId]);
  });

  test("an ad-hoc run of a cron automation carries a would-be scheduled_for; a manual one does not", async () => {
    const deps = adminDeps({ workflowStarter: { async start() {} } });
    const { automations } = clients(deps);
    const cron = await automations.createAutomation({
      name: "Cron",
      description: "",
      enabled: true,
      definitionJson: JSON.stringify(cronDefinition()),
      inputsJson: "{}",
    });
    const dry = await automations.dryRun({ automationId: cron.automation!.id, sample: { case: undefined } });
    const row = deps.fake.runs.get(dry.runId)!;
    expect(row.scheduledFor).toBeInstanceOf(Date);
    expect(row.scheduledFor?.toISOString()).toBe(row.trigger.receivedAt);
    const manual = await automations.createAutomation({
      name: "Manual2",
      description: "",
      enabled: true,
      definitionJson: JSON.stringify(cronDefinition({ trigger: { kind: "manual" } })),
      inputsJson: "{}",
    });
    const m = await automations.runNow({ automationId: manual.automation!.id });
    expect(deps.fake.runs.get(m.runId)?.scheduledFor).toBeNull();
  });

  test("DraftAutomation boots a drafting session bound to a fresh disabled automation", async () => {
    const sessions: Array<{ sessionId: string; automationId: string; prompt: string }> = [];
    const deps = adminDeps({
      orgId: "org-test",
      startDraftSession: async (input) => {
        expect(input.ownerIsAdmin).toBe(true);
        sessions.push({
          sessionId: input.sessionId,
          automationId: input.automationId,
          prompt: input.prompt,
        });
      },
    });
    const { automations } = clients(deps);
    const req = {
      prompt: "When a PR opens, run the tests",
      profileId: "profile-1",
      idempotencyKey: "draft-key-1",
    };
    const first = await automations.draftAutomation(req);
    expect(first.created).toBe(true);
    expect(sessions[0]).toMatchObject({
      sessionId: first.sessionId,
      automationId: first.automationId,
    });
    const row = await automations.getAutomation({
      lookup: { case: "id", value: first.automationId },
    });
    expect(row.automation?.enabled).toBe(false);
    expect(row.automation?.draftSessionId).toBe(first.sessionId);

    // A byte-identical retry replays without a second session.
    const second = await automations.draftAutomation(req);
    expect(second.created).toBe(false);
    expect(second.automationId).toBe(first.automationId);
    expect(sessions).toHaveLength(1);
  });

  test("RunNow and DryRun target the named entrypoint; an unknown one is refused (D9)", async () => {
    const deps = adminDeps({ workflowStarter: { async start() {} } });
    const { automations } = clients(deps);
    const created = await automations.createAutomation({
      name: "TwoWays",
      description: "",
      enabled: true,
      definitionJson: JSON.stringify(
        cronDefinition({
          trigger: { kind: "manual" },
          entrypoints: [
            {
              id: "sweep",
              trigger: { kind: "cron", schedule: "*/5 * * * *", timezone: "UTC" },
              blocks: [],
            },
          ],
        }),
      ),
      inputsJson: "{}",
    });
    const id = created.automation!.id;

    const swept = await automations.runNow({ automationId: id, entrypointId: "sweep" });
    const sweptRow = deps.fake.runs.get(swept.runId)!;
    expect(sweptRow.entrypointId).toBe("sweep");
    expect(swept.runId).toContain(":sweep:");
    // The targeted entrypoint is cron, so the ad-hoc run synthesizes its
    // would-be scheduled_for even though MAIN is manual.
    expect(sweptRow.scheduledFor).toBeInstanceOf(Date);

    const main = await automations.runNow({ automationId: id });
    expect(deps.fake.runs.get(main.runId)?.entrypointId).toBe("main");
    expect(deps.fake.runs.get(main.runId)?.scheduledFor).toBeNull();

    await expect(
      automations.dryRun({ automationId: id, sample: { case: undefined }, entrypointId: "gone" }),
    ).rejects.toThrow(/entrypoint "gone"/);
  });

  test("re-enabling schedules the next fire from a cron entrypoint, not only a cron main trigger", async () => {
    const deps = adminDeps();
    const { automations } = clients(deps);
    const created = await automations.createAutomation({
      name: "ScheduledWay",
      description: "",
      enabled: true,
      definitionJson: JSON.stringify(
        cronDefinition({
          trigger: { kind: "manual" },
          entrypoints: [
            {
              id: "sweep",
              trigger: { kind: "cron", schedule: "*/5 * * * *", timezone: "UTC" },
              blocks: [],
            },
          ],
        }),
      ),
      inputsJson: "{}",
    });
    const id = created.automation!.id;
    await automations.setAutomationEnabled({ id, enabled: false });
    expect(deps.fake.automations.get(id)!.meta.nextFireAt).toBeNull();
    await automations.setAutomationEnabled({ id, enabled: true });
    expect(deps.fake.automations.get(id)!.meta.nextFireAt).toBeInstanceOf(Date);
  });

  test("ListInputKeyOptions goes through the injected source", async () => {
    const { automations } = clients(
      adminDeps({
        inputKeyOptions: {
          async list(noun) { return [{ key: `${noun}-1`, label: "One" }]; },
          async describe(_noun, keys) { return keys.map((key) => ({ key, label: key })); },
        },
      }),
    );
    const res = await automations.listInputKeyOptions({ noun: "repository" });
    expect(res.options.map((o) => ({ key: o.key, label: o.label }))).toEqual([
      { key: "repository-1", label: "One" },
    ]);
  });

  test("DescribeInputKeys labels the keys it is handed: trimmed, deduplicated, none → no provider call", async () => {
    const seen: string[][] = [];
    const { automations } = clients(
      adminDeps({
        inputKeyOptions: {
          async list() { return []; },
          async describe(noun, keys) {
            seen.push([...keys]);
            return keys.map((key) => ({ key, label: `#${noun}-${key}` }));
          },
        },
      }),
    );
    const res = await automations.describeInputKeys({ noun: "channel", keys: [" C1", "C2", "C1", ""] });
    expect(res.options.map((o) => [o.key, o.label])).toEqual([["C1", "#channel-C1"], ["C2", "#channel-C2"]]);
    const empty = await automations.describeInputKeys({ noun: "channel", keys: [] });
    expect(empty.options).toEqual([]);
    expect(seen).toEqual([["C1", "C2"]]);
  });
});

describe("AutomationRunService", () => {
  function run(id: string, status: string, createdAt: Date, extra: Partial<AutomationRunRow> = {}): AutomationRunRow {
    return {
      id,
      automationId: "automation-1",
      entrypointId: "main",
      instanceId: "",
      version: 1,
      trigger: { source: "manual", receivedAt: createdAt.toISOString() },
      deliveryKey: `manual:${id}`,
      concurrencyKey: null,
      renderedPrompt: null,
      renderedTitle: null,
      taskId: null,
      sessionId: null,
      status,
      error: null,
      scheduledFor: null,
      leaseOwner: null,
      leaseExpiresAt: null,
      startedAt: null,
      endedAt: null,
      dryRun: false,
      createdAt,
      ...extra,
    };
  }
  const at = (m: number) => new Date(NOW.getTime() - m * 60_000);

  function seeded() {
    const deps = adminDeps();
    const stored = builtinStored("automation-1");
    stored.meta.kind = "user";
    stored.meta.builtinKey = null;
    deps.fake.automations.set("automation-1", stored);
    for (const r of [
      run("r1", "completed", at(1)),
      run("r2", "filtered", at(2)),
      run("r3", "filtered", at(3)),
      run("r4", "failed", at(4)),
      run("r5", "running", at(5)),
    ]) {
      deps.fake.runs.set(r.id, r);
    }
    return deps;
  }

  test("ListRuns collapses consecutive filtered runs into windows", async () => {
    const { runsApi } = clients(seeded());
    const res = await runsApi.listRuns({ automationId: "automation-1" });
    expect(res.runs.map((r) => r.id)).toEqual(["r1", "r4", "r5"]);
    expect(res.filtered).toEqual([
      expect.objectContaining({ count: 2, beforeRunId: "r4" }),
    ]);
    const all = await runsApi.listRuns({ automationId: "automation-1", includeFiltered: true });
    expect(all.runs).toHaveLength(5);
    expect(all.filtered).toEqual([]);
  });

  test("GetRun returns step runs with session ids", async () => {
    const deps = seeded();
    const { runsApi } = clients(deps);
    deps.fake.runs.set("r1", run("r1", "completed", at(1)));
    const fake2 = fakeStore({
      automations: [...deps.fake.automations.values()],
      runs: [...deps.fake.runs.values()],
      steps: [
        { runId: "r1", blockId: "launch", attempt: 0, status: "succeeded", inputs: { a: 1 }, outputs: { session_id: "sess-1" }, error: null, startedAt: NOW, endedAt: NOW },
        { runId: "r1", blockId: "poll[2].tick", attempt: 1, status: "failed", inputs: null, outputs: null, error: "boom", startedAt: NOW, endedAt: NOW },
      ],
    });
    const api = clients({ ...deps, store: fake2.store }).runsApi;
    const res = await api.getRun({ runId: "r1" });
    expect(res.run?.brief?.status).toBe("completed");
    expect(res.run?.steps).toHaveLength(2);
    expect(res.run?.steps[0]).toMatchObject({ blockId: "launch", sessionId: "sess-1", outputsJson: JSON.stringify({ session_id: "sess-1" }) });
    expect(res.run?.steps[1]).toMatchObject({ blockId: "poll[2].tick", attempt: 1, error: "boom" });
    expect(res.run?.sessionIds).toEqual(["sess-1"]);
    void runsApi;
  });

  test("StopRun sends a keyed stop to the run mailbox only while it is live", async () => {
    const sent: Array<{ runId: string; message: AutomationInbox; key: string }> = [];
    const deps = seeded();
    deps.sender = { async send(runId, message, key) { sent.push({ runId, message, key }); } };
    const { runsApi } = clients(deps);
    expect((await runsApi.stopRun({ runId: "r5", reason: "operator" })).sent).toBe(true);
    expect(sent).toEqual([{ runId: "r5", message: { kind: "stop", reason: "operator" }, key: "autorun:r5:stop:fixed-id" }]);
    expect((await runsApi.stopRun({ runId: "r1" })).sent).toBe(false);
    await expectCode(runsApi.stopRun({ runId: "nope" }), Code.NotFound);
  });

  test("RetryRun starts a fresh run with the original trigger payload", async () => {
    const starts: string[] = [];
    const deps = seeded();
    deps.workflowStarter = { async start(_i, id) { starts.push(id); } };
    deps.fake.runs.set("r4", run("r4", "failed", at(4), { trigger: { source: "integration", eventKey: "issues.opened", payload: { n: 1 }, receivedAt: at(4).toISOString() } }));
    const { runsApi } = clients(deps);
    const res = await runsApi.retryRun({ runId: "r4", fromStepId: "launch" });
    expect(res.runId).toBe("autorun:automation-1:retry:fixed-id");
    expect(deps.fake.runs.get(res.runId)?.trigger).toMatchObject({ source: "manual", eventKey: "issues.opened", payload: { n: 1 } });
    expect(starts).toEqual([res.runId]);
  });
});

describe("triggerSummary", () => {
  test("renders each trigger kind", () => {
    expect(triggerSummary(cronDefinition())).toBe("Cron · 0 9 * * * America/Los_Angeles");
    expect(
      triggerSummary(cronDefinition({ trigger: { kind: "integration", provider: "github", connectionId: "c", eventKeys: ["pull_request.opened", "pull_request.synchronize"], scope: { values: ["a/b", "c/d"] } } })),
    ).toBe("Github · pull_request.opened, pull_request.synchronize · 2 scoped");
    expect(triggerSummary(cronDefinition({ trigger: { kind: "manual" } }))).toBe("Manual");
    expect(triggerSummary(cronDefinition({ trigger: { kind: "webhook", registrationId: "team-gh", events: ["push"] } }))).toBe("Webhook · team-gh · push");
  });
});

describe("AutomationService.EvalCode", () => {
  test("runs the real sandbox and returns value, logs, duration", async () => {
    const { automations } = clients(adminDeps());
    const response = await automations.evalCode({
      source: `export default ({ event }) => { console.log("seen", event.n); return event.n * 2; };`,
      mode: "value",
      inputJson: JSON.stringify({ event: { n: 21 } }),
    });
    expect(response.valueJson).toBe("42");
    expect(response.logs).toEqual(["log: seen 21"]);
  });

  test("validates mode and input_json; rate limits per user", async () => {
    const { automations } = clients(adminDeps());
    await expectCode(automations.evalCode({ source: "export default () => 1;", mode: "maybe", inputJson: "" }), Code.InvalidArgument);
    await expectCode(automations.evalCode({ source: "export default () => 1;", mode: "value", inputJson: "[1]" }), Code.InvalidArgument);

    let calls = 0;
    const limited = clients(adminDeps({ evalCode: async () => { calls += 1; return { ok: true, value: calls, durationMs: 1, logs: [] }; } }));
    for (let i = 0; i < EVAL_CODE_LIMIT_PER_MINUTE; i += 1) {
      await limited.automations.evalCode({ source: "export default () => 1;", mode: "value", inputJson: "" });
    }
    await expectCode(limited.automations.evalCode({ source: "export default () => 1;", mode: "value", inputJson: "" }), Code.ResourceExhausted);
  });
});

describe("integration triggers + catalogs", () => {
  const integrationDefinition = (scope?: { values: string[] } | { fromInput: string }) =>
    cronDefinition({
      trigger: { kind: "integration", provider: "github", connectionId: "conn-github", eventKeys: ["pull_request.opened", "issue_comment.created"], ...(scope ? { scope } : {}) },
    });

  test("create round-trips an integration trigger and rejects undeclared keys", async () => {
    const { automations } = clients(adminDeps());
    const created = await automations.createAutomation({ name: "PR watcher", description: "", enabled: true, definitionJson: JSON.stringify(integrationDefinition({ fromInput: "repos" })), inputsJson: "{}" });
    const d = JSON.parse(created.automation!.version!.definitionJson) as AutomationDefinition;
    expect(d.trigger).toMatchObject({ kind: "integration", scope: { fromInput: "repos" } });
    const err = await expectCode(
      automations.createAutomation({
        name: "x", description: "", enabled: true,
        definitionJson: JSON.stringify(cronDefinition({ trigger: { kind: "integration", provider: "github", connectionId: "c", eventKeys: ["made.up"] } })),
        inputsJson: "{}",
      }),
      Code.InvalidArgument,
    );
    expect(err.message).toContain("trigger.eventKeys");
  });

  test("listEventCatalog serves labels, schemas, samples, observed and hidden flags", async () => {
    const latest = { issue: { title: "from-ledger" } };
    const { automations } = clients(
      adminDeps({
        connections: {
          getDefault: async () => ({
            id: "conn-github", alias: "default", provider: "github", displayName: "GitHub (default)",
            isDefault: true, genericOidcIssuer: true, config: {}, enabled: true, testedAt: null,
            createdAt: NOW, updatedAt: NOW,
          }),
        },
        integrationEvents: {
          getLatest: async (_c: string, eventKey: string) =>
            eventKey === "issues.opened"
              ? { id: "evt-1", provider: "github", connectionId: "conn-github", eventKey, deliveryId: "d1", payload: latest, scopeValue: null, receivedAt: NOW }
              : null,
          listObservedEventKeys: async () => ["issues.opened"],
          list: async () => [],
          getById: async () => null,
          listObservedScopeValues: async () => [],
        },
      }),
    );
    const response = await automations.listEventCatalog({ provider: "github" });
    const issues = response.events.find((e) => e.key === "issues.opened");
    expect(issues).toMatchObject({ observed: true });
    expect(JSON.parse(issues!.sampleJson)).toEqual(latest);
    const pr = response.events.find((e) => e.key === "pull_request.opened");
    expect(pr).toMatchObject({ observed: false, hidden: false });
    expect(JSON.parse(pr!.sampleJson)).toBeTruthy();
    expect(response.events.find((e) => e.key === "installation.created")?.hidden).toBe(true);
    expect(response.scope).toMatchObject({ key: "repositories" });
  });

  test("listActionCatalog is a member-safe projection", async () => {
    const { automations } = clients(adminDeps());
    const response = await automations.listActionCatalog({ provider: "github" });
    const post = response.actions.find((a) => a.id === "create_issue_comment");
    expect(post).toBeDefined();
    expect(Object.keys(post!)).not.toContain("execute");
    await expectCode(automations.listActionCatalog({ provider: "notaprovider" }), Code.InvalidArgument);
  });

  test("listEventSamples reads the ledger for integration triggers", async () => {
    const deps = adminDeps({
      integrationEvents: {
        getLatest: async () => null,
        listObservedEventKeys: async () => [],
        list: async () => [
          { id: "evt-1", provider: "github", connectionId: "conn-github", eventKey: "pull_request.opened", deliveryId: "d1", payload: { a: 1 }, scopeValue: null, receivedAt: NOW },
          { id: "evt-2", provider: "github", connectionId: "conn-github", eventKey: "push", deliveryId: "d2", payload: {}, scopeValue: null, receivedAt: NOW },
        ],
        getById: async () => null,
        listObservedScopeValues: async () => [],
      },
    });
    const { automations } = clients(deps);
    const created = await automations.createAutomation({ name: "PR watcher", description: "", enabled: true, definitionJson: JSON.stringify(integrationDefinition()), inputsJson: "{}" });
    const res = await automations.listEventSamples({ automationId: created.automation!.id });
    // Only the declared keys of this trigger.
    expect(res.samples.map((s) => s.id)).toEqual(["evt-1"]);
  });
});

describe("WebhookRegistrationService", () => {
  test("seals a generated secret under the deterministic ref and returns it once", async () => {
    const puts: Array<{ name: string; value: string }> = [];
    const { registrations } = clients(
      adminDeps({
        orgSecret: { async putSecret(req) { puts.push(req); }, async deleteSecret() { return { deleted: true }; } },
        randomSecret: () => "s3cr3t",
      }),
    );
    const res = await registrations.createWebhookRegistration({ id: "team-hook", name: "Team", verificationScheme: "generic_hmac_sha256" });
    expect(res.secret).toBe("s3cr3t");
    expect(puts).toEqual([{ name: "webhook.team-hook.secret", value: "s3cr3t" }]);
    expect(res.registration?.verificationScheme).toBe("generic_hmac_sha256");
  });

  test("provider signature schemes and ingress-backed provider hints are rejected", async () => {
    const { registrations } = clients(adminDeps({ orgSecret: { async putSecret() {}, async deleteSecret() { return { deleted: true }; } } }));
    await expectCode(registrations.createWebhookRegistration({ id: "gh", name: "x", verificationScheme: "github_hmac_sha256" }), Code.InvalidArgument);
    await expectCode(registrations.createWebhookRegistration({ id: "gh", name: "x", verificationScheme: "generic_hmac_sha256", providerHint: "github" }), Code.InvalidArgument);
  });

  test("refuses deletion while an automation is bound, then deletes after archive", async () => {
    const deletes: string[] = [];
    const deps = adminDeps({ orgSecret: { async putSecret() {}, async deleteSecret(req) { deletes.push(req.name); return { deleted: true }; } } });
    const { automations, registrations } = clients(deps);
    await registrations.createWebhookRegistration({ id: "team-hook", name: "Team", verificationScheme: "generic_hmac_sha256" });
    const created = await automations.createAutomation({
      name: "Hooked", description: "", enabled: true,
      definitionJson: JSON.stringify(cronDefinition({ trigger: { kind: "webhook", registrationId: "team-hook", events: ["push"] } })),
      inputsJson: "{}",
    });
    await expectCode(registrations.deleteWebhookRegistration({ id: "team-hook" }), Code.FailedPrecondition);
    await automations.archiveAutomation({ id: created.automation!.id });
    expect((await registrations.deleteWebhookRegistration({ id: "team-hook" })).deleted).toBe(true);
    expect(deletes).toEqual(["webhook.team-hook.secret"]);
  });
});

// ---------------------------------------------------------------------------
// ADR 0120: workstream kickoff + instance RPCs
// ---------------------------------------------------------------------------

import type {
  AutomationInstanceRow,
  AutomationInstanceStore,
} from "../db/automation-instances.ts";

function fakeInstanceStore() {
  const rows = new Map<string, AutomationInstanceRow>();
  const handles = new Map<string, { instanceId: string; writtenBy: string; createdAt: Date }>();
  const drops: Array<{ automationId: string; entrypointId: string; eventKey: string; reason: string; detail: string }> = [];
  let seq = 0;
  const openByKey = (automationId: string, key: string) =>
    [...rows.values()].find(
      (r) => r.automationId === automationId && r.key === key && r.status === "open",
    ) ?? null;
  const store: AutomationInstanceStore = {
    async openInstance(input) {
      const existing = openByKey(input.automationId, input.key);
      if (existing) return existing;
      const row: AutomationInstanceRow = {
        id: `ai_rpc${++seq}`,
        automationId: input.automationId,
        key: input.key,
        label: null,
        status: "open",
        inputs: input.inputs,
        openedBy: input.openedBy,
        openedAt: NOW,
        closedAt: null,
        closeReason: null,
      };
      rows.set(row.id, row);
      return row;
    },
    async getInstance(id) {
      return rows.get(id) ?? null;
    },
    async getOpenInstanceByKey(automationId, key) {
      return openByKey(automationId, key);
    },
    async listOpenInstances(automationId, limit = 500) {
      return [...rows.values()]
        .filter((r) => r.automationId === automationId && r.status === "open")
        .slice(0, limit);
    },
    async listInstances(automationId, opts = {}) {
      return [...rows.values()].filter(
        (r) =>
          r.automationId === automationId &&
          (opts.includeClosed === true || r.status === "open"),
      );
    },
    async listInstanceHandles(instanceId) {
      return [...handles.entries()]
        .filter(([, v]) => v.instanceId === instanceId)
        .map(([handle, v]) => ({ handle, writtenBy: v.writtenBy, createdAt: v.createdAt }));
    },
    async closeInstance({ instanceId, reason }) {
      const row = rows.get(instanceId);
      if (!row || row.status !== "open") return false;
      row.status = "closed";
      row.closedAt = NOW;
      row.closeReason = reason ?? null;
      return true;
    },
    async recordInstanceHandle(input) {
      handles.set(input.handle, {
        instanceId: input.instanceId,
        writtenBy: input.writtenBy,
        createdAt: NOW,
      });
      return { kind: "recorded" };
    },
    async resolveHandles() {
      return [];
    },
    async openHandleOwners() {
      return [];
    },
    async recordDrop(input) {
      drops.push(input);
    },
    async listRecentDrops(automationId, limit = 50) {
      return drops
        .filter((d) => d.automationId === automationId)
        .slice(-limit)
        .reverse()
        .map((d, i) => ({ ...d, id: i + 1, droppedAt: NOW }));
    },
  };
  return { store, rows, handles, drops };
}

function instancedDefinitionJson(extra: Record<string, unknown> = {}): string {
  return JSON.stringify(
    cronDefinition({
      trigger: { kind: "manual" },
      inputsSchema: [
        { key: "project", label: "Project", type: "string", default: "none" },
        { key: "mention", label: "Mention", type: "string", default: "@engrams" },
      ],
      settings: {
        endSessionsOnFinish: false,
        instance: { keyTemplate: "project-${{ inputs.project }}", ...extra },
      },
    }),
  );
}

describe("workstream kickoff + instance RPCs (ADR 0120)", () => {
  test("an instanced automation rejects legacy inputs_json; a non-instanced one rejects instance_key", async () => {
    const inst = fakeInstanceStore();
    const deps = adminDeps({ instances: inst.store });
    const { automations } = clients(deps);
    const instanced = await automations.createAutomation({
      name: "Templated",
      description: "",
      enabled: true,
      definitionJson: instancedDefinitionJson(),
      inputsJson: "{}",
    });
    await expect(
      automations.runNow({
        automationId: instanced.automation!.id,
        inputsJson: JSON.stringify({ project: "ENG-1" }),
      }),
    ).rejects.toMatchObject({ code: Code.FailedPrecondition });

    const plain = await automations.createAutomation({
      name: "Plain",
      description: "",
      enabled: true,
      definitionJson: JSON.stringify(cronDefinition({ trigger: { kind: "manual" } })),
      inputsJson: "{}",
    });
    await expect(
      automations.runNow({ automationId: plain.automation!.id, instanceKey: "project-ENG-1" }),
    ).rejects.toMatchObject({ code: Code.InvalidArgument });
  });

  test("instance_key opens with merged validated inputs, joins idempotently, and refuses a join snapshot", async () => {
    const inst = fakeInstanceStore();
    const deps = adminDeps({ instances: inst.store });
    const { automations } = clients(deps);
    const created = await automations.createAutomation({
      name: "Templated",
      description: "",
      enabled: true,
      definitionJson: instancedDefinitionJson(),
      inputsJson: "{}",
    });
    const id = created.automation!.id;

    const first = await automations.runNow({
      automationId: id,
      instanceKey: "project-ENG-1",
      instanceInputsJson: JSON.stringify({ project: "ENG-1" }),
    });
    const instance = [...inst.rows.values()][0]!;
    expect(instance).toMatchObject({
      key: "project-ENG-1",
      // Snapshot = schema defaults overlaid with the kickoff values.
      inputs: { project: "ENG-1", mention: "@engrams" },
    });
    expect(first.runId).toBe(`autorun:${id}:main:i-${instance.id}:manual:fixed-id`);
    expect(deps.fake.runs.get(first.runId)?.instanceId).toBe(instance.id);

    // Joining the open workstream: fine bare, refused with a new snapshot.
    await automations.runNow({ automationId: id, instanceKey: "project-ENG-1" });
    expect(inst.rows.size).toBe(1);
    await expect(
      automations.runNow({
        automationId: id,
        instanceKey: "project-ENG-1",
        instanceInputsJson: JSON.stringify({ project: "ENG-2" }),
      }),
    ).rejects.toMatchObject({ code: Code.FailedPrecondition });

    // A bad kickoff value never opens: enum/type validation runs first.
    await expect(
      automations.runNow({
        automationId: id,
        instanceKey: "project-ENG-3",
        instanceInputsJson: JSON.stringify({ ghost: true }),
      }),
    ).rejects.toThrow();
    expect(inst.rows.size).toBe(1);
  });

  test("without instance_key the declared key template resolves; require joins-or-refuses", async () => {
    const inst = fakeInstanceStore();
    const deps = adminDeps({ instances: inst.store });
    const { automations } = clients(deps);
    const open = await automations.createAutomation({
      name: "Open",
      description: "",
      enabled: true,
      definitionJson: instancedDefinitionJson(),
      inputsJson: JSON.stringify({ project: "ENG-9" }),
    });
    const run = await automations.runNow({ automationId: open.automation!.id });
    const instance = [...inst.rows.values()][0]!;
    expect(instance.key).toBe("project-ENG-9");
    expect(deps.fake.runs.get(run.runId)?.instanceId).toBe(instance.id);

    const gated = await automations.createAutomation({
      name: "Gated",
      description: "",
      enabled: true,
      definitionJson: instancedDefinitionJson({ entrypoints: { main: { admit: "require" } } }),
      inputsJson: JSON.stringify({ project: "ENG-10" }),
    });
    await expect(
      automations.runNow({ automationId: gated.automation!.id }),
    ).rejects.toMatchObject({ code: Code.FailedPrecondition });
    await expect(
      automations.runNow({ automationId: gated.automation!.id, instanceKey: "project-ENG-10" }),
    ).rejects.toMatchObject({ code: Code.FailedPrecondition });
  });

  test("ListInstances/GetInstance/CloseInstance/ListRecentDrops round-trip; ListRuns filters by workstream", async () => {
    const inst = fakeInstanceStore();
    const deps = adminDeps({ instances: inst.store });
    const { automations, runsApi } = clients(deps);
    const created = await automations.createAutomation({
      name: "Templated",
      description: "",
      enabled: true,
      definitionJson: instancedDefinitionJson(),
      inputsJson: "{}",
    });
    const id = created.automation!.id;
    await automations.runNow({ automationId: id, instanceKey: "project-A" });
    await automations.runNow({ automationId: id, instanceKey: "project-B" });
    const [a, b] = [...inst.rows.values()];
    await inst.store.recordInstanceHandle({
      automationId: id,
      handle: "slack:C1:1724.1",
      instanceId: a!.id,
      writtenBy: "run:post",
    });
    inst.drops.push({
      automationId: id,
      entrypointId: "main",
      eventKey: "message",
      reason: "no_handle_match",
      detail: "slack:C1:9",
    });

    const listed = await runsApi.listInstances({ automationId: id, includeClosed: false, limit: 0 });
    expect(listed.instances.map((i) => i.key).sort()).toEqual(["project-A", "project-B"]);

    const got = await runsApi.getInstance({ id: a!.id });
    expect(got.instance).toMatchObject({ key: "project-A", status: "open" });
    expect(got.handles).toMatchObject([{ handle: "slack:C1:1724.1", writtenBy: "run:post" }]);

    const filtered = await runsApi.listRuns({
      automationId: id,
      limit: 0,
      includeFiltered: true,
      instanceId: a!.id,
    });
    expect(filtered.runs.map((r) => r.instanceId)).toEqual([a!.id]);

    const closed = await runsApi.closeInstance({ id: a!.id, reason: "done" });
    expect(closed.closed).toBe(true);
    expect((await runsApi.closeInstance({ id: a!.id })).closed).toBe(false);
    const after = await runsApi.listInstances({ automationId: id, includeClosed: true, limit: 0 });
    expect(after.instances.find((i) => i.id === a!.id)).toMatchObject({
      status: "closed",
      closeReason: "done",
    });

    const dropList = await runsApi.listRecentDrops({ automationId: id, limit: 0 });
    expect(dropList.drops).toMatchObject([{ reason: "no_handle_match", detail: "slack:C1:9" }]);

    await expect(runsApi.getInstance({ id: "ai_ghost" })).rejects.toMatchObject({
      code: Code.NotFound,
    });
  });
});
