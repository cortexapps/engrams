/** The chat and Decisions clients share one OpenRouter credential and host. */

import { Code, ConnectError } from "@connectrpc/connect";
import { createOpenRouter, type OpenRouterProvider } from "@openrouter/ai-sdk-provider";

import { orgSecret } from "../control-plane/client.ts";
import { getModelRouterDefinition, type SecretNameClient } from "../model-routers/registry.ts";
import { asBearer, getIntegrationClient, registerIntegrationClient } from "./clients.ts";
import {
  DecisionsApiError,
  makeDecisionsClient,
  type DecisionsClient,
} from "./openrouter-decisions.ts";
import type { RunOpDeps } from "./run-op.ts";

interface OpenRouterClients {
  sdk: OpenRouterProvider;
  decisions: DecisionsClient;
}

interface OpenRouterDeps extends RunOpDeps {
  secrets?: SecretNameClient;
}

registerIntegrationClient("openrouter", (cred, host): OpenRouterClients => {
  const apiKey = asBearer(cred);
  if (!apiKey.trim()) throw new Error("The OpenRouter key is empty.");
  return {
    sdk: createOpenRouter({
      apiKey,
      baseURL: `https://${host}/api/v1`,
      fetch: Object.assign(
        (url: URL | RequestInfo, init?: RequestInit) => fetch(url, { ...init, redirect: "error" }),
        { preconnect: fetch.preconnect },
      ),
    }),
    decisions: makeDecisionsClient({ apiKey, host }),
  };
});

const LOOKUP_ERROR = "Could not get the OpenRouter client.";

function getOpenRouterClients(
  expectedConfigurationRevision?: string,
  { secrets = orgSecret, ...deps }: OpenRouterDeps = {},
): Promise<OpenRouterClients> {
  const router = getModelRouterDefinition("openrouter");
  if (!router) throw new Error(LOOKUP_ERROR);
  return getIntegrationClient<OpenRouterClients>(router.catalog.provider, deps, {
    expectedConfigurationRevision,
    configurationRevision: router.catalog.configurationRevision,
    metadataSource: secrets,
    checkReadiness: () => router.checkReadiness(secrets),
  });
}

export async function getOpenRouterClient(
  expectedConfigurationRevision?: string,
  deps?: OpenRouterDeps,
): Promise<OpenRouterProvider> {
  try {
    return (await getOpenRouterClients(expectedConfigurationRevision, deps)).sdk;
  } catch {
    throw new Error(LOOKUP_ERROR);
  }
}

/** Control-plane codes a credential lookup can recover from on a retry. */
const TRANSIENT_LOOKUP_CODES = new Set([
  Code.Unavailable,
  Code.DeadlineExceeded,
  Code.ResourceExhausted,
  Code.Aborted,
  Code.Internal,
]);

export async function getOpenRouterDecisions(
  expectedConfigurationRevision?: string,
  deps?: OpenRouterDeps,
): Promise<DecisionsClient> {
  try {
    return (await getOpenRouterClients(expectedConfigurationRevision, deps)).decisions;
  } catch (error) {
    const retryable = error instanceof ConnectError && TRANSIENT_LOOKUP_CODES.has(error.code);
    throw new DecisionsApiError(LOOKUP_ERROR, null, retryable);
  }
}
