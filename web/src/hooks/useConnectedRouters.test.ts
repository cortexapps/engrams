import { create } from "@bufbuild/protobuf";
import { expect, it } from "vitest";

import { ModelRouterSchema } from "@/gen/engram/app/v1/model_router_pb";
import { connectedOperations } from "./useConnectedRouters";

it("legacy, missing and empty capabilities have distinct meanings", () => {
  const legacy = { id: "openrouter", credentialConfigured: true };
  expect(connectedOperations([]).size).toBe(0);
  expect(connectedOperations([create(ModelRouterSchema, legacy)])).toEqual(new Set(["decide"]));
  for (const router of [
    { id: "openrouter" },
    { id: "openrouter", capabilities: { operations: ["decide"] } },
    { ...legacy, id: "other" },
    { ...legacy, capabilities: {} },
    { ...legacy, capabilities: { operations: [] } },
  ]) {
    expect(connectedOperations([create(ModelRouterSchema, router)]).size).toBe(0);
  }
  const textOnly = create(ModelRouterSchema, {
    ...legacy,
    capabilities: { operations: ["generate_text"] },
  });
  expect(connectedOperations([textOnly])).toEqual(new Set(["generate_text"]));
});

it("combines advertised operations across connected routers", () => {
  const routers = [
    create(ModelRouterSchema, {
      id: "one",
      credentialConfigured: true,
      capabilities: { operations: ["session"] },
    }),
    create(ModelRouterSchema, {
      id: "two",
      credentialConfigured: true,
      capabilities: { operations: ["decide"] },
    }),
  ];
  expect(connectedOperations(routers)).toEqual(new Set(["decide", "session"]));
});
