import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { create, fromBinary } from "@bufbuild/protobuf";
import {
  ModelRouterCapabilitiesSchema,
  ModelRouterSchema,
  RouterModelSchema,
} from "@/gen/engram/app/v1/model_router_pb";

import { ModelRoutersPanel } from "./ModelRoutersPanel";

const updatePolicy = vi.hoisted(() => vi.fn());
const refresh = vi.hoisted(() => vi.fn());
const putSecret = vi.hoisted(() => vi.fn());
const invalidate = vi.hoisted(() => vi.fn());

let router = create(ModelRouterSchema);
let model = create(RouterModelSchema);

beforeEach(() => {
  router = create(ModelRouterSchema, {
    id: "openrouter",
    label: "OpenRouter",
    description: "Shared routed models.",
    protocols: ["anthropic_messages", "openai_responses"],
    credentialSecret: "openrouter.api_key",
    credentialConfigured: true,
    egressHosts: ["us.openrouter.ai"],
    availableModelCount: 270,
    enabledModelCount: 3,
    modelCount: 270,
  });
  model = create(RouterModelSchema, {
    id: "deepseek/deepseek-v4-pro-0813",
    name: "DeepSeek V4 Pro 0813",
    author: "deepseek",
    available: true,
    enabled: true,
    userEnabled: true,
    supportsReasoning: true,
    supportedParameters: ["tools"],
    inputModalities: ["text"],
    contextLength: 163_840n,
    promptPrice: "0.0000002",
    completionPrice: "0.0000008",
    upstreamUrl: "https://openrouter.ai/deepseek/deepseek-v4-pro-0813",
  });
});

vi.mock("@/hooks/useModelRouters", () => ({
  useModelRouters: () => ({ data: { routers: [router] } }),
  useRouterModels: () => ({ data: { models: [model] } }),
  useRefreshRouterModels: () => ({ mutate: refresh, isPending: false, error: null }),
  useUpdateRouterModelPolicy: () => ({ mutate: updatePolicy, isPending: false }),
  useInvalidateRouter: () => invalidate,
}));

vi.mock("@/hooks/useOrgSecrets", () => ({
  usePutOrgSecret: () => ({ mutateAsync: putSecret, isPending: false, error: null }),
}));

afterEach(() => {
  cleanup();
  updatePolicy.mockClear();
  refresh.mockClear();
  putSecret.mockClear();
  invalidate.mockClear();
});

describe("ModelRoutersPanel", () => {
  test("shows catalog metadata and enforces the two policy switches", async () => {
    render(<ModelRoutersPanel />);

    expect(screen.getByText("us.openrouter.ai")).toBeTruthy();
    expect(screen.getByText("270 available")).toBeTruthy();
    expect(screen.getByText("DeepSeek V4 Pro 0813")).toBeTruthy();
    expect(screen.getByText("deepseek")).toBeTruthy();
    expect(screen.getByText("reasoning")).toBeTruthy();

    expect(screen.getByText("tools")).toBeTruthy();
    expect(
      screen
        .getByRole("link", { name: "Open DeepSeek V4 Pro 0813 on OpenRouter" })
        .getAttribute("href"),
    ).toBe("https://openrouter.ai/deepseek/deepseek-v4-pro-0813");

    await userEvent.click(screen.getByLabelText("Enable DeepSeek V4 Pro 0813"));
    expect(updatePolicy).toHaveBeenCalledWith({
      routerId: "openrouter",
      modelId: "deepseek/deepseek-v4-pro-0813",
      enabled: false,
      userEnabled: false,
    });

    await userEvent.click(screen.getByRole("button", { name: "Refresh catalog" }));
    expect(refresh).toHaveBeenCalledWith({ routerId: "openrouter" });
  });

  test("an old response can save a key and refresh the cache", async () => {
    router.credentialConfigured = false;
    render(<ModelRoutersPanel />);
    expect(screen.getByText("key required")).toBeTruthy();
    await userEvent.type(screen.getByLabelText("OpenRouter key"), "fixture-one");
    await userEvent.click(screen.getByRole("button", { name: "Save key" }));
    expect(putSecret).toHaveBeenCalledWith({ name: "openrouter.api_key", value: "fixture-one" });
    expect(invalidate).toHaveBeenCalledTimes(1);
  });

  test("new setup uses the advertised key and router label", async () => {
    router.label = "Example";
    router.capabilities = create(ModelRouterCapabilitiesSchema, {
      setup: { case: "apiKeySecret", value: "example.key" },
      operations: ["session", "decide"],
    });
    render(<ModelRoutersPanel />);
    expect(screen.getByText("Sessions")).toBeTruthy();
    expect(screen.getByText("Decisions")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open DeepSeek V4 Pro 0813 on Example" })).toBeTruthy();
    await userEvent.type(screen.getByLabelText("Replacement Example key"), " fixture-two ");
    await userEvent.click(screen.getByRole("button", { name: "Replace key" }));
    expect(putSecret).toHaveBeenCalledWith({ name: "example.key", value: " fixture-two " });
  });

  test("explicit empty setup ignores a stale legacy key", () => {
    router.credentialConfigured = false;
    router.capabilities = create(ModelRouterCapabilitiesSchema, {
      operations: ["generate_text", "future"],
    });
    router.protocols = [];
    render(<ModelRoutersPanel />);
    expect(screen.queryByLabelText(/key/i)).toBeNull();
    expect(screen.queryByText("key required")).toBeNull();
    expect(screen.getByText("not configured")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Refresh catalog" }).hasAttribute("disabled")).toBe(
      true,
    );
    expect(screen.getByText("Text generation")).toBeTruthy();
    expect(screen.queryByText("future")).toBeNull();
    expect(screen.queryByText("Decisions")).toBeNull();
    expect(screen.queryByText("→")).toBeNull();
  });

  test("link setup, one protocol and no model link or tools", () => {
    router.label = "Example";
    router.protocols = ["anthropic_messages"];
    router.capabilities = create(ModelRouterCapabilitiesSchema, {
      setup: { case: "setupUrl", value: "https://example.org/setup" },
    });
    model.upstreamUrl = "";
    model.supportedParameters = [];
    render(<ModelRoutersPanel />);
    expect(screen.getByRole("link", { name: "Set up Example" }).getAttribute("href")).toBe(
      "https://example.org/setup",
    );
    expect(screen.getByText("anthropic_messages")).toBeTruthy();
    expect(screen.queryByText("openai_responses")).toBeNull();
    expect(screen.queryByRole("link", { name: /Open .* on Example/ })).toBeNull();
    expect(screen.queryByText("tools")).toBeNull();
  });

  test.each([
    "http://example.org",
    "javascript:alert(1)",
    "https://user:pass@example.org",
    "/relative",
    "https://",
  ])("rejects unsafe setup and model URL %s", (url) => {
    router.capabilities = create(ModelRouterCapabilitiesSchema, {
      setup: { case: "setupUrl", value: url },
    });
    model.upstreamUrl = url;
    render(<ModelRoutersPanel />);
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.queryByRole("button", { name: /key/i })).toBeNull();
  });

  describe.each(["legacy", "declared"])("%s key setup", (kind) => {
    test.each(["", "  ", " example.key", "example.key "])(
      "hides key controls for a blank or padded name (%#)",
      (value) => {
        if (kind === "legacy") router.credentialSecret = value;
        else
          router.capabilities = create(ModelRouterCapabilitiesSchema, {
            setup: { case: "apiKeySecret", value },
          });
        render(<ModelRoutersPanel />);
        expect(screen.queryByLabelText(/key/i)).toBeNull();
        expect(screen.queryByRole("button", { name: /key/i })).toBeNull();
      },
    );
  });

  test("an unknown setup hides key controls and links", () => {
    // Field 4 is unknown to this version of the panel.
    router.capabilities = fromBinary(ModelRouterCapabilitiesSchema, new Uint8Array([0x22, 1, 65]));
    model.upstreamUrl = "";
    render(<ModelRoutersPanel />);
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.queryByRole("button", { name: /key/i })).toBeNull();
  });

  test.each(["router", "key"])("clears unsaved input when the %s changes", async (change) => {
    const { rerender } = render(<ModelRoutersPanel />);
    await userEvent.type(screen.getByLabelText("Replacement OpenRouter key"), "unsaved");
    if (change === "router") router.id = "example";
    else router.credentialSecret = "example.key";
    rerender(<ModelRoutersPanel />);
    expect(screen.getByRole("button", { name: "Replace key" }).hasAttribute("disabled")).toBe(true);
  });

  test("shows a rejected save and keeps the cache intact", async () => {
    putSecret.mockRejectedValueOnce(new Error("Save failed"));
    render(<ModelRoutersPanel />);
    await userEvent.type(screen.getByLabelText("Replacement OpenRouter key"), "unsaved");
    await userEvent.click(screen.getByRole("button", { name: "Replace key" }));
    expect(await screen.findByText(/Save failed/)).toBeTruthy();
    expect(invalidate).not.toHaveBeenCalled();
  });
});
