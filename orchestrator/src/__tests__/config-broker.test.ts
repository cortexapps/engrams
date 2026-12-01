import { describe, expect, spyOn, test } from "bun:test";
import { loadConfig } from "../config.ts";
import { log } from "../log.ts";

const env = {
  NODE_ENV: "production",
  CONTROL_PLANE_BEARER: "control-secret",
  ORCHESTRATOR_DATABASE_URL: "postgres://localhost/test",
  ENGRAM_KEK_MASTER_KEY: Buffer.alloc(32).toString("base64"),
  BETTER_AUTH_SECRET: "test-auth-secret",
};

describe("broker bearer configuration", () => {
  test.each([undefined, ""])("preserves the shared bearer fallback for %p", (bearer) => {
    const warn = spyOn(log, "warn").mockImplementation(() => {});
    try {
      expect(loadConfig({ ...env, CONNECTION_BROKER_BEARER: bearer }).connectionBrokerBearer)
        .toBe("control-secret");
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toContain("CONNECTION_BROKER_BEARER is unset");
    } finally {
      warn.mockRestore();
    }
  });

  test("uses the dedicated bearer without a fallback warning", () => {
    const warn = spyOn(log, "warn").mockImplementation(() => {});
    try {
      expect(loadConfig({ ...env, CONNECTION_BROKER_BEARER: "broker-secret" }).connectionBrokerBearer)
        .toBe("broker-secret");
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});
