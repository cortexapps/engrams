import { create, fromBinary, toBinary, type MessageInitShape } from "@bufbuild/protobuf";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { TaskComposerProps, TaskComposerState } from "@/components/composer/TaskComposer";

import {
  DraftAutomationRequestSchema,
  type DraftAutomationResponseSchema,
} from "@/gen/engram/app/v1/automation_pb";

let harnessOverride: TaskComposerState["harnessOverride"];

const navigate = vi.hoisted(() => vi.fn());
const mutateAsync = vi.hoisted(() =>
  vi.fn<
    (
      request: MessageInitShape<typeof DraftAutomationRequestSchema>,
    ) => Promise<MessageInitShape<typeof DraftAutomationResponseSchema>>
  >(),
);
const duplicate = vi.hoisted(() => vi.fn());
const editorState = vi.hoisted(() => ({ automation: undefined as unknown }));
const builtinState = vi.hoisted(() => ({ automation: undefined as unknown }));

vi.mock("@tanstack/react-router", async (orig) => ({
  ...(await orig()),
  useNavigate: () => navigate,
  Link: ({
    children,
    to,
    params: _params,
    search: _search,
    ...rest
  }: {
    children: React.ReactNode;
    to: string;
    params?: unknown;
    search?: unknown;
  }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock("@connectrpc/connect-query", () => ({
  useMutation: () => ({ mutateAsync, isPending: false }),
}));
vi.mock("@/hooks/useAutomationEditor", () => ({
  useEditorAutomation: () =>
    editorState.automation ? { data: { automation: editorState.automation } } : { data: undefined },
}));
vi.mock("@/hooks/useAutomations", () => ({
  useBuiltinAutomation: () =>
    builtinState.automation
      ? { data: { automation: builtinState.automation } }
      : { data: undefined },
  useDuplicateAutomation: () => ({ mutateAsync: duplicate, isPending: false }),
}));
// The real composer loads profiles, images, and harness catalogs. This stub
// keeps the page test on request mapping and draft lifecycle behavior.
vi.mock("@/components/composer/TaskComposer", () => ({
  TaskComposer: ({
    onSubmit,
    initialPrompt,
    disabled,
    pending,
    submitLabel,
  }: TaskComposerProps) => (
    <button
      type="button"
      data-testid="composer-stub"
      data-initial={initialPrompt ?? ""}
      data-disabled={String(Boolean(disabled))}
      data-pending={String(pending)}
      disabled={disabled}
      onClick={() =>
        onSubmit({
          prompt: initialPrompt ?? "When a PR opens, run the tests",
          profileId: "prof-1",
          harnessOverride,
          valid: true,
        })
      }
    >
      {submitLabel}
    </button>
  ),
}));

import { ComposePage } from "./ComposePage";

describe("ComposePage", () => {
  beforeEach(() => {
    harnessOverride = { harness: null, model: null, effort: null, mode: "plan" };
    navigate.mockReset();
    mutateAsync.mockReset();
    duplicate.mockReset();
    editorState.automation = undefined;
    builtinState.automation = undefined;
    mutateAsync.mockResolvedValue({ automationId: "auto-9", sessionId: "sess-9", created: true });
    duplicate.mockResolvedValue({ automation: { id: "copy-1" } });
  });

  it.each([
    { choice: "missing route", route: undefined, model: null },
    { choice: "Profile", route: null, model: null },
    { choice: "Direct", route: "", model: null },
    { choice: "Direct with a model", route: "", model: "opus" },
    { choice: "a routed model", route: "openrouter", model: "a/Mixed:2" },
  ])("preserves $choice in the draft request", async ({ route, model }) => {
    if (route !== undefined) harnessOverride.modelRouter = route;
    harnessOverride.model = model;
    render(<ComposePage />);
    await act(async () => {
      fireEvent.click(screen.getByTestId("composer-stub"));
    });

    expect(mutateAsync).toHaveBeenCalledTimes(1);
    const [[request]] = mutateAsync.mock.calls;
    expect(Object.hasOwn(request, "modelRouter")).toBe(route != null);
    expect(request).toStrictEqual({
      prompt: "When a PR opens, run the tests",
      profileId: "prof-1",
      harnessMode: "plan",
      idempotencyKey: expect.stringMatching(/.+/),
      ...(route != null ? { modelRouter: route } : {}),
      ...(model != null ? { model } : {}),
    });
    const schema = DraftAutomationRequestSchema;
    const decoded = fromBinary(schema, toBinary(schema, create(schema, request)));
    expect(decoded.modelRouter).toBe(route ?? undefined);
    expect(decoded.model).toBe(model ?? undefined);
  });

  it("locks the composer while the draft starts and opens the Builder once the row exists", async () => {
    const view = render(<ComposePage />);
    expect(screen.getByTestId("composer-stub").textContent).toBe("Draft it");
    fireEvent.click(screen.getByTestId("composer-stub"));

    await vi.waitFor(() => expect(mutateAsync).toHaveBeenCalled());
    expect(mutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: "When a PR opens, run the tests",
        profileId: "prof-1",
        harnessMode: "plan",
        idempotencyKey: expect.any(String),
      }),
    );
    expect(navigate).not.toHaveBeenCalled();

    await vi.waitFor(() =>
      expect(screen.getByTestId("composer-stub").getAttribute("data-disabled")).toBe("true"),
    );

    // The seed row (version 1, nothing drafted yet) is enough to hand over.
    editorState.automation = { draftSessionId: "s1", currentVersion: 1 };
    view.rerender(<ComposePage />);
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledTimes(1));
    expect(navigate.mock.calls[0]![0]).toMatchObject({
      to: "/automations/$id",
      params: { id: "auto-9" },
      search: { tab: "build" },
    });
  });

  it("a starting point seeds the composer prompt", () => {
    render(<ComposePage />);
    fireEvent.click(screen.getByText(/Slack digest of merged PRs/));
    expect(screen.getByTestId("composer-stub").getAttribute("data-initial")).toContain(
      "Slack digest",
    );
  });

  it("offers the build-by-hand peer action", () => {
    render(<ComposePage />);
    expect(screen.getByTestId("build-by-hand").textContent).toBe("Build by hand");
  });

  it("duplicates the built-in from its conditional starting point", async () => {
    const view = render(<ComposePage />);
    expect(screen.queryByText(/Duplicate the built-in PR review/)).toBeNull();

    builtinState.automation = { id: "builtin-pr" };
    view.rerender(<ComposePage />);
    fireEvent.click(screen.getByText("Duplicate the built-in PR review and change the repos"));

    await vi.waitFor(() => expect(duplicate).toHaveBeenCalledWith({ automationId: "builtin-pr" }));
    await vi.waitFor(() =>
      expect(navigate).toHaveBeenCalledWith({
        to: "/automations/$id",
        params: { id: "copy-1" },
        search: { tab: "build" },
      }),
    );
  });
});
