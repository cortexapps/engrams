import { expect, test } from "bun:test";
import {
  buildProviderCatalog,
  compileCliIntegrations,
  compileIntegrationPolicy,
  connectorRegistry,
  INTEGRATIONS_CLI_BUNDLE,
  validateSettingValue,
} from "../connectors/registry.ts";

const routes = {
  "issues:read": ["GET /issues", "GET /issues/*", "GET /issue-statuses", "POST /issues/search"],
  "messages:read": ["GET /issues/*/messages", "GET /issues/*/messages/*"],
  "accounts:read": ["GET /accounts", "GET /accounts/*", "POST /accounts/search"],
  "contacts:read": ["GET /contacts", "GET /contacts/*", "POST /contacts/search"],
  "users:read": ["GET /users", "GET /users/*", "POST /users/search"],
  "issues:create": ["POST /issues"],
  "issues:write": ["PATCH /issues/*"],
  "notes:write": ["POST /issues/*/note"],
  "replies:write": ["POST /issues/*/reply"],
};

test("Pylon exposes only the selected region to the CLI and proxy", () => {
  const registry = connectorRegistry();
  const connector = registry.get("pylon")!;
  expect(connector.test).toEqual({ method: "GET", path: "/me" });
  expect(validateSettingValue(connector.settings![0]!, "other.example.com")).not.toBeNull();
  for (const host of ["api.usepylon.com", "api.eu.usepylon.com"]) {
    const settings: Record<string, string> = host === "api.usepylon.com" ? {} : { api_host: host };
    const cli = compileCliIntegrations(["pylon:issues:read"], registry, { pylon: settings });
    expect(cli.settingsEnv.PYLON_API_HOST).toBe(host);
    expect(cli.dummyEnv.PYLON_API_TOKEN).toBe("x-engrams-managed");
    expect(cli.enabled[0]?.bins).toEqual(["pylon"]);
    expect(cli.bundles).toContain(INTEGRATIONS_CLI_BUNDLE);
    const policy = compileIntegrationPolicy([{
      provider: "pylon", connectionId: "default-pylon", operation: "issues:read",
      resourceConstraints: [], settings,
    }], registry);
    expect(policy.network.allow_hosts).toEqual([host]);
    for (const inject of policy.injects) {
      expect(inject).toMatchObject({
        hosts: [host], header_name: "Authorization", header_template: "Bearer {}",
        secret_ref: "pylon.api_token",
      });
    }
  }
});

test("Pylon keeps searches read-only and separates internal notes from customer replies", () => {
  const registry = connectorRegistry();
  const catalog = buildProviderCatalog(registry).find((entry) => entry.provider === "pylon");
  const grants = Object.entries(routes);
  expect(catalog?.capabilities).toHaveLength(grants.length);
  for (const [action] of grants) {
    const access = action.endsWith(":read") ? "read" : "write";
    expect(catalog?.capabilities).toContainEqual({ action, access });
  }

  // A combined grant must not apply one route's method to another path.
  for (let mask = 0; mask < 2 ** grants.length; mask++) {
    const selected = grants.filter((_, bit) => mask & (1 << bit));
    const policy = compileIntegrationPolicy(selected.map(([operation]) => ({
      provider: "pylon", connectionId: "default-pylon", operation, resourceConstraints: [],
    })), registry);
    const actual = policy.injects.flatMap((inject) =>
      inject.methods.flatMap((method) => inject.path_globs.map((path) => `${method} ${path}`)),
    );
    const expected = selected.flatMap(([, paths]) => paths.map((p) => p.replace(" /", " segment-path:/")));
    expect(actual.sort()).toEqual(expected.sort());
  }
});
