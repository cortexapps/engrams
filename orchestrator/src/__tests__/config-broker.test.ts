import { describe, expect, test } from "bun:test";
import { loadConfig } from "../config.ts";

const env = {
  CONTROL_PLANE_BEARER: "control-secret",
  ORCHESTRATOR_DATABASE_URL: "postgres://localhost/test",
  ENGRAM_KEK_MASTER_KEY: Buffer.alloc(32).toString("base64"),
  BETTER_AUTH_SECRET: "test-auth-secret",
};

describe("broker bearer configuration", () => {
  test.each([undefined, ""])("falls back to the control-plane bearer for %p", (bearer) => {
    expect(loadConfig({ ...env, CONNECTION_BROKER_BEARER: bearer }).connectionBrokerBearer)
      .toBe("control-secret");
  });

  test("uses the dedicated bearer when it is set", () => {
    expect(loadConfig({ ...env, CONNECTION_BROKER_BEARER: "broker-secret" }).connectionBrokerBearer)
      .toBe("broker-secret");
  });
});
