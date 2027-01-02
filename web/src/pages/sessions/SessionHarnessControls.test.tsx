import { afterEach, describe, expect, test, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { create } from "@bufbuild/protobuf";
import { HarnessSummarySchema } from "../../gen/engram/app/v1/harness_pb";
import { ModeChip } from "../../components/ModeChip";
import { EMPTY_OVERRIDE, SessionHarnessControls } from "./SessionHarnessControls";

const routerCatalog = vi.hoisted(() => ({
  routers: [] as Array<{
    id: string;
    label: string;
    protocols: string[];
    defaultModel: string;
  }>,
  models: [] as Array<{
    id: string;
    name: string;
    supportsReasoning: boolean;
  }>,
}));
vi.mock("@/hooks/useModelRouters", () => ({
  useModelRouters: () => ({ data: { routers: routerCatalog.routers } }),
  useRouterModels: () => ({ data: { models: routerCatalog.models } }),
}));

afterEach(() => {
  cleanup();
  routerCatalog.routers = [];
  routerCatalog.models = [];
});

const codex = create(HarnessSummarySchema, {
  name: "codex",
  descriptor: {
    name: "codex",
    label: "Codex",
    models: [
      { id: "gpt-5", label: "GPT-5", default: true },
      { id: "gpt-5-mini", label: "GPT-5 mini" },
    ],
    effort: [
      { id: "medium", label: "Medium", default: true },
      { id: "high", label: "High" },
    ],
    modes: [{ id: "plan", label: "Plan" }],
  },
});

describe("SessionHarnessControls", () => {
  test("shows the descriptor default, not the word Default", () => {
    render(
      <SessionHarnessControls
        harnesses={[codex]}
        profileHarness="codex"
        value={EMPTY_OVERRIDE}
        onChange={() => {}}
      />,
    );
    expect(screen.getByTestId("session-model-select").textContent).toContain("GPT-5");
    expect(screen.getByTestId("session-effort-select").textContent).toContain("Medium");
    // One harness = nothing to choose.
    expect(screen.queryByTestId("session-harness-select")).toBeNull();
  });

  test("shows the profile's pinned model ahead of the descriptor default", () => {
    render(
      <SessionHarnessControls
        harnesses={[codex]}
        profileHarness="codex"
        profileModel="gpt-5-mini"
        value={EMPTY_OVERRIDE}
        onChange={() => {}}
      />,
    );
    expect(screen.getByTestId("session-model-select").textContent).toContain("GPT-5 mini");
  });

  test("an explicit override still outranks the profile's model", () => {
    render(
      <SessionHarnessControls
        harnesses={[codex]}
        profileHarness="codex"
        profileModel="gpt-5-mini"
        value={{ ...EMPTY_OVERRIDE, model: "gpt-5" }}
        onChange={() => {}}
      />,
    );
    expect(screen.getByTestId("session-model-select").textContent).toBe("GPT-5");
  });

  test("Direct uses the harness default even if it offers the routed profile model", async () => {
    render(
      <SessionHarnessControls
        harnesses={[codex]}
        profileModelRouter="router-a"
        profileModel="gpt-5-mini"
        value={{ ...EMPTY_OVERRIDE, modelRouter: "" }}
        onChange={() => {}}
      />,
    );
    const model = screen.getByTestId("session-model-select");
    expect(model.textContent).toBe("GPT-5");
    await userEvent.click(model);
    expect(await screen.findByRole("option", { name: "Harness default" })).toBeTruthy();
  });

  test("a different router requires a choice even if both routes offer the same model", async () => {
    routerCatalog.routers = [
      {
        id: "router-b",
        label: "Router B",
        protocols: ["openai_responses"],
        defaultModel: "shared",
      },
    ];
    routerCatalog.models = [{ id: "shared", name: "Shared", supportsReasoning: false }];
    const props = {
      harnesses: [codex],
      profileModelRouter: "router-a",
      profileModel: "shared",
      onChange: vi.fn(),
    };
    const value = { ...EMPTY_OVERRIDE, modelRouter: "router-b" };
    const { rerender } = render(<SessionHarnessControls {...props} value={value} />);
    const model = screen.getByTestId("session-model-select");
    expect(model.textContent).toBe("Select a model");
    await userEvent.click(model);
    const shared = await screen.findByRole("option", { name: /Shared/ });
    expect(screen.getAllByRole("option")).toHaveLength(1);
    await userEvent.click(shared);
    const selected = { ...value, model: "shared" };
    expect(props.onChange).toHaveBeenCalledWith(selected);
    rerender(<SessionHarnessControls {...props} value={selected} />);
    expect(model.textContent).toBe("Shared");
    expect(screen.queryByTestId("session-effort-select")).toBeNull();
  });

  test("only the profile route inherits its pinned model", () => {
    routerCatalog.routers = [
      { id: "router-a", label: "Router A", protocols: ["openai_responses"], defaultModel: "other" },
    ];
    routerCatalog.models = [
      { id: "pinned", name: "Pinned", supportsReasoning: false },
      { id: "other", name: "Other", supportsReasoning: true },
    ];
    const props = {
      harnesses: [codex],
      profileModelRouter: "router-a",
      profileModel: "pinned",
      onChange: vi.fn(),
    };
    const { rerender } = render(<SessionHarnessControls {...props} value={EMPTY_OVERRIDE} />);
    const model = screen.getByTestId("session-model-select");
    expect(model.textContent).toBe("Pinned");
    const value = { ...EMPTY_OVERRIDE, modelRouter: "router-a" };
    rerender(<SessionHarnessControls {...props} value={value} />);
    expect(model.textContent).toBe("Pinned");
    rerender(
      <SessionHarnessControls harnesses={[codex]} value={value} onChange={props.onChange} />,
    );
    expect(model.textContent).toBe("Other");
  });

  test("picking an option records the override", async () => {
    const onChange = vi.fn();
    render(
      <SessionHarnessControls
        harnesses={[codex]}
        profileHarness="codex"
        value={EMPTY_OVERRIDE}
        onChange={onChange}
      />,
    );
    await userEvent.click(screen.getByTestId("session-effort-select"));
    await userEvent.click(await screen.findByRole("menuitem", { name: "High" }));
    expect(onChange).toHaveBeenCalledWith({ ...EMPTY_OVERRIDE, effort: "high" });
  });

  test("changing the harness clears its stale model/effort but keeps the mode", async () => {
    const claude = create(HarnessSummarySchema, {
      name: "claude",
      descriptor: { name: "claude", label: "Claude Code" },
    });
    const onChange = vi.fn();
    render(
      <SessionHarnessControls
        harnesses={[codex, claude]}
        profileHarness="codex"
        value={{ harness: null, model: "gpt-5-mini", effort: "high", mode: "plan" }}
        onChange={onChange}
      />,
    );
    await userEvent.click(screen.getByTestId("session-harness-select"));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Claude Code" }));
    expect(onChange).toHaveBeenCalledWith({
      harness: "claude",
      modelRouter: null,
      model: null,
      effort: null,
      mode: "plan",
    });
  });

  test("changing to a compatible harness preserves an explicit routed model", async () => {
    routerCatalog.routers = [
      {
        id: "openrouter",
        label: "OpenRouter",
        protocols: ["anthropic_messages", "openai_responses"],
        defaultModel: "deepseek/deepseek-v4-pro-0813",
      },
    ];
    routerCatalog.models = [
      {
        id: "deepseek/deepseek-v4-pro-0813",
        name: "DeepSeek V4 Pro 0813",
        supportsReasoning: true,
      },
    ];
    const claude = create(HarnessSummarySchema, {
      name: "claude",
      descriptor: {
        name: "claude",
        label: "Claude Code",
        routerProtocols: ["anthropic_messages"],
      },
    });
    const routedCodex = create(HarnessSummarySchema, {
      name: "codex",
      descriptor: {
        name: "codex",
        label: "Codex",
        routerProtocols: ["openai_responses"],
        models: [
          { id: "gpt-5", label: "GPT-5", default: true },
          { id: "gpt-5-mini", label: "GPT-5 mini" },
        ],
        effort: [
          { id: "medium", label: "Medium", default: true },
          { id: "high", label: "High" },
        ],
        modes: [{ id: "plan", label: "Plan" }],
      },
    });
    const onChange = vi.fn();
    render(
      <SessionHarnessControls
        harnesses={[routedCodex, claude]}
        profileHarness="codex"
        value={{
          harness: null,
          modelRouter: "openrouter",
          model: "deepseek/deepseek-v4-pro-0813",
          effort: "high",
          mode: "plan",
        }}
        onChange={onChange}
      />,
    );

    expect(screen.getByTestId("session-model-select").textContent).toContain(
      "DeepSeek V4 Pro 0813",
    );
    await userEvent.click(screen.getByTestId("session-harness-select"));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Claude Code" }));
    expect(onChange).toHaveBeenCalledWith({
      harness: "claude",
      modelRouter: "openrouter",
      model: "deepseek/deepseek-v4-pro-0813",
      effort: "high",
      mode: "plan",
    });
  });
});

describe("ModeChip", () => {
  test("a single alternate mode is a toggle, both ways", async () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <ModeChip modes={[{ id: "plan", label: "Plan" }]} value={null} onChange={onChange} />,
    );
    const chip = screen.getByTestId("session-mode-chip");
    expect(chip.getAttribute("aria-pressed")).toBe("false");
    await userEvent.click(chip);
    expect(onChange).toHaveBeenCalledWith("plan");

    rerender(<ModeChip modes={[{ id: "plan", label: "Plan" }]} value="plan" onChange={onChange} />);
    expect(screen.getByTestId("session-mode-chip").getAttribute("aria-pressed")).toBe("true");
    await userEvent.click(screen.getByTestId("session-mode-chip"));
    expect(onChange).toHaveBeenLastCalledWith(null);
  });

  test("several modes become a menu that can return to the default", async () => {
    const onChange = vi.fn();
    render(
      <ModeChip
        modes={[
          { id: "plan", label: "Plan" },
          { id: "review", label: "Review" },
        ]}
        value="plan"
        onChange={onChange}
      />,
    );
    expect(screen.getByTestId("session-mode-chip").textContent).toContain("Plan");
    await userEvent.click(screen.getByTestId("session-mode-chip"));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Build" }));
    expect(onChange).toHaveBeenCalledWith(null);
  });

  test("a harness with no declared modes renders nothing", () => {
    const { container } = render(<ModeChip modes={[]} value={null} onChange={() => {}} />);
    expect(container.innerHTML).toBe("");
  });
});
