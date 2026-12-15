import { expect, test } from "vitest";
import { accountWarnings } from "./accounts";

const account = {
  id: "primary",
  provider: "docs",
  name: "Docs",
  personal: true,
  native: true,
  legacy: false,
  connected: true,
};

test("native access does not require a provider API credential", () => {
  expect(accountWarnings([account], []).connectorsMissing).toEqual([]);
  expect(accountWarnings([{ ...account, legacy: true }], []).connectorsMissing).toHaveLength(1);
});
test("each named account has its own readiness and owner", () => {
  const secondary = { ...account, id: "secondary", personal: false, connected: false };
  expect(accountWarnings([account, secondary], ["docs"]).missingMcp).toEqual([secondary]);
});
test("missing personal API credentials remain optional for legacy grants", () => {
  const api = { ...account, native: false, legacy: true };
  const warnings = accountWarnings([api], []);
  expect(warnings.missingMcp).toEqual([]);
  expect(warnings.connectorsMissing).toEqual([api]);
});

test("report every missing MCP account separately from CLI credentials", () => {
  const both = { ...account, legacy: true, connected: false };
  const org = { ...account, id: "org", personal: false, connected: false };
  const warnings = accountWarnings([both, org], []);
  expect(warnings.missingMcp).toEqual([both, org]);
  expect(warnings.connectorsMissing).toEqual([both]);
});
