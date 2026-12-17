import { mock } from "bun:test";
import { OauthSubjectKind } from "../gen/engram/app/v1/oauth_pb.ts";
import type { HarnessDescriptorView, SessionCompileDeps } from "../rpc/task-create.ts";
import { createToolRegistry } from "../tools/registry.ts";

export function workerCompiler(
  descriptor: HarnessDescriptorView,
  connections: SessionCompileDeps["connections"],
  definitions: { provider: string; config: unknown }[],
) {
  const model = {
    routerId: "openrouter",
    modelId: "chosen",
    canonicalSlug: "chosen",
    name: "Chosen",
    author: null,
    description: null,
    contextLength: 1000,
    promptPrice: null,
    completionPrice: null,
    inputModalities: ["text"],
    outputModalities: ["text"],
    supportedParameters: ["reasoning"],
    huggingFaceId: null,
    upstream: {},
    available: true,
    enabled: true,
    userEnabled: true,
    updatedAt: new Date(0),
  };
  const deps = {
    toolRegistry: createToolRegistry(),
    images: {
      listEnabledImages: mock(async () => ({ images: [{ id: "image", imageUri: "image:1" }] })),
    },
    harnessCatalog: {
      listHarnesses: mock(async () => ({ harnesses: [{ name: "agent", descriptor }] })),
    },
    oauthSubject: { kind: OauthSubjectKind.USER, id: "member" },
    resolveUserToken: mock(async () => "live-token"),
    resolveAllUserTokens: mock(async () => ({ EXTRA: "live-extra" })),
    hasOAuthCredential: mock(async () => true),
    listUserConnectorCredentials: mock(async () => []),
    connectors: { list: mock(async () => definitions) },
    connections,
    orgSecret: { listSecrets: mock(async () => ({ secrets: [{ name: "openrouter.api_key" }] })) },
    modelRouters: {
      getModel: mock(async (_routerId: string, _modelId: string) => model),
      listModels: async () => [],
      replaceCatalog: async () => ({ markedUnavailable: 0 }),
      updatePolicy: async () => null,
      getSyncState: async () => null,
      recordFailure: async () => {},
    },
  } satisfies SessionCompileDeps;
  return { deps, model };
}
