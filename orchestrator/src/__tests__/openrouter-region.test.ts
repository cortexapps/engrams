import { policyFor } from "./projections.ts";
import { afterEach, expect, spyOn, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { getOpenRouterClient, getOpenRouterDecisions } from "../integrations/openrouter.ts";
import { DecisionsApiError } from "../integrations/openrouter-decisions.ts";
import { getIntegrationClient, invalidateIntegrationClient } from "../integrations/clients.ts";
import { runIntegrationOp, type RunOpDeps } from "../integrations/run-op.ts";
import { connectorRegistry } from "../connectors/registry.ts";
import {
  ResolveIntegrationCredentialResponseSchema,
  RunIntegrationOpResponseSchema,
} from "../gen/engram/app/v1/integration_op_pb.ts";

afterEach(() => invalidateIntegrationClient("openrouter"));

test("the default and regional settings control connector injection and catalog requests", async () => {
  for (const configured of [undefined, "us.openrouter.ai", "eu.openrouter.ai"]) {
    const host = configured ?? "openrouter.ai";
    const settings: Record<string, string> = configured ? { api_host: configured } : {};
    const policy = policyFor(
      [{ connectionId: "default-openrouter", provider: "openrouter", operation: "chat:write", resourceConstraints: [], settings }],
      connectorRegistry(),
    );
    expect(policy.network.allow_hosts).toEqual([host]);
    expect(policy).toMatchObject({ injects: [{ hosts: [host] }] });

    await runIntegrationOp("openrouter", { method: "GET", path: "/api/v1/models/user" }, {
      connectors: { list: async () => [] },
      settingsFor: async () => settings,
      integrationOp: {
        runIntegrationOp: async (req) => {
          expect(req.host).toBe(host);
          expect(req.path).toBe("/api/v1/models/user");
          return create(RunIntegrationOpResponseSchema);
        },
        resolveIntegrationCredential: async () => { throw new Error("unused"); },
      },
    });
  }
});

test("a pinned request cannot change the configured host", async () => {
  const settings: Record<string, string> = {};
  const hosts: (string | undefined)[] = [];
  const deps: RunOpDeps = {
    connectors: { list: async () => [] },
    settingsFor: async () => settings,
    integrationOp: {
      runIntegrationOp: async (req) => {
        hosts.push(req.host);
        expect(req).not.toHaveProperty("expectedHost");
        return create(RunIntegrationOpResponseSchema);
      },
      resolveIntegrationCredential: async () => { throw new Error("unused"); },
    },
  };
  const request = { method: "GET", path: "/api/v1/models/user" };
  for (const host of ["openrouter.ai", "us.openrouter.ai", "eu.openrouter.ai"]) {
    if (host !== "openrouter.ai") settings.api_host = host;
    await runIntegrationOp("openrouter", { ...request, expectedHost: host }, deps);
    expect(hosts.splice(0)).toEqual([host]);
  }
  const staleRequest = { ...request, expectedHost: "us.openrouter.ai" };
  await expect(runIntegrationOp("openrouter", staleRequest, deps)).rejects.toThrow("host changed");
  expect(hosts).toHaveLength(0);
  await runIntegrationOp("openrouter", request, deps);
  expect(hosts).toEqual(["eu.openrouter.ai"]);
});

function connection() {
  const key: { name: string; createdAt?: string; updatedAt?: string } = {
    name: "openrouter.api_key",
    createdAt: "1",
    updatedAt: "1",
  };
  const settings: Record<string, string> = {};
  const state = {
    keys: [key],
    token: "first",
    resolutions: 0,
    onRead: () => {},
    onResolve: () => {},
  };
  const deps = {
    connectors: { list: async () => [] },
    settingsFor: async () => settings,
    secrets: {
      listSecrets: async () => {
        state.onRead();
        return { secrets: state.keys };
      },
    },
    integrationOp: {
      runIntegrationOp: async () => {
        throw new Error("unused");
      },
      resolveIntegrationCredential: async () => {
        state.resolutions++;
        state.onResolve();
        return create(ResolveIntegrationCredentialResponseSchema, {
          credential: { cred: { case: "bearer", value: { token: state.token } } },
        });
      },
    },
  };
  return { deps, settings, key, state };
}

test("chat and Decisions use the current region and key on each acquisition", async () => {
  const { deps, settings, key, state } = connection();
  const requests: [string, string | null][] = [];
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: URL | RequestInfo, init?: RequestInit) => {
        const request = new Request(input, init);
        if (request.url.endsWith("/chat/completions")) expect(request.redirect).toBe("error");
        requests.push([request.url, request.headers.get("Authorization")]);
        return Response.json({
          id: "reply",
          created: 1,
          model: "test-model",
          choices: [
            { index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" },
          ],
          answers: {},
          usage: {
            total_tokens: 2,
            prompt_tokens: 1,
            completion_tokens: 1,
            input_tokens: 1,
            output_tokens: 1,
          },
        });
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );

  async function pair(host: string, token: string, revision?: string) {
    const sdk = await getOpenRouterClient(revision, deps);
    await sdk.chat("test-model").doGenerate({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
    });
    const decisions = await getOpenRouterDecisions(revision, deps);
    await decisions.decide({ model: "test-model", state: "hello", questions: {} });
    expect(requests.splice(0)).toEqual([
      [`https://${host}/api/v1/chat/completions`, `Bearer ${token}`],
      [`https://${host}/api/alpha/decisions`, `Bearer ${token}`],
    ]);
  }

  try {
    await pair("openrouter.ai", "first");
    expect(state.resolutions).toBe(1);
    key.updatedAt = "2";
    state.token = "second";
    await pair("openrouter.ai", "second", "openrouter:v1:openrouter.ai");
    expect(state.resolutions).toBe(2);

    state.keys = [];
    await expect(getOpenRouterClient(undefined, deps)).rejects.toThrow();
    await expect(getOpenRouterDecisions(undefined, deps)).rejects.toThrow();
    expect(state.resolutions).toBe(2);

    key.createdAt = "3";
    state.keys = [key];
    state.token = "third";
    await pair("openrouter.ai", "third");
    expect(state.resolutions).toBe(3);

    state.onRead = () => {
      throw new Error("sensitive");
    };
    const failure = /^Could not get the OpenRouter client\.$/;
    await expect(getOpenRouterClient(undefined, deps)).rejects.toThrow(failure);
    await expect(getOpenRouterDecisions(undefined, deps)).rejects.toThrow(failure);
    expect(state.resolutions).toBe(3);
    expect(requests).toHaveLength(0);

    state.onRead = () => {};
    settings.api_host = "us.openrouter.ai";
    const us = "openrouter:v1:us.openrouter.ai";
    await pair("us.openrouter.ai", "third", us);
    settings.api_host = "eu.openrouter.ai";
    await pair("eu.openrouter.ai", "third");
    await expect(getOpenRouterClient(us, deps)).rejects.toThrow();
    await expect(getOpenRouterDecisions(us, deps)).rejects.toThrow();
    expect(state.resolutions).toBe(5);
    expect(requests).toHaveLength(0);
  } finally {
    fetchSpy.mockRestore();
  }
});

test("a saved revision must match before a credential lookup", async () => {
  const { deps, state } = connection();
  for (const revision of ["", "openrouter:v1:us.openrouter.ai"]) {
    await expect(getOpenRouterClient(revision, deps)).rejects.toThrow();
    await expect(getOpenRouterDecisions(revision, deps)).rejects.toThrow();
  }
  expect(state.resolutions).toBe(0);
});

test("a warm client cannot bypass another metadata source", async () => {
  const { deps, state } = connection();
  await getOpenRouterClient(undefined, deps);
  const other = connection();
  other.state.keys = [];
  await expect(
    getOpenRouterDecisions(undefined, { ...deps, secrets: other.deps.secrets }),
  ).rejects.toThrow();
  expect(state.resolutions).toBe(1);
});

test("a warm client cannot bypass another credential source", async () => {
  const { deps } = connection();
  await getOpenRouterClient(undefined, deps);
  const other = connection();
  await getOpenRouterClient(undefined, { ...deps, integrationOp: other.deps.integrationOp });
  expect(other.state.resolutions).toBe(1);
});

test("a host change during a cache check stops acquisition", async () => {
  const { deps, state, settings } = connection();
  await getOpenRouterClient(undefined, deps);
  state.onRead = () => {
    settings.api_host = "eu.openrouter.ai";
  };
  await expect(getOpenRouterDecisions(undefined, deps)).rejects.toThrow();
  expect(state.resolutions).toBe(1);
});

test("a host or key change during credential resolution stops acquisition", async () => {
  const { deps, state, settings, key } = connection();
  state.onResolve = () => {
    settings.api_host = "eu.openrouter.ai";
  };
  await expect(getOpenRouterClient(undefined, deps)).rejects.toThrow();
  state.onResolve = () => {
    key.updatedAt = "2";
  };
  await expect(getOpenRouterDecisions("openrouter:v1:eu.openrouter.ai", deps)).rejects.toThrow();
  state.onResolve = () => {};
  await getOpenRouterClient(undefined, deps);
  expect(state.resolutions).toBe(3);
});

test("a missing key, incomplete snapshot or blank bearer cannot produce a client", async () => {
  const { deps, state, key } = connection();
  state.keys = [];
  await expect(getOpenRouterClient(undefined, deps)).rejects.toThrow();
  expect(state.resolutions).toBe(0);
  state.keys = [{ ...key, updatedAt: " " }];
  await expect(getOpenRouterDecisions(undefined, deps)).rejects.toThrow();
  state.keys = [{ name: key.name, updatedAt: "1" }];
  await expect(getOpenRouterClient(undefined, deps)).rejects.toThrow();
  state.keys = [key];
  state.token = " ";
  await expect(getOpenRouterDecisions(undefined, deps)).rejects.toThrow();
  state.token = "valid";
  await getOpenRouterClient(undefined, deps);
});

test("unguarded and guarded calls cannot reuse each other's entry", async () => {
  const { deps, state } = connection();
  await getIntegrationClient("openrouter", deps);
  await getOpenRouterClient(undefined, deps);
  expect(state.resolutions).toBe(2);
  await getIntegrationClient("openrouter", deps);
  expect(state.resolutions).toBe(3);
  await getOpenRouterDecisions(undefined, deps);
  state.onRead = () => {
    invalidateIntegrationClient("openrouter");
    state.onRead = () => {};
  };
  await getOpenRouterClient(undefined, deps);
  expect(state.resolutions).toBe(5);
  invalidateIntegrationClient("openrouter");
  await getOpenRouterDecisions(undefined, deps);
  expect(state.resolutions).toBe(6);
});

test("a failed metadata check after lookup prevents use and caching", async () => {
  const { deps, state } = connection();
  state.onResolve = () => {
    state.onRead = () => {
      throw new ConnectError("sensitive", Code.Unavailable);
    };
  };
  const result = await getOpenRouterDecisions(undefined, deps).catch((error: unknown) => error);
  expect(result).toBeInstanceOf(DecisionsApiError);
  expect(result).toMatchObject({ retryable: true });
  expect(String(result)).not.toContain("sensitive");

  state.onRead = () => {};
  state.onResolve = () => {};
  await getOpenRouterClient(undefined, deps);
  expect(state.resolutions).toBe(2);
});

test("failed rotation hides lookup details and only transient errors allow a Decisions retry", async () => {
  const { deps, state, key } = connection();
  await getOpenRouterClient(undefined, deps);
  key.updatedAt = "2";
  for (const code of [Code.Unavailable, Code.PermissionDenied]) {
    state.onResolve = () => {
      throw new ConnectError("sensitive", code);
    };
    const chat = await getOpenRouterClient(undefined, deps).catch((error: unknown) => error);
    expect(chat).toBeInstanceOf(Error);
    expect(String(chat)).not.toContain("sensitive");
    const decisions = await getOpenRouterDecisions(undefined, deps).catch(
      (error: unknown) => error,
    );
    expect(decisions).toBeInstanceOf(Error);
    expect(String(decisions)).not.toContain("sensitive");
    expect(decisions instanceof DecisionsApiError && decisions.retryable).toBe(
      code === Code.Unavailable,
    );
  }
  expect(state.resolutions).toBe(5);
});
