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
  expect(accountWarnings([{ ...account, legacy: true }], []).required?.id).toBe("primary");
});
test("each named account has its own readiness and owner", () => {
  const secondary = { ...account, id: "secondary", personal: false, connected: false };
  expect(accountWarnings([account, secondary], ["docs"]).required).toEqual(secondary);
});
test("missing personal API credentials remain optional for legacy grants", () => {
  const api = { ...account, native: false, legacy: true };
  const warnings = accountWarnings([api], []);
  expect(warnings.required).toBeUndefined();
  expect(warnings.connectorsMissing).toEqual([api]);
});
