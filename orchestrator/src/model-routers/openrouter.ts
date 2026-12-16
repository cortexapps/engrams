import { z } from "zod";

import type { RouterModelInput } from "../db/model-routers.ts";
import type { InventoryTarget } from "../db/router-inventory.ts";
import type { IntegrationOpResult } from "../integrations/run-op.ts";
import type { RouterDiscovery } from "./registry.ts";

type GetPage = (path: string) => Promise<IntegrationOpResult>;
const PAGE_SIZE = 100;
const MAX_PAGES = 64;
const NO_ELIGIBLE_MODELS = "catalog contained no eligible models";

const OpenRouterModelSchema = z.object({
  id: z.string().min(1).refine(id => id === id.trim()),
  canonical_slug: z.string().optional(),
  name: z.string().optional(),
  description: z.string().nullish(),
  context_length: z.number().int().nonnegative().nullish(),
  hugging_face_id: z.string().nullish(),
  supported_parameters: z.array(z.string()),
  pricing: z.object({
    prompt: z.string().optional(),
    completion: z.string().optional(),
  }).passthrough().optional(),
  architecture: z.object({
    input_modalities: z.array(z.string()),
    output_modalities: z.array(z.string()),
  }).passthrough(),
}).passthrough();

const OpenRouterPageSchema = z.object({
  data: z.array(OpenRouterModelSchema).max(PAGE_SIZE),
  total_count: z.int().nonnegative(),
  links: z.object({ next: z.string().trim().min(1).nullable() }),
});

function readPage(response: IntegrationOpResult) {
  if (response.status !== 200) throw new Error(`catalog returned HTTP ${response.status}`);
  if (response.truncated) throw new Error("catalog response was truncated");
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(response.body);
    return OpenRouterPageSchema.parse(JSON.parse(text));
  } catch {
    // Decoder and validation errors can contain private response data.
    throw new Error("invalid OpenRouter catalog page");
  }
}

function modelInput(raw: z.infer<typeof OpenRouterModelSchema>): RouterModelInput {
  return {
    routerId: "openrouter",
    modelId: raw.id,
    canonicalSlug: raw.canonical_slug ?? raw.id,
    name: raw.name ?? raw.id,
    author: raw.id.split("/", 1)[0] ?? null,
    description: raw.description ?? null,
    contextLength: raw.context_length ?? 0,
    promptPrice: raw.pricing?.prompt ?? null,
    completionPrice: raw.pricing?.completion ?? null,
    inputModalities: raw.architecture.input_modalities,
    outputModalities: raw.architecture.output_modalities,
    supportedParameters: raw.supported_parameters,
    huggingFaceId: raw.hugging_face_id ?? null,
    upstream: raw,
  };
}

export async function discoverOpenRouterModels(get: GetPage): Promise<RouterModelInput[]> {
  const byId = new Map<string, RouterModelInput>();
  let total: number | undefined;
  for (let pageIndex = 0; pageIndex < MAX_PAGES; pageIndex++) {
    // The next link can point to the public catalog. Keep the user scope on every page.
    const path = `/api/v1/models/user?output_modalities=text&sort=newest&limit=${PAGE_SIZE}&offset=${byId.size}`;
    const page = readPage(await get(path));
    total ??= page.total_count;
    if (total > MAX_PAGES * PAGE_SIZE) break;
    if (page.total_count !== total) throw new Error("catalog total changed during refresh");
    for (const raw of page.data) {
      if (byId.has(raw.id)) throw new Error("duplicate model ID in catalog");
      byId.set(raw.id, modelInput(raw));
    }
    const complete = byId.size === total;
    if (byId.size > total || (page.links.next === null) !== complete) {
      throw new Error("catalog pagination does not match the total");
    }
    if (complete) return [...byId.values()];
    if (!page.data.length) throw new Error("catalog page made no progress");
  }
  throw new Error(`catalog exceeds the ${MAX_PAGES}-page limit`);
}

function sessionModels(models: RouterModelInput[]): RouterModelInput[] {
  const sessions = models.filter(model =>
    !model.modelId.endsWith(":batch") &&
    model.outputModalities.includes("text") &&
    model.supportedParameters.includes("tools")
  );
  if (!sessions.length) throw new Error(NO_ELIGIBLE_MODELS);
  return sessions;
}

const EndpointsSchema = z.array(z.string());

function textTargets(models: RouterModelInput[]): InventoryTarget[] {
  const targets: InventoryTarget[] = [];
  for (const model of models) {
    const endpoints = EndpointsSchema.safeParse(model.upstream.endpoints);
    if (!endpoints.success) throw new Error("invalid OpenRouter catalog endpoints");
    if (
      endpoints.data.includes("/api/v1/chat/completions") &&
      model.inputModalities.includes("text") &&
      model.outputModalities.includes("text")
    ) {
      targets.push({
        id: model.modelId,
        label: model.name,
        protocols: ["openai_chat_completions"],
        features: ["text"],
      });
    }
  }
  return targets;
}

export async function discoverOpenRouter(get: GetPage): Promise<RouterDiscovery> {
  const models = await discoverOpenRouterModels(get);
  if (!models.length) throw new Error(NO_ELIGIBLE_MODELS);
  return {
    sessions: () => sessionModels(models),
    generateText: () => textTargets(models),
  };
}
