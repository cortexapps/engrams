/**
 * Integration hooks (ADR 0057 C3/C4).
 *
 * `useConnectors` + the connector mutations back the Plane-B catalog editor;
 * `useMintKinds` feeds the data-driven Plane-A mint form. Connectors live in the
 * orchestrator DB (built-ins are read-only seeds); mint kinds are the
 * coordinator's static registry, proxied. Both admin-only.
 */

import { useMutation, useQuery, createConnectQueryKey } from "@connectrpc/connect-query";
import { useMutation as useReactMutation, useQueryClient } from "@tanstack/react-query";
import { apiFetch } from "../lib/api-fetch";
import { API_BASE } from "../lib/base";
import {
  listConnectors,
  upsertConnector,
  deleteConnector,
  getIntegrationCatalog,
  setMintCredential,
  uploadConnectorLogo,
  testConnector,
  discoverMcpTools,
  setConnectorSettings,
  listConnections,
  createConnection,
  updateConnection,
  deleteConnection,
  testConnection,
  setConnectionEnabled,
  getConnectionSetup,
} from "../gen/engram/app/v1/integration-IntegrationService_connectquery";
import { listMintKinds } from "../gen/engram/app/v1/mint-MintService_connectquery";
import { fallbackIdentity, type ProviderIdentity } from "../lib/connectorModel";
import { builtinLogo } from "../lib/connectorLogos";

/** Built-in seeds (read-only) + admin-authored connectors. Each carries `status`. */
export function useConnectors() {
  return useQuery(listConnectors, {}, { staleTime: 10_000 });
}

/** The member-readable provider catalog (display + powers + hosts; no secrets). */
export function useIntegrationCatalog() {
  return useQuery(getIntegrationCatalog, {}, { staleTime: 30_000 });
}

/** The coordinator's mint-kind registry (Plane-A form metadata). */
export function useMintKinds() {
  return useQuery(listMintKinds, {}, { staleTime: 60_000 });
}

function useInvalidateConnectors() {
  const qc = useQueryClient();
  return () =>
    qc.invalidateQueries({
      queryKey: createConnectQueryKey({ schema: listConnectors, input: {}, cardinality: "finite" }),
    });
}

function useInvalidateCatalog() {
  const qc = useQueryClient();
  return () =>
    qc.invalidateQueries({
      queryKey: createConnectQueryKey({
        schema: getIntegrationCatalog,
        input: {},
        cardinality: "finite",
      }),
    });
}

/** Create or replace a custom connector (validated coordinator-side at load + server-side here). */
export function useUpsertConnector() {
  const invalidate = useInvalidateConnectors();
  const catalog = useInvalidateCatalog();
  return useMutation(upsertConnector, { onSuccess: () => Promise.all([invalidate(), catalog()]) });
}

/** Delete a custom connector (idempotent; built-ins are rejected server-side). */
export function useDeleteConnector() {
  const invalidate = useInvalidateConnectors();
  const invalidateCatalog = useInvalidateCatalog();
  return useMutation(deleteConnector, {
    onSuccess: () => {
      invalidate();
      invalidateCatalog();
    },
  });
}

/** Store a mint kind's credentials (seals `<kind>.<field>` org secrets). Admin-only.
 * Refreshes connectors so the derived connected/available status updates. */
export function useSetMintCredential() {
  const invalidate = useInvalidateConnectors();
  return useMutation(setMintCredential, { onSuccess: invalidate });
}

/** Upload/replace (or, with empty bytes, clear) a connector's logo. Admin-only.
 * Refreshes the catalog so the `icon.logo` overlay updates. */
export function useUploadConnectorLogo() {
  const invalidateCatalog = useInvalidateCatalog();
  return useMutation(uploadConnectorLogo, { onSuccess: invalidateCatalog });
}

/** Store a connector's non-secret settings (e.g. its API host). Admin-only.
 * Refreshes the connector rows AND the catalog: the effective hosts move with it. */
export function useSetConnectorSettings() {
  const qc = useQueryClient();
  const invalidate = useInvalidateConnectors();
  const invalidateCatalog = useInvalidateCatalog();
  return useMutation(setConnectorSettings, {
    onSuccess: () => {
      invalidate();
      invalidateCatalog();
      // A federated connector's audience can name a setting.
      void qc.invalidateQueries({
        queryKey: createConnectQueryKey({ schema: getConnectionSetup, cardinality: "finite" }),
      });
    },
  });
}

/** Test a connector's credential (admin). Draft values test an about-to-be-saved
 * credential before sealing; empty tests the stored one. A federated connector
 * with the "profile" subject scope also needs `profileId`. Returns {ok, message}. */
export function useDiscoverMcpTools() {
  return useMutation(discoverMcpTools, { gcTime: 0, retry: false });
}

export function useTestConnector() {
  return useMutation(testConnector);
}

/** Run a connector's server-side grant (client credentials, or a service
 * account acting as `subject`; omitted on a re-grant, the server keeps the
 * sealed principal). */
export function useGrantClientCredentials() {
  const invalidateConnectors = useInvalidateConnectors();
  const invalidateCatalog = useInvalidateCatalog();
  return useReactMutation({
    mutationFn: async ({ provider, subject }: { provider: string; subject?: string }) => {
      const res = await apiFetch(
        `${API_BASE}/integrations/${encodeURIComponent(provider)}/oauth/grant`,
        {
          method: "POST",
          ...(subject !== undefined
            ? {
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ subject }),
              }
            : {}),
        },
      );
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string };
      if (!res.ok || body.ok !== true) {
        throw new Error(body.message ?? `grant → ${res.status}`);
      }
    },
    onSuccess: () => {
      invalidateConnectors();
      invalidateCatalog();
    },
  });
}

export function useIntegrationConnections() {
  return useQuery(listConnections, {}, { staleTime: 10_000 });
}

function useInvalidateConnections() {
  const qc = useQueryClient();
  const catalog = useInvalidateCatalog();
  return () =>
    Promise.all([
      catalog(),
      qc.invalidateQueries({
        queryKey: createConnectQueryKey({
          schema: listConnections,
          input: {},
          cardinality: "finite",
        }),
      }),
      qc.invalidateQueries({ queryKey: ["profile-accounts"] }),
    ]);
}

export function useCreateConnection() {
  const invalidate = useInvalidateConnections();
  return useMutation(createConnection, { onSuccess: invalidate });
}

/** Update a named connection. The setup values follow its settings and its
 * issuer, so they are read again. */
export function useUpdateConnection() {
  const qc = useQueryClient();
  const invalidate = useInvalidateConnections();
  return useMutation(updateConnection, {
    onSuccess: () => {
      void invalidate();
      void qc.invalidateQueries({
        queryKey: createConnectQueryKey({ schema: getConnectionSetup, cardinality: "finite" }),
      });
    },
  });
}

export function useDeleteConnection() {
  const invalidate = useInvalidateConnections();
  return useMutation(deleteConnection, { onSuccess: invalidate });
}

export function useTestConnection() {
  const invalidate = useInvalidateConnections();
  return useMutation(testConnection, { onSuccess: invalidate });
}

export function useSetConnectionEnabled() {
  const invalidate = useInvalidateConnections();
  return useMutation(setConnectionEnabled, { onSuccess: invalidate });
}

/** The values an identity provider needs to trust a federated connection's
 * signed token. `profileId` matters only for the "profile" subject scope. */
export function useConnectionSetup(id: string, profileId = "") {
  return useQuery(getConnectionSetup, { id, profileId }, { enabled: id.length > 0 });
}

/**
 * Resolve a provider's full display identity from the member catalog, falling
 * back to the deterministic monogram identity for an unknown provider (e.g. a
 * session event naming a since-removed connector). Logo precedence:
 * bundled built-in → uploaded (catalog serve URL) → monogram.
 */
export function useProviderIdentity(provider: string): ProviderIdentity {
  const { data } = useIntegrationCatalog();
  const entry = data?.providers.find((p) => p.provider === provider);
  const fallback = fallbackIdentity(provider);
  if (!entry) return fallback;
  const d = entry.display;
  const logo = builtinLogo(provider) ?? (d?.icon?.logo || undefined);
  return {
    provider,
    name: d?.name || fallback.name,
    category: d?.category || fallback.category,
    blurb: d?.blurb ?? "",
    icon: {
      mono: d?.icon?.mono || fallback.icon.mono,
      color: d?.icon?.color || fallback.icon.color,
      ...(logo ? { logo } : {}),
    },
  };
}
