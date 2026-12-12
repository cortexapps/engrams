import { describe, expect, test } from "vitest";

import { operationsForEndpoints } from "./useConnectorViews";

describe("operationsForEndpoints", () => {
  const capabilities = [
    { action: "logs.read", access: "read" as const, host: "logging.googleapis.com" },
    { action: "api.call", access: "write" as const, endpointRule: "google-api" as const },
    { action: "gke.call", access: "write" as const, endpointRule: "non-google-api" as const },
    { action: "db.connect", access: "write" as const },
  ];
  const actions = (endpoints: string[], settings?: Record<string, string>) =>
    operationsForEndpoints(capabilities, endpoints, settings).map(
      (capability) => capability.action,
    );

  test("an operation with a host needs that exact host", () => {
    expect(actions(["logging.googleapis.com"])).toEqual(["logs.read", "api.call", "db.connect"]);
    expect(actions(["monitoring.googleapis.com"])).toEqual(["api.call", "db.connect"]);
  });

  test("an endpoint rule needs a host of its kind", () => {
    expect(actions(["gke.example.com"])).toEqual(["gke.call", "db.connect"]);
  });

  test("an operation with no host and no rule does not depend on the hosts", () => {
    expect(actions([])).toEqual(["db.connect"]);
  });

  test("an operation that requires a setting needs a value for it", () => {
    const sql = [{ action: "sql.connect", access: "write" as const, requiresSetting: "instance" }];
    expect(operationsForEndpoints(sql, [])).toEqual([]);
    expect(operationsForEndpoints(sql, [], { instance: "" })).toEqual([]);
    expect(operationsForEndpoints(sql, [], { instance: "p:r:i" })).toEqual(sql);
  });
});
