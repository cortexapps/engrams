import { APICallError, generateObject, NoObjectGeneratedError } from "ai";

import { readLegacyOpenRouter } from "../db/legacy-openrouter.ts";
import { getOpenRouterClient } from "../integrations/openrouter.ts";
import { OPENROUTER_TITLE_MODEL } from "./background.ts";
import type { TextAdapter } from "./registry.ts";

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
      });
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
        ? error.isRetryable
        : !NoObjectGeneratedError.isInstance(error);
      return { ok: false, retryable };
    }
  },
};
