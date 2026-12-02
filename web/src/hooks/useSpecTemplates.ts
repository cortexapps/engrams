import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { apiRequest } from "@/lib/api-fetch";

export interface SpecTemplateLayer {
  key: string;
  title: string;
  description?: string;
}

export interface SpecTemplateSection {
  key: string;
  title: string;
  layerKey: string;
  guidance: string;
  doneCriteria: string[];
  required: boolean;
  allowNa: boolean;
}

export interface SpecTemplateDefinition {
  name: string;
  description: string;
  layers: SpecTemplateLayer[];
  sections: SpecTemplateSection[];
}

export interface SpecTemplate extends SpecTemplateDefinition {
  id: string;
  builtIn: boolean;
  modifiedFromDefault: boolean;
  createdAt: string;
  updatedAt: string;
}

export async function listSpecTemplates(): Promise<SpecTemplate[]> {
  return (await apiRequest<{ templates: SpecTemplate[] }>("/spec-templates")).templates;
}

export async function saveSpecTemplate(
  id: string | null,
  definition: SpecTemplateDefinition,
): Promise<SpecTemplate> {
  const path = id ? `/spec-templates/${encodeURIComponent(id)}` : "/spec-templates";
  return (
    await apiRequest<{ template: SpecTemplate }>(path, {
      method: id ? "PUT" : "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(definition),
    })
  ).template;
}

export async function cloneSpecTemplate(id: string): Promise<SpecTemplate> {
  return (
    await apiRequest<{ template: SpecTemplate }>(
      `/spec-templates/${encodeURIComponent(id)}/clone`,
      {
        method: "POST",
      },
    )
  ).template;
}

export async function restoreSpecTemplate(id: string): Promise<SpecTemplate> {
  return (
    await apiRequest<{ template: SpecTemplate }>(
      `/spec-templates/${encodeURIComponent(id)}/restore`,
      {
        method: "POST",
      },
    )
  ).template;
}

export function useSpecTemplates() {
  return useQuery({
    queryKey: ["spec-templates"],
    queryFn: listSpecTemplates,
    staleTime: 10_000,
  });
}

export function useSaveSpecTemplate() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, definition }: { id: string | null; definition: SpecTemplateDefinition }) =>
      saveSpecTemplate(id, definition),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["spec-templates"] });
    },
  });
}

export function useCloneSpecTemplate() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: cloneSpecTemplate,
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["spec-templates"] });
    },
  });
}

export function useRestoreSpecTemplate() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: restoreSpecTemplate,
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["spec-templates"] });
    },
  });
}
