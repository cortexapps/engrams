import { APICallError, generateObject, NoObjectGeneratedError } from "ai";

import { orgSecret } from "../control-plane/client.ts";
import { readLegacyOpenRouter } from "../db/legacy-openrouter.ts";
import { getOpenRouterClient } from "../integrations/openrouter.ts";
import { OPENROUTER_TITLE_MODEL } from "./background.ts";
import { getModelRouterDefinition, type TextAdapter } from "./registry.ts";

function retryableApiError(error: APICallError): boolean {
  // For an error inside HTTP 200, the SDK puts the provider error in data.
  if (error.statusCode !== 200) return error.isRetryable;
  const { data } = error;
  if (!data || typeof data !== "object" || !("code" in data)) return false;
  const { code } = data;
  // Match the SDK retry policy only for exact HTTP status codes.
  return (
    (typeof code === "string" || typeof code === "number") &&
    /^(?:408|409|429|5[0-9]{2})$/.test(String(code))
  );
}

export const openRouterText: TextAdapter = {
  protocol: "openai_chat_completions",
  apiOperation: "chat.completions",
  adapterVersion: "1",
  requiredFeatures: ["text"],
  async configurationRevision(db) {
    return (await readLegacyOpenRouter(db)).configurationRevision;
  },
  supportsOriginalTitle: (modelId) => modelId === OPENROUTER_TITLE_MODEL,
  async generate({ db, modelId, configurationRevision, canSend, schema, system, prompt }) {
    try {
      const client = await getOpenRouterClient(configurationRevision, {
        connectors: { list: async () => [] },
        settingsFor: async () => ({ api_host: (await readLegacyOpenRouter(db)).host }),
      }).catch(() => null);
      if (!client) {
        // The client hides lookup failures. Only a confirmed disconnect or host change stops retries.
        const current = await readLegacyOpenRouter(db);
        if (current.configurationRevision !== configurationRevision)
          return { ok: false, retryable: false };
        const router = getModelRouterDefinition(current.routerId);
        return { ok: false, retryable: !!(await router?.checkReadiness(orgSecret)) };
      }
      if (!(await canSend())) return { ok: false, retryable: false };
      const result = await generateObject({
        model: client.chat(modelId),
        schema,
        system,
        prompt,
        maxRetries: 0,
      });
      if (result.finishReason !== "stop") return { ok: false, retryable: false };
      const usage = result.providerMetadata?.openrouter?.usage;
      const cost = usage && typeof usage === "object" && "cost" in usage ? usage.cost : undefined;
      return {
        ok: true,
        object: result.object,
        usage: { inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens },
        cost: typeof cost === "number" ? cost : undefined,
      };
    } catch (error) {
      const retryable = APICallError.isInstance(error)
        ? retryableApiError(error)
        : !NoObjectGeneratedError.isInstance(error);
      return { ok: false, retryable };
    }
  },
};
