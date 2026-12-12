import { expect, test, describe, beforeAll, beforeEach, afterAll } from "bun:test";
import { ConnectError, Code, createClient, createRouterTransport } from "@connectrpc/connect";
import { create } from "@bufbuild/protobuf";

import { registerProfiles } from "../rpc/profiles.ts";
import type { ProfileDeps, ImagesClient, GetSession, HarnessCatalogClient } from "../rpc/profiles.ts";
import type { ProfileRow, ProfileStore, ProfileInput } from "../db/profiles.ts";
import { ProfileIntegrationGrantSchema, ProfileService } from "../gen/engram/app/v1/profile_pb.ts";
import type { MountCatalogClient } from "../skills/catalog.ts";
import { PR_REVIEW_CAPABILITY } from "../tools/review.ts";
import { capabilityGrant } from "../integrations/grants.ts";
import type { IntegrationConnectionStore } from "../db/integration-connections.ts";
import { invalidateRegistry } from "../connectors/registry.ts";
import { MCP_LIMITS } from "../mcp/limits.ts";
import { googleCloudExtension } from "../connectors/gcp-extension.ts";

const protoGrant = (capability: string) =>
  create(ProfileIntegrationGrantSchema, capabilityGrant(
    capability,
    `default-${capability.slice(0, capability.indexOf(":"))}`,
  ));

/** Fake catalog whose live uploaded skills are `uploadedNames` (builtins are implicit). */
const fakeCatalog = (uploadedNames: string[] = []): MountCatalogClient => ({
  async listSkills() {
    return {
      skills: uploadedNames.map((name, i) => ({
        id: `s${i}`,
        owner: "x",
        name,
        description: "",
        sha256: "h",
        sizeBytes: 0n,
        createdAt: "",
      })),
    };
  },
  async getSkill() {
    return {};
  },
  async registerSkill() {
    throw new Error("unused");
  },
  async deleteSkill() {
    return { deleted: false };
  },
});

function makeGetSession(userId: string | null, role: "user" | "admin" = "user"): GetSession {
  return async () => (userId ? { user: { id: userId, role, email: `${userId}@t.invalid` } } : null);
}

const fakeImages = (ids: string[]): ImagesClient => ({
  async listEnabledImages() {
    return { images: ids.map((id) => ({ id, imageUri: `registry/${id}:latest` })) };
  },
});

/** Minimal catalog so `assertHarnessValid` can resolve the required harness +
 *  validate model/effort ids (ADR 0063 — a profile always names a harness). */
const fakeHarnessCatalog = (): HarnessCatalogClient => ({
  async listHarnesses() {
    return {
      harnesses: [
        {
          name: "claude",
          descriptor: {
            models: [{ id: "opus", default: true }, { id: "sonnet", default: false }],
            effort: [{ id: "high", default: true }],
          },
        },
      ],
    };
  },
});

/** In-memory ProfileStore for the authz/field-filter matrix (no DB). */
function makeFakeStore(seed: ProfileRow[] = []): ProfileStore {
  const rows = new Map<string, ProfileRow>(seed.map((r) => [r.id, r]));
  let n = 0;
  const mk = (id: string, input: ProfileInput): ProfileRow => ({
    id, programmaticOnly: false, ...input, createdAt: new Date(0), updatedAt: new Date(0), deletedAt: null,
  });
  return {
    async list({ includeArchived }) {
      return [...rows.values()]
        .filter((r) => includeArchived || r.deletedAt == null)
        .sort((a, b) => a.name.localeCompare(b.name));
    },
    async get(id) { return rows.get(id) ?? null; },
    async getActive(id) { const r = rows.get(id); return r && r.deletedAt == null ? r : null; },
    async getByIds(ids) { return ids.map((i) => rows.get(i)).filter(Boolean) as ProfileRow[]; },
    async create(input) { const id = `p${n++}`; const r = mk(id, input); rows.set(id, r); return r; },
    async update(id, input) {
      const ex = rows.get(id); if (!ex || ex.deletedAt != null) return null;
      const r = { ...ex, ...input, programmaticOnly: input.programmaticOnly ?? ex.programmaticOnly, updatedAt: new Date(0) }; rows.set(id, r); return r;
    },
    async softDelete(id) { const r = rows.get(id); if (r) rows.set(id, { ...r, deletedAt: new Date(0) }); },
  };
}

async function spawn(deps: ProfileDeps) {
  // ADR 0063: a profile always validates its harness against the catalog —
  // default to the fake so tests don't reach the live (coord) client. Specific
  // tests can still override.
  const connections: IntegrationConnectionStore = {
    list: async () => [],
    get: async (id) => id.startsWith("default-") ? {
      id,
      alias: id,
      provider: id.slice(8),
      displayName: id,
      isDefault: true,
      genericOidcIssuer: true,
      config: {},
      enabled: true,
      testedAt: new Date(0),
      createdAt: new Date(0),
      updatedAt: new Date(0),
    } : null,
    getMany: async (ids) => {
      const rows = await Promise.all(ids.map((id) => connections.get(id)));
      return rows.filter((row) => row != null);
    },
    getDefault: async (provider) => connections.get(`default-${provider}`),
    create: async () => { throw new Error("unused"); },
    update: async () => { throw new Error("unused"); },
    delete: async () => { throw new Error("unused"); },
    markTested: async () => { throw new Error("unused"); },
    setEnabled: async () => { throw new Error("unused"); },
    setConfig: async () => { throw new Error("unused"); },
    ensureDefault: async (provider) => (await connections.get(`default-${provider}`))!,
  };
  const withCatalog: ProfileDeps = {
    harnessCatalog: fakeHarnessCatalog(),
    connections,
    ...deps,
  };
  const transport = createRouterTransport((router) => registerProfiles(router, withCatalog));
  return {
    client: createClient(ProfileService, transport),
    close: async () => {},
  };
}

async function expectErr(p: Promise<unknown>, code: Code) {
  try { await p; throw new Error(`expected ${Code[code]}`); }
  catch (e) { if (!(e instanceof ConnectError)) throw e; expect(e.code).toBe(code); }
}

const archived: ProfileRow = {
  id: "arch", name: "Archived", description: "", icon: "Bot", imageId: "img-1",
  harness: "claude", model: null, effort: null,
  programmaticOnly: false,
  includeUserTokens: false, envVars: { K: "V" }, skills: [], integrationGrants: [], createdAt: new Date(0), updatedAt: new Date(0),
  network: { default: "deny", allowHosts: [], allowHostPatterns: [] }, secrets: [],
  repos: [],
  apps: [],
  deletedAt: new Date(0),
};
const active: ProfileRow = { ...archived, id: "act", name: "Active", deletedAt: null };

describe("ProfileService — auth + field filtering", () => {
  for (const principal of ["member", "admin", "api-key"] as const) {
    test(`${principal}: session picker filters by the authenticated role`, async () => {
      const restricted = { ...active, id: "restricted", programmaticOnly: true };
      const s = await spawn({
        getSession: principal === "api-key"
          ? async () => ({ user: { id: "service", email: "apikey+worker@service.local", role: "user" } })
          : makeGetSession("caller", principal === "admin" ? "admin" : "user"),
        store: makeFakeStore([active, restricted]), images: fakeImages(["img-1"]),
      });
      try {
        expect((await s.client.listProfiles({})).profiles).toHaveLength(2);
        const picker = await s.client.listProfiles({ forSessionPicker: true });
        expect(picker.profiles.map((p) => p.id)).toEqual(principal === "member" ? ["act"] : ["act", "restricted"]);
      } finally { await s.close(); }
    });
  }

  test("programmatic-only profiles round-trip and remain in the management catalog", async () => {
    const store = makeFakeStore();
    const s = await spawn({ getSession: makeGetSession("admin", "admin"), store, images: fakeImages(["img-1"]) });
    try {
      const input = { name: "Automation worker", imageId: "img-1", harness: "claude" };
      const ordinary = await s.client.createProfile(input);
      expect(ordinary.profile?.programmaticOnly).toBe(false);
      const created = await s.client.createProfile({ ...input, programmaticOnly: true });
      const id = created.profile!.id;
      expect(created.profile?.programmaticOnly).toBe(true);
      expect((await s.client.getProfile({ id })).profile?.programmaticOnly).toBe(true);
      expect((await s.client.listProfiles({})).profiles.find((p) => p.id === id)?.programmaticOnly).toBe(true);
      // An update that omits the optional field must preserve its stored value.
      expect((await s.client.updateProfile({ ...input, id })).profile?.programmaticOnly).toBe(true);
      expect((await s.client.updateProfile({ ...input, id, programmaticOnly: false })).profile?.programmaticOnly).toBe(false);
    } finally { await s.close(); }
  });

  test("anon ListProfiles → Unauthenticated", async () => {
    const s = await spawn({ getSession: makeGetSession(null), store: makeFakeStore(), images: fakeImages([]) });
    try { await expectErr(s.client.listProfiles({}), Code.Unauthenticated); } finally { await s.close(); }
  });

  test("member: active only, env_vars stripped, include_archived ignored", async () => {
    const s = await spawn({
      getSession: makeGetSession("m"), store: makeFakeStore([active, archived]), images: fakeImages(["img-1"]),
    });
    try {
      const r = await s.client.listProfiles({ includeArchived: true });
      expect(r.profiles.map((p) => p.id)).toEqual(["act"]); // archived hidden, include ignored
      expect(r.profiles[0]!.envVars).toEqual({}); // stripped
      expect(r.profiles[0]!.includeUserTokens).toBe(false); // still visible
    } finally { await s.close(); }
  });

  test("admin: include_archived shows archived + env_vars present", async () => {
    const s = await spawn({
      getSession: makeGetSession("a", "admin"), store: makeFakeStore([active, archived]), images: fakeImages(["img-1"]),
    });
    try {
      const r = await s.client.listProfiles({ includeArchived: true });
      expect(r.profiles.map((p) => p.id).sort()).toEqual(["act", "arch"]);
      expect(r.profiles.find((p) => p.id === "act")!.envVars).toEqual({ K: "V" });
    } finally { await s.close(); }
  });

  test("member CreateProfile → PermissionDenied", async () => {
    const s = await spawn({ getSession: makeGetSession("m"), store: makeFakeStore(), images: fakeImages(["img-1"]) });
    try {
      await expectErr(
        s.client.createProfile({ name: "x", description: "", icon: "Bot", imageId: "img-1", includeUserTokens: false, envVars: {} }),
        Code.PermissionDenied,
      );
    } finally { await s.close(); }
  });

  test("admin CreateProfile with unknown image_id → InvalidArgument", async () => {
    const s = await spawn({ getSession: makeGetSession("a", "admin"), store: makeFakeStore(), images: fakeImages(["img-1"]) });
    try {
      await expectErr(
        s.client.createProfile({ name: "x", description: "", icon: "Bot", imageId: "nope", includeUserTokens: false, envVars: {} }),
        Code.InvalidArgument,
      );
    } finally { await s.close(); }
  });

  test("admin CreateProfile stores repos with a server-side remote parse", async () => {
    const s = await spawn({ getSession: makeGetSession("a", "admin"), store: makeFakeStore(), images: fakeImages(["img-1"]) });
    try {
      const r = await s.client.createProfile({
        name: "Repo", description: "", icon: "Bot", imageId: "img-1", harness: "claude",
        includeUserTokens: false, envVars: {},
        repos: [{ path: "/workspace/engrams", remoteUrl: "git@github.com:cortexapps/engrams.git" }],
      });
      expect(r.profile!.repos).toEqual([
        {
          $typeName: "engram.app.v1.ProfileRepo",
          path: "/workspace/engrams",
          remoteUrl: "git@github.com:cortexapps/engrams.git",
          remote: {
            $typeName: "engram.app.v1.ProfileRepoRemote",
            host: "github.com", owner: "cortexapps", name: "engrams",
          },
        },
      ]);
    } finally { await s.close(); }
  });

  test("member DiscoverProfileRepos → PermissionDenied; admin gets mapped candidates", async () => {
    const store = makeFakeStore([active]);
    const discovered = [
      {
        path: "/workspace/engrams",
        remotes: [
          {
            name: "origin",
            url: "https://github.com/cortexapps/engrams.git",
            parsed: { host: "github.com", owner: "cortexapps", name: "engrams" },
          },
        ],
      },
    ];
    const member = await spawn({
      getSession: makeGetSession("m"), store, images: fakeImages(["img-1"]),
      discoverRepos: async () => discovered,
    });
    try {
      await expectErr(member.client.discoverProfileRepos({ profileId: active.id }), Code.PermissionDenied);
    } finally { await member.close(); }

    const admin = await spawn({
      getSession: makeGetSession("a", "admin"), store, images: fakeImages(["img-1"]),
      discoverRepos: async () => discovered,
    });
    try {
      await expectErr(admin.client.discoverProfileRepos({ profileId: "ghost" }), Code.NotFound);
      const r = await admin.client.discoverProfileRepos({ profileId: active.id });
      expect(r.repos).toHaveLength(1);
      expect(r.repos[0].path).toBe("/workspace/engrams");
      expect(r.repos[0].remotes[0].parsed?.owner).toBe("cortexapps");
    } finally { await admin.close(); }
  });

  test("admin CreateProfile happy path returns archived=false + env_vars", async () => {
    const s = await spawn({ getSession: makeGetSession("a", "admin"), store: makeFakeStore(), images: fakeImages(["img-1"]) });
    try {
      const r = await s.client.createProfile({
        name: "New", description: "d", icon: "Rocket", imageId: "img-1", harness: "claude", includeUserTokens: true, envVars: { ANTHROPIC_MODEL: "claude-opus-4-8" },
      });
      expect(r.profile!.archived).toBe(false);
      expect(r.profile!.envVars).toEqual({ ANTHROPIC_MODEL: "claude-opus-4-8" });
      expect(r.profile!.includeUserTokens).toBe(true);
    } finally { await s.close(); }
  });

  test("admin CreateProfile with an unknown skill → InvalidArgument", async () => {
    const s = await spawn({
      getSession: makeGetSession("a", "admin"), store: makeFakeStore(),
      images: fakeImages(["img-1"]), mountCatalog: fakeCatalog(["my-linter"]),
    });
    try {
      await expectErr(
        s.client.createProfile({ name: "x", description: "", icon: "Bot", imageId: "img-1", harness: "claude", includeUserTokens: false, envVars: {}, skills: ["nope"] }),
        Code.InvalidArgument,
      );
    } finally { await s.close(); }
  });

  test("admin CreateProfile accepts a builtin + an uploaded skill", async () => {
    const s = await spawn({
      getSession: makeGetSession("a", "admin"), store: makeFakeStore(),
      images: fakeImages(["img-1"]), mountCatalog: fakeCatalog(["my-linter"]),
    });
    try {
      const r = await s.client.createProfile({
        name: "Skilled", description: "", icon: "Bot", imageId: "img-1", harness: "claude", includeUserTokens: false, envVars: {}, skills: ["skills", "my-linter"],
      });
      expect(r.profile!.skills).toEqual(["skills", "my-linter"]);
    } finally { await s.close(); }
  });

  // ADR 0065: "browser" is a builtin skill (the opt-in in-guest browser). It
  // must validate like any other builtin so a profile can actually select it —
  // the gap that left browserEnabled stuck false even after "adding" it.
  test("admin CreateProfile accepts the builtin browser skill (ADR 0065)", async () => {
    const s = await spawn({
      getSession: makeGetSession("a", "admin"), store: makeFakeStore(),
      images: fakeImages(["img-1"]), mountCatalog: fakeCatalog([]),
    });
    try {
      const r = await s.client.createProfile({
        name: "Browsable", description: "", icon: "Bot", imageId: "img-1", harness: "claude", includeUserTokens: false, envVars: {}, skills: ["browser"],
      });
      expect(r.profile!.skills).toEqual(["browser"]);
    } finally { await s.close(); }
  });

  test("admin CreateProfile with a malformed capability → InvalidArgument (ADR 0056)", async () => {
    const s = await spawn({
      getSession: makeGetSession("a", "admin"), store: makeFakeStore(),
      images: fakeImages(["img-1"]), mountCatalog: fakeCatalog([]),
    });
    try {
      await expectErr(
        s.client.createProfile({
          name: "x", description: "", icon: "Bot", imageId: "img-1", harness: "claude",
          includeUserTokens: false, envVars: {},
          integrationGrants: [{ connectionId: "default-github", operation: "", resourceConstraints: [] }],
        }),
        Code.InvalidArgument,
      );
    } finally { await s.close(); }
  });

  test("admin CreateProfile accepts + returns well-formed capabilities (ADR 0056)", async () => {
    const s = await spawn({
      getSession: makeGetSession("a", "admin"), store: makeFakeStore(),
      images: fakeImages(["img-1"]), mountCatalog: fakeCatalog([]),
    });
    try {
      const r = await s.client.createProfile({
        name: "Capable", description: "", icon: "Bot", imageId: "img-1", harness: "claude", includeUserTokens: false, envVars: {},
        integrationGrants: [
          protoGrant("github:issues:write"),
          protoGrant("datadog:metrics:read@idx-1"),
        ],
      });
      expect(r.profile!.integrationGrants).toEqual([
        protoGrant("github:issues:write"),
        protoGrant("datadog:metrics:read@idx-1"),
      ]);
    } finally { await s.close(); }
  });

  test("admin CreateProfile and UpdateProfile accept a registered tool capability", async () => {
    const s = await spawn({
      getSession: makeGetSession("a", "admin"), store: makeFakeStore(),
      images: fakeImages(["img-1"]), mountCatalog: fakeCatalog([]),
      connectors: { list: async () => [] },
      toolCapabilities: new Set([PR_REVIEW_CAPABILITY]),
    });
    try {
      const created = await s.client.createProfile({
        name: "Reviewer", description: "", icon: "ScanSearch", imageId: "img-1",
        harness: "claude", includeUserTokens: false, envVars: {},
        integrationGrants: [protoGrant(PR_REVIEW_CAPABILITY)],
      });
      expect(created.profile!.integrationGrants).toEqual([protoGrant(PR_REVIEW_CAPABILITY)]);

      const updated = await s.client.updateProfile({
        id: created.profile!.id, name: "Reviewer Updated", description: "", icon: "ScanSearch",
        imageId: "img-1", harness: "claude", includeUserTokens: false, envVars: {},
        integrationGrants: [protoGrant(PR_REVIEW_CAPABILITY)],
      });
      expect(updated.profile!.integrationGrants).toEqual([protoGrant(PR_REVIEW_CAPABILITY)]);
    } finally { await s.close(); }
  });

  test("admin CreateProfile still rejects an unregistered non-connector capability", async () => {
    const s = await spawn({
      getSession: makeGetSession("a", "admin"), store: makeFakeStore(),
      images: fakeImages(["img-1"]), mountCatalog: fakeCatalog([]),
      connectors: { list: async () => [] },
      toolCapabilities: new Set([PR_REVIEW_CAPABILITY]),
    });
    try {
      await expectErr(s.client.createProfile({
        name: "Bogus", description: "", icon: "Bot", imageId: "img-1",
        harness: "claude", includeUserTokens: false, envVars: {},
        integrationGrants: [protoGrant("bogus:thing")],
      }), Code.InvalidArgument);
    } finally { await s.close(); }
  });

  test("Google Cloud grants require a known endpoint-backed operation", async () => {
    const googleConnections: IntegrationConnectionStore = {
      list: async () => [],
      get: async (id) => id === "gcp-1" ? {
        id,
        alias: "prod-readonly",
        provider: "gcp",
        displayName: "Production read only",
        isDefault: false,
        genericOidcIssuer: true,
        config: {
          workloadIdentityProvider:
            "//iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/engrams/providers/prod",
          serviceAccountEmail: "reader@example-project.iam.gserviceaccount.com",
          endpoints: ["compute.googleapis.com"],
        },
        enabled: true,
        testedAt: new Date(0),
        createdAt: new Date(0),
        updatedAt: new Date(0),
      } : null,
      getMany: async (ids) => {
        const rows = await Promise.all(ids.map((id) => googleConnections.get(id)));
        return rows.filter((row) => row != null);
      },
      getDefault: async () => null,
      create: async () => { throw new Error("unused"); },
      update: async () => { throw new Error("unused"); },
      delete: async () => { throw new Error("unused"); },
      markTested: async () => { throw new Error("unused"); },
      setEnabled: async () => { throw new Error("unused"); },
      setConfig: async () => { throw new Error("unused"); },
      ensureDefault: async () => { throw new Error("unused"); },
    };
    const s = await spawn({
      getSession: makeGetSession("a", "admin"),
      store: makeFakeStore(),
      images: fakeImages(["img-1"]),
      mountCatalog: fakeCatalog([]),
      connections: googleConnections,
    });
    const request = {
      name: "GCP",
      description: "",
      icon: "Bot",
      imageId: "img-1",
      harness: "claude",
      includeUserTokens: false,
      envVars: {},
      integrationGrants: [{
        connectionId: "gcp-1",
        operation: "compute.instances.get",
        resourceConstraints: [],
      }],
    };
    try {
      await expectErr(s.client.createProfile({
        ...request,
        integrationGrants: [{
          connectionId: "gcp-1",
          operation: "unknown.operation",
          resourceConstraints: [],
        }],
      }), Code.InvalidArgument);
      const created = await s.client.createProfile(request);
      expect(created.profile?.integrationGrants[0]?.operation).toBe("compute.instances.get");

      // Every operation the Google Cloud extension offers can be granted.
      const all = await s.client.createProfile({
        ...request,
        name: "GCP all",
        integrationGrants: googleCloudExtension.operations.map((operation) => ({
          connectionId: "gcp-1",
          operation: operation.action,
          resourceConstraints: [],
        })),
      });
      expect(all.profile?.integrationGrants.map((grant) => grant.operation))
        .toEqual(googleCloudExtension.operations.map((operation) => operation.action));
      const constrained = await s.client.createProfile({
        ...request,
        name: "GCP constrained",
        integrationGrants: [
          {
            connectionId: "gcp-1",
            operation: "monitoring.timeseries.list",
            resourceConstraints: ["/v3/projects/prod/timeSeries"],
          },
          { connectionId: "gcp-1", operation: "api.call", resourceConstraints: ["/v1/projects/prod/*"] },
        ],
      });
      expect(constrained.profile?.integrationGrants[1]?.resourceConstraints).toEqual(["/v1/projects/prod/*"]);

      // A constraint the proxy cannot enforce, and an operation that can
      // produce a credential, are refused.
      for (const grant of [
        { connectionId: "gcp-1", operation: "logging.entries.list", resourceConstraints: ["/projects/prod"] },
        { connectionId: "gcp-1", operation: "iam.signjwt", resourceConstraints: [] },
        { connectionId: "gcp-1", operation: "iam.serviceaccountkeys.create", resourceConstraints: [] },
      ]) {
        await expectErr(s.client.createProfile({ ...request, integrationGrants: [grant] }), Code.InvalidArgument);
      }
    } finally {
      await s.close();
    }
  });

  // O9: profile save validates grant SHAPE only. Editing a connection
  // auto-disables it, so a disabled connection must not block saves of the
  // profiles that grant it. Session-create still rejects it (fail closed).
  test("a disabled Google connection does not brick profile saves", async () => {
    const disabledConnections: IntegrationConnectionStore = {
      list: async () => [],
      get: async (id) => id === "gcp-1" ? {
        id,
        alias: "prod-readonly",
        provider: "gcp",
        displayName: "Production read only",
        isDefault: false,
        genericOidcIssuer: true,
        config: {
          workloadIdentityProvider:
            "//iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/engrams/providers/prod",
          serviceAccountEmail: "reader@example-project.iam.gserviceaccount.com",
          endpoints: ["compute.googleapis.com"],
        },
        enabled: false,
        testedAt: null,
        createdAt: new Date(0),
        updatedAt: new Date(0),
      } : null,
      getMany: async (ids) => {
        const rows = await Promise.all(ids.map((id) => disabledConnections.get(id)));
        return rows.filter((row) => row != null);
      },
      getDefault: async () => null,
      create: async () => { throw new Error("unused"); },
      update: async () => { throw new Error("unused"); },
      delete: async () => { throw new Error("unused"); },
      markTested: async () => { throw new Error("unused"); },
      setEnabled: async () => { throw new Error("unused"); },
      setConfig: async () => { throw new Error("unused"); },
      ensureDefault: async () => { throw new Error("unused"); },
    };
    const s = await spawn({
      getSession: makeGetSession("a", "admin"),
      store: makeFakeStore(),
      images: fakeImages(["img-1"]),
      mountCatalog: fakeCatalog([]),
      connections: disabledConnections,
    });
    try {
      const created = await s.client.createProfile({
        name: "GCP disabled",
        description: "",
        icon: "Bot",
        imageId: "img-1",
        harness: "claude",
        includeUserTokens: false,
        envVars: {},
        integrationGrants: [{
          connectionId: "gcp-1",
          operation: "compute.instances.get",
          resourceConstraints: [],
        }],
      });
      expect(created.profile?.integrationGrants[0]?.connectionId).toBe("gcp-1");
    } finally {
      await s.close();
    }
  });

  // ADR 0064: declarative port exposures round-trip through create/update and
  // default to [] when the field is omitted.
  test("admin CreateProfile round-trips apps, defaults to [], and rejects a bad one (ADR 0118)", async () => {
    const s = await spawn({
      getSession: makeGetSession("a", "admin"), store: makeFakeStore(),
      images: fakeImages(["img-1"]), mountCatalog: fakeCatalog([]),
    });
    try {
      const withApps = await s.client.createProfile({
        name: "Apped", description: "", icon: "Bot", imageId: "img-1", harness: "claude", includeUserTokens: false, envVars: {},
        apps: [{ name: "web", port: 3000 }, { name: "api", port: 8080 }],
      });
      // Map off the proto wrapper ($typeName) before comparing.
      const plain = (as: Array<{ name: string; port: number }>) =>
        as.map((a) => ({ name: a.name, port: a.port }));
      expect(plain(withApps.profile!.apps)).toEqual([
        { name: "web", port: 3000 },
        { name: "api", port: 8080 },
      ]);

      const bare = await s.client.createProfile({
        name: "Bare", description: "", icon: "Bot", imageId: "img-1", harness: "claude", includeUserTokens: false, envVars: {},
      });
      expect(bare.profile!.apps).toEqual([]);

      const updated = await s.client.updateProfile({
        id: withApps.profile!.id, name: "Apped", description: "", icon: "Bot", imageId: "img-1",
        harness: "claude", includeUserTokens: false, envVars: {},
        apps: [{ name: "vite", port: 5173 }],
      });
      expect(plain(updated.profile!.apps)).toEqual([{ name: "vite", port: 5173 }]);

      // Save-time validation REJECTS rather than drops — this is where a user
      // finds out. (The create path drops, so one bad app can't stop a boot.)
      await expect(
        s.client.createProfile({
          name: "Bad", description: "", icon: "Bot", imageId: "img-1", harness: "claude", includeUserTokens: false, envVars: {},
          apps: [{ name: "bad name", port: 3000 }],
        }),
      ).rejects.toThrow(/invalid_argument/i);
      await expect(
        s.client.createProfile({
          name: "Dup", description: "", icon: "Bot", imageId: "img-1", harness: "claude", includeUserTokens: false, envVars: {},
          apps: [{ name: "web", port: 3000 }, { name: "web", port: 4000 }],
        }),
      ).rejects.toThrow(/duplicate app name/i);
    } finally { await s.close(); }
  });

  test("admin UpdateProfile treats blank optional model and effort as unset", async () => {
    const s = await spawn({
      getSession: makeGetSession("a", "admin"), store: makeFakeStore([active]),
      images: fakeImages(["img-1"]), mountCatalog: fakeCatalog([]),
    });
    try {
      const updated = await s.client.updateProfile({
        id: active.id, name: active.name, description: "", icon: "Bot", imageId: "img-1",
        harness: "claude", model: "", effort: "", includeUserTokens: false, envVars: {},
      });
      expect(updated.profile!.harness).toBe("claude");
      expect(updated.profile!.model).toBeUndefined();
      expect(updated.profile!.effort).toBeUndefined();
    } finally { await s.close(); }
  });
});

describe("user-scoped grants (ADR 0115)", () => {
  beforeEach(() => invalidateRegistry());
  afterAll(() => invalidateRegistry());

  const acmeConnector = {
    provider: "acme",
    protocol: "http",
    credential: {
      source: "inject",
      injects: [{ header: "Authorization", secretRef: "acme.token", template: "Bearer {}" }],
    },
    hosts: ["api.acme.test"],
    operations: [{ grants: ["issues:write"], match: { method: "POST", path: "/issues*" } }],
    userCredential: { token: { hint: "Create a PAT." } },
  };
  const acmeDeps = (): ProfileDeps => ({
    getSession: makeGetSession("a", "admin"),
    store: makeFakeStore(),
    images: fakeImages(["img-1"]),
    mountCatalog: fakeCatalog([]),
    connectors: { list: async () => [{ provider: "acme", config: acmeConnector }] },
  });
  const base = {
    name: "x", description: "", icon: "Bot", imageId: "img-1", harness: "claude",
    includeUserTokens: false, envVars: {},
  };
  const grant = (connectionId: string, scope: string, operation = "issues:write") =>
    create(ProfileIntegrationGrantSchema, {
      connectionId,
      operation,
      resourceConstraints: [],
      credentialScope: scope,
    });

  test("a user-scoped grant on a supporting connector round-trips", async () => {
    const s = await spawn(acmeDeps());
    try {
      const r = await s.client.createProfile({
        ...base,
        integrationGrants: [grant("default-acme", "user")],
      });
      expect(r.profile!.integrationGrants[0]?.credentialScope).toBe("user");
    } finally { await s.close(); }
  });

  test("rejects user scope on a connector without userCredential", async () => {
    const s = await spawn(acmeDeps());
    try {
      // datadog is a shipped multi-header connector — permanently org-only.
      await expectErr(
        s.client.createProfile({
          ...base,
          integrationGrants: [
            create(ProfileIntegrationGrantSchema, {
              connectionId: "default-datadog",
              operation: "logs:read",
              resourceConstraints: [],
              credentialScope: "user",
            }),
          ],
        }),
        Code.InvalidArgument,
      );
    } finally { await s.close(); }
  });

  test("rejects an invalid scope value", async () => {
    const s = await spawn(acmeDeps());
    try {
      await expectErr(
        s.client.createProfile({
          ...base,
          integrationGrants: [grant("default-acme", "personal")],
        }),
        Code.InvalidArgument,
      );
    } finally { await s.close(); }
  });

  test("rejects mixed scopes on one connection", async () => {
    const s = await spawn(acmeDeps());
    try {
      await expectErr(
        s.client.createProfile({
          ...base,
          integrationGrants: [
            grant("default-acme", "user"),
            grant("default-acme", "org"),
          ],
        }),
        Code.InvalidArgument,
      );
    } finally { await s.close(); }
  });

  test("rejects user scope across two connections of one provider", async () => {
    // Two connection rows both naming provider "acme": the v1 user credential
    // is keyed per (user, provider), so this must not save.
    const deps = acmeDeps();
    const twoAcme: IntegrationConnectionStore = {
      list: async () => [],
      get: async (id) =>
        id === "default-acme" || id === "alt-acme"
          ? {
              id, alias: id, provider: "acme", displayName: id,
              isDefault: id === "default-acme", genericOidcIssuer: true, config: {}, enabled: true,
              testedAt: new Date(0), createdAt: new Date(0), updatedAt: new Date(0),
            }
          : null,
      getMany: async (ids) => {
        const rows = await Promise.all(ids.map((id) => twoAcme.get(id)));
        return rows.filter((row) => row != null);
      },
      getDefault: async () => twoAcme.get("default-acme"),
      create: async () => { throw new Error("unused"); },
      update: async () => { throw new Error("unused"); },
      delete: async () => { throw new Error("unused"); },
      markTested: async () => { throw new Error("unused"); },
      setEnabled: async () => { throw new Error("unused"); },
      setConfig: async () => { throw new Error("unused"); },
      ensureDefault: async () => (await twoAcme.get("default-acme"))!,
    };
    const s = await spawn({ ...deps, connections: twoAcme });
    try {
      await expectErr(
        s.client.createProfile({
          ...base,
          integrationGrants: [
            grant("default-acme", "user"),
            grant("alt-acme", "user"),
          ],
        }),
        Code.InvalidArgument,
      );
    } finally { await s.close(); }
  });
});

describe("MCP profile grant contract", () => {
  test("numeric MCP constraints preserve decimal and equivalent exponent values", async () => {
    const s = await spawn({
      getSession: makeGetSession("admin", "admin"),
      store: makeFakeStore(),
      images: fakeImages(["img-1"]),
    });
    const schema =
      '{"type":"object","properties":{"count":{"type":"number","minimum":0.1,"maximum":1e3}}}';
    const canonical = schema.replace("1e3", "1000");
    const grant = {
      connectionId: "default-mcp",
      operation: "invoke",
      credentialScope: "org",
      mcp: {
        upstreamName: "Create.Record",
        automationWrite: true,
        argumentConstraintDocumentsJson: [schema],
        unrestricted: false,
      },
    };
    const input = {
      name: "Tools",
      imageId: "img-1",
      harness: "claude",
      integrationGrants: [grant],
    };
    try {
      const created = await s.client.createProfile(input);
      expect(created.profile!.integrationGrants[0]!.mcp!.argumentConstraintDocumentsJson).toEqual([
        canonical,
      ]);
      const updated = await s.client.updateProfile({
        ...input,
        id: created.profile!.id,
        integrationGrants: [
          { ...grant, mcp: { ...grant.mcp, argumentConstraintDocumentsJson: [canonical] } },
        ],
      });
      expect(updated.profile!.integrationGrants[0]!.mcp!.argumentConstraintDocumentsJson).toEqual([
        canonical,
      ]);
    } finally {
      await s.close();
    }
  });

  test.each([
    ["rounded decimal", '{"type":"object","properties":{"count":{"minimum":0.10000000000000001}}}'],
    ["unsafe integer", '{"type":"object","properties":{"count":{"maximum":9007199254740993}}}'],
    ["raw byte limit", '{"type":"object"}'.padStart(MCP_LIMITS.argumentBytes + 1)],
  ])(
    "rejects MCP constraints with %s before create or update persistence",
    async (_name, schema) => {
      const store = makeFakeStore();
      const s = await spawn({
        getSession: makeGetSession("admin", "admin"),
        store,
        images: fakeImages(["img-1"]),
      });
      const input = { name: "Tools", imageId: "img-1", harness: "claude" };
      const grant = {
        connectionId: "default-mcp",
        operation: "invoke",
        credentialScope: "org",
        mcp: {
          upstreamName: "Create.Record",
          automationWrite: true,
          argumentConstraintDocumentsJson: [schema],
          unrestricted: false,
        },
      };
      try {
        const created = await s.client.createProfile(input);
        await expectErr(
          s.client.createProfile({ ...input, integrationGrants: [grant] }),
          Code.InvalidArgument,
        );
        await expectErr(
          s.client.updateProfile({ ...input, id: created.profile!.id, integrationGrants: [grant] }),
          Code.InvalidArgument,
        );
        expect(await store.list({ includeArchived: true })).toHaveLength(1);
        expect((await store.get(created.profile!.id))!.integrationGrants).toEqual([]);
      } finally {
        await s.close();
      }
    },
  );

  test("create, update, and list preserve explicit organization scope and constraints", async () => {
    const s = await spawn({ getSession: makeGetSession("admin", "admin"), store: makeFakeStore(), images: fakeImages(["img-1"]), mountCatalog: fakeCatalog([]) });
    const grant = { connectionId: "default-mcp", operation: "invoke", credentialScope: "org", resourceConstraints: [], mcp: { upstreamName: "Create.Record", automationWrite: true, argumentConstraintDocumentsJson: [
      JSON.stringify({ $schema: "http://json-schema.org/draft-07/schema#", $id: "https://schemas.example.test/constraint", $defs: { item: { const: "allowed" } }, type: "object", properties: { project: { $ref: "#/$defs/item" } }, required: ["project"] }),
      JSON.stringify({ $schema: "https://json-schema.org/draft/2020-12/schema", $id: "https://schemas.example.test/constraint", $defs: { item: { type: "integer", minimum: 1 } }, type: "object", properties: { count: { $ref: "#/$defs/item" } }, required: ["count"] }),
    ], unrestricted: false } };
    const input = { name: "Tools", imageId: "img-1", harness: "claude", integrationGrants: [grant] };
    try {
      const created = await s.client.createProfile(input);
      expect(created.profile!.integrationGrants[0]!.credentialScope).toBe("org");
      expect(created.profile!.integrationGrants[0]!.mcp?.argumentConstraintDocumentsJson).toEqual(grant.mcp.argumentConstraintDocumentsJson);
      const updated = await s.client.updateProfile({ ...input, id: created.profile!.id, name: "Renamed tools" });
      expect(updated.profile!.integrationGrants[0]!.mcp?.automationWrite).toBe(true);
      expect(updated.profile!.integrationGrants[0]!.mcp?.argumentConstraintDocumentsJson).toEqual(grant.mcp.argumentConstraintDocumentsJson);
      const listed = await s.client.listProfiles({});
      expect(listed.profiles[0]!.integrationGrants[0]!.mcp?.upstreamName).toBe("Create.Record");
      expect(listed.profiles[0]!.integrationGrants[0]!.mcp?.argumentConstraintDocumentsJson).toEqual(grant.mcp.argumentConstraintDocumentsJson);
      await expectErr(s.client.updateProfile({ ...input, id: created.profile!.id, integrationGrants: [{ ...grant, credentialScope: "user" }] }), Code.InvalidArgument);
      await expectErr(s.client.updateProfile({ ...input, id: created.profile!.id, integrationGrants: [{ ...grant, mcp: { ...grant.mcp, argumentConstraintDocumentsJson: [] } }] }), Code.InvalidArgument);
      await expectErr(s.client.updateProfile({ ...input, id: created.profile!.id, integrationGrants: [{ ...grant, mcp: { ...grant.mcp, argumentConstraintDocumentsJson: ["[]"] } }] }), Code.InvalidArgument);
      const unrestricted = await s.client.updateProfile({ ...input, id: created.profile!.id, integrationGrants: [{ ...grant, mcp: { ...grant.mcp, argumentConstraintDocumentsJson: [], unrestricted: true } }] });
      expect(unrestricted.profile!.integrationGrants[0]!.mcp?.argumentConstraintDocumentsJson).toEqual([]);
      expect(unrestricted.profile!.integrationGrants[0]!.mcp?.unrestricted).toBe(true);
    } finally { await s.close(); }
  });
});

test("typed profile publication preserves optional revision presence and authenticates the publisher", async () => {
  const store = makeFakeStore();
  const calls: unknown[] = [];
  const originalCreate = store.create.bind(store);
  store.create = async (input, publication) => {
    calls.push(publication);
    return originalCreate(input);
  };
  const s = await spawn({ getSession: makeGetSession("admin-publisher", "admin"), store, images: fakeImages(["img-1"]) });
  const input = { name: "Profile", imageId: "img-1", harness: "claude" };
  try {
    await s.client.createProfile(input);
    await s.client.createProfile({ ...input, expectedMcpGrantRevision: 0n });
    expect(calls).toEqual([undefined, { actorId: "admin-publisher", expectedRevision: 0 }]);
    await expectErr(s.client.createProfile({ ...input, expectedMcpGrantRevision: BigInt(Number.MAX_SAFE_INTEGER) + 1n }), Code.InvalidArgument);
    expect(calls).toHaveLength(2);
  } finally { await s.close(); }
});
