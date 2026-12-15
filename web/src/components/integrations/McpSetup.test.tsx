import { afterEach, expect, test, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { RemoteSetup, parseEndpoint } from "./RemoteSetup";
import { DraftAccess, useDraftAccess } from "../composer/AccessSummary";
import { variableIssue } from "./StdioFields";
import { ToolReview, compareTools } from "./ToolReview";
import { McpAccount, McpReadiness, accountReadiness } from "./McpAccount";
import { editableConnector } from "./editableConnector";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const endpoint = "https://mcp.example.test/mcp";
const account = {
  canApprove: false,
  approved: false,
  connected: false,
  revoking: false,
  hasBinding: false,
  issuer: "https://issuer.example.test",
  scopes: ["read"],
};
function renderPanel(ui: React.ReactNode) {
  render(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>);
  return userEvent.setup();
}
function Setup() {
  const [issuer, setIssuer] = useState("");
  const [scopes, setScopes] = useState<string[]>([]);
  return (
    <RemoteSetup
      endpoint={endpoint}
      issuer={issuer}
      setIssuer={setIssuer}
      scopes={scopes}
      setScopes={setScopes}
    />
  );
}

test.each([
  "http://example.test",
  "https://user:secret@example.test",
  "https://example.test:3000",
  "https://example.test/#a",
  "https://example.test/*",
])("reject invalid MCP URLs %s", (url) => expect(parseEndpoint(url)).toBeUndefined());

test("metadata suggests scopes without selecting them or registering a client", async () => {
  const api = vi.fn().mockResolvedValueOnce(
    Response.json({
      issuer: account.issuer,
      scopes: ["read", "write"],
      grants: ["client_credentials"],
    }),
  );
  vi.stubGlobal("fetch", api);
  const user = renderPanel(<Setup />);
  await user.click(screen.getByText("Look up OAuth settings"));
  await screen.findByText(/Issuer verified/);
  expect(api).toHaveBeenCalledTimes(1);
  expect(api.mock.calls[0]?.[0]).toEqual("/api/v1/mcp/metadata");
  expect(screen.queryByLabelText(/Remove scope/)).toBeNull();
  const input = screen.getByLabelText("Requested scopes");
  await user.type(input, "read read custom:read{Enter}");
  expect(screen.getAllByLabelText(/Remove scope/)).toHaveLength(2);
  await user.click(screen.getByLabelText("Remove scope read"));
  expect(screen.getByLabelText("Remove scope custom:read")).toBeTruthy();
});

test("rediscovery compares classifications and preserves all existing assignments", () => {
  const ops = [
    { grants: ["issues"], match: { mcpTool: "list", access: "read" } },
    { grants: ["old"], match: { mcpTool: "old", access: "write" } },
  ];
  const result = compareTools(
    ["list", "create"].map((name) => ({ name, readOnlyHint: false, description: "" })),
    ops,
  );
  expect(result.missing).toEqual(["old"]);
  expect(result.rows[0]).toMatchObject({ changed: true, existing: ["issues"], selected: false });
  expect(result.rows[1]).toMatchObject({
    changed: false,
    existing: [],
    selected: false,
    read: false,
  });
  expect(ops[0]?.match.access).toBe("read");
});

test("advanced operation fields require the lossless JSON editor", () => {
  const definition = {
    provider: "example",
    protocol: "http",
    hosts: ["example.test"],
    credential: { source: "none" },
    mcp: { transport: "http", endpoint: "/mcp" },
    operations: [{ grants: ["read"], match: { mcpTool: "list", access: "read" } }],
  };
  expect(editableConnector(JSON.stringify(definition))).toEqual(definition);
  expect(
    editableConnector(
      JSON.stringify({ ...definition, operations: [{ ...definition.operations[0], asset: {} }] }),
    ),
  ).toBeUndefined();
});

test("personal setup lets administrators review and approve without an organization login", async () => {
  const api = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ ...account, canApprove: true }))
    .mockResolvedValueOnce(
      Response.json({
        hash: "new",
        previous: "",
        methods: [],
        destination: { issuer: account.issuer },
      }),
    )
    .mockResolvedValueOnce(Response.json({ ok: true }))
    .mockResolvedValueOnce(Response.json({ ...account, approved: true }));
  vi.stubGlobal("fetch", api);
  const user = renderPanel(<McpAccount personal id="test" name="Example" />);
  await user.click(await screen.findByText("Review OAuth destinations"));
  await user.click(await screen.findByText(/Approve for personal/));
  await waitFor(() =>
    expect(screen.getByText("Connect Example MCP")).toHaveProperty("disabled", false),
  );
  expect(api.mock.calls.map((c) => c[0])).toEqual([
    "/api/v1/mcp/accounts/test/user",
    "/api/v1/mcp/accounts/test/org/methods",
    "/api/v1/mcp/accounts/test/org/approve",
    "/api/v1/mcp/accounts/test/user",
  ]);
});

test("non-admin users cannot approve destinations", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json(account)));
  renderPanel(<McpAccount personal id="test" name="Example" />);
  expect(await screen.findByText("Connect Example MCP")).toHaveProperty("disabled", true);
  expect(screen.queryByText("Review OAuth destinations")).toBeNull();
});

test("a stored grant alone does not imply readiness", () => {
  const machine = { ...account, hasBinding: true, method: "client_credentials", connected: true };
  expect(accountReadiness(machine).status).toBe("Approval required");
  expect(accountReadiness({ ...machine, approved: true }).status).toBe("Connected as a machine");
  expect(accountReadiness({ ...machine, approved: true, revoking: true }).status).toBe(
    "Disconnect in progress",
  );
});

test.each([
  [false, undefined, "#account-test"],
  [false, "docs", "/settings/integrations/docs#account-test"],
  [true, "docs", "/settings/credentials#account-test"],
] as const)(
  "setup for personal=%s from %s targets the selected account",
  async (personal, provider, href) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json(account)));
    renderPanel(<McpReadiness personal={personal} id="test" provider={provider} />);
    expect((await screen.findByText("Set up account")).getAttribute("href")).toBe(href);
  },
);

test("bulk review skips configured tools and only grants the selected names", async () => {
  const add = vi.fn();
  const user = renderPanel(
    <ToolReview
      saved
      busy={false}
      tools={["one", "two", "three", "four"].map((name, i) => ({
        name,
        description: "",
        readOnlyHint: i < 3,
        inputSchemaJson: JSON.stringify({ properties: { query: {} }, required: ["query"] }),
      }))}
      operations={[{ grants: ["docs:read"], match: { mcpTool: "one", access: "read" } }]}
      onAdd={add}
    />,
  );
  await user.click(screen.getByText("Inspect two"));
  expect((await screen.findAllByText("query")).length).toBeGreaterThan(0);
  await user.selectOptions(screen.getByLabelText("Filter by server access hint"), "read");
  await user.click(screen.getByText("Select visible (2)"));
  const input = screen.getByLabelText("Power for selected tools");
  await user.type(input, "docs:read");
  await user.click(screen.getByText("Assign to all 2 selected"));
  expect(screen.getByText("Add reviewed tools (2)")).toHaveProperty("disabled", true);
  await user.clear(input);
  await user.type(input, "more:read");
  await user.click(screen.getByText("Assign to all 2 selected"));
  await user.click(screen.getByText("Add reviewed tools (2)"));
  expect(add).toHaveBeenCalledWith(
    ["two", "three"].map((mcpTool) => ({
      grants: ["more:read"],
      match: { mcpTool, access: "read" },
    })),
  );
});
test("draft access follows unsaved selections and clears on change", async () => {
  const api = vi.fn().mockResolvedValueOnce(
    Response.json([
      {
        id: "a",
        name: "Docs",
        provider: "docs",
        tools: ["find"],
        powers: ["docs:read"],
        surface: "mcp",
      },
    ]),
  );
  vi.stubGlobal("fetch", api);
  function Picker() {
    const [power, update] = useState("docs:read");
    const preview = useDraftAccess([
      { connectionId: "a", operation: power, resourceConstraints: [] },
    ]);
    return (
      <>
        <DraftAccess preview={preview} />
        <button onClick={() => update("docs:write")}>Change power</button>
      </>
    );
  }
  const user = renderPanel(<Picker />);
  expect(await screen.findByText(/MCP tools · find/)).toBeTruthy();
  expect(JSON.parse(api.mock.calls[0]?.[1].body)[0].operation).toBe("docs:read");
  await user.click(screen.getByText("Change power"));
  expect(screen.queryByText(/MCP tools · find/)).toBeNull();
  expect(JSON.parse(api.mock.calls[1]?.[1].body)[0].operation).toBe("docs:write");
});
test("local settings and placeholders cannot overwrite one another", () => {
  expect(
    variableIssue([
      ["MODE", "quiet"],
      ["MODE", "dummy"],
    ]),
  ).toMatch(/only once/);
  expect(
    variableIssue([
      ["LOG_LEVEL", "info"],
      ["TOKEN", "dummy"],
    ]),
  ).toBeUndefined();
});
