import { McpAccount } from "./McpAccount";
import { ManagedDiscovery } from "./ManagedDiscovery";
/**
 * NamedConnectionsPanel — the connections of one named connector: create,
 * edit, test, enable or disable, and delete. Each connection holds its own
 * values of the settings the connector declares.
 */

import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { toast } from "sonner";
import { PencilIcon, PlusIcon, ShieldCheckIcon, Trash2Icon, TriangleAlertIcon } from "lucide-react";

import { EmptyState } from "@/components/empty-state";
import { SkeletonRows } from "@/components/skeleton-rows";
import { StatusDot } from "@/components/status-dot";
import { Button } from "@/components/ui/button";
import { useDeleteConnection, useIntegrationConnections } from "@/hooks/useIntegrations";
import { errorMessage } from "@/lib/errors";
import type { IntegrationConnection } from "@/gen/engram/app/v1/integration_pb";
import {
  ConnectionTestEnableControls,
  type ConnectionControlResult,
} from "./ConnectionTestEnableControls";
import { CreateConnectionDialog, EditConnectionDialog } from "./ConnectionFormDialog";
import { ProviderTile } from "./ProviderTile";
import type { ConnectorView } from "./useConnectorViews";

/** Where a connection is in its setup: enabled, tested, or not yet tested. */
export function connectionStatusLabel(connection: IntegrationConnection, tested = false): string {
  if (connection.enabled) return "Enabled";
  return connection.testedAt || tested ? "Tested" : "Setup required";
}

export function NamedConnectionsPanel({
  view,
  configJson,
}: {
  view: ConnectorView;
  configJson?: string;
}) {
  const { data, isLoading } = useIntegrationConnections();
  const remove = useDeleteConnection();
  const settings = view.settingDescriptors ?? [];
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<IntegrationConnection | null>(null);
  const [confirmingDeleteId, setConfirmingDeleteId] = useState<string | null>(null);
  const [rowResults, setRowResults] = useState<Record<string, { ok: boolean; message: string }>>(
    {},
  );
  const setRowResult = (id: string, ok: boolean, message: string) =>
    setRowResults((current) => ({ ...current, [id]: { ok, message } }));
  const clearRowResult = (id: string) =>
    setRowResults((current) => {
      const { [id]: _dropped, ...rest } = current;
      return rest;
    });
  const connections = (data?.connections ?? []).filter(
    (connection) => connection.provider === view.provider,
  );

  const onControlResult = (id: string, result: ConnectionControlResult) => {
    if (result.kind === "enable" && result.ok) {
      clearRowResult(id);
      return;
    }
    setRowResult(id, result.ok, result.message);
  };

  const deleteConnection = (connection: IntegrationConnection) => {
    remove.mutate(
      { id: connection.id },
      {
        onSuccess: () => {
          setConfirmingDeleteId(null);
          toast.success(`${connection.displayName} deleted`);
        },
        // The server refuses the delete while a profile grants this
        // connection. The confirm bar stays open and shows why.
        onError: (error) => setRowResult(connection.id, false, errorMessage(error)),
      },
    );
  };

  return (
    <section className="overflow-hidden rounded-lg border bg-card">
      <div className="flex flex-wrap items-start justify-between gap-4 border-b p-5">
        <div className="flex max-w-2xl items-start gap-3">
          <ProviderTile {...view.icon} name={view.name} size={32} />
          <div>
            <h2 className="text-sm font-semibold">{view.name}</h2>
            <p className="text-xs text-muted-foreground">
              Each connection has its own settings and its own identity. A profile grants the powers
              of one connection.
            </p>
          </div>
        </div>
        <Button size="sm" onClick={() => setAdding(true)}>
          <PlusIcon className="size-3.5" /> Add connection
        </Button>
      </div>

      <div className="divide-y">
        {isLoading && <SkeletonRows rows={3} className="px-5" />}
        {!isLoading && connections.length === 0 && (
          <EmptyState inline className="p-5">
            Add a connection to get the values that your identity provider needs. No key file is
            stored.
          </EmptyState>
        )}
        {connections.map((connection) => {
          const rowResult = rowResults[connection.id];
          return (
            <div key={connection.id} className="flex flex-col gap-3 p-5">
              <div className="flex flex-wrap items-center gap-4">
                <ShieldCheckIcon className="size-4 text-muted-foreground" />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-medium">{connection.displayName}</span>
                    <span className="inline-flex items-center gap-1.5 text-xs">
                      <StatusDot tone={connection.enabled ? "nominal" : "muted"} size={6} />
                      {connectionStatusLabel(connection)}
                    </span>
                    {!connection.genericOidcIssuer && (
                      <span className="text-xs text-instrument-caution-ink">Older issuer</span>
                    )}
                  </div>
                  <p className="mt-1 truncate font-mono text-xs text-muted-foreground">
                    {connection.alias}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  {!view.mcpOauth && (
                    <Button asChild variant="outline" size="sm">
                      <Link
                        to="/settings/integrations/$provider/$connectionId/setup"
                        params={{ provider: connection.provider, connectionId: connection.id }}
                      >
                        Setup
                      </Link>
                    </Button>
                  )}
                  <ConnectionTestEnableControls
                    // An update makes the connection untested: a passed test no longer counts.
                    key={connection.updatedAt}
                    connection={connection}
                    compact
                    onResult={(result) => onControlResult(connection.id, result)}
                  />
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`Edit ${connection.displayName}`}
                    onClick={() => setEditing(connection)}
                  >
                    <PencilIcon className="size-4" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`Delete ${connection.displayName}`}
                    onClick={() => {
                      clearRowResult(connection.id);
                      setConfirmingDeleteId(connection.id);
                    }}
                  >
                    <Trash2Icon className="size-4" />
                  </Button>
                </div>
              </div>
              {view.mcpOauth && connection.enabled && (
                <>
                  <McpAccount
                    profiles={view.usedByProfiles.map((p) => p.name)}
                    id={connection.id}
                    name={connection.displayName}
                  />
                  {configJson && (
                    <ManagedDiscovery
                      key={configJson}
                      configJson={configJson}
                      provider={view.provider}
                      connectionId={connection.id}
                    />
                  )}
                </>
              )}
              {confirmingDeleteId === connection.id && (
                <div className="flex flex-wrap items-center gap-3 rounded-lg border border-destructive/40 bg-destructive/5 p-3">
                  <TriangleAlertIcon className="size-4 shrink-0 text-destructive" />
                  <span className="min-w-0 flex-1 text-sm">
                    Delete "{connection.displayName}"? Sessions can no longer get its credential.
                    Remove its grants from profiles first. Deletion also disconnects all personal
                    and organization MCP accounts for this connection.
                  </span>
                  <Button variant="ghost" size="sm" onClick={() => setConfirmingDeleteId(null)}>
                    Cancel
                  </Button>
                  <Button
                    variant="destructive"
                    size="sm"
                    disabled={remove.isPending}
                    onClick={() => deleteConnection(connection)}
                  >
                    Delete
                  </Button>
                </div>
              )}
              {rowResult && (
                <p
                  role="status"
                  className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"
                >
                  <StatusDot tone={rowResult.ok ? "nominal" : "critical"} size={6} />
                  {rowResult.message}
                </p>
              )}
            </div>
          );
        })}
      </div>

      <CreateConnectionDialog
        inline={!!view.mcpOauth}
        provider={view.provider}
        connectorName={view.name}
        settings={settings}
        open={adding}
        onOpenChange={setAdding}
      />
      {editing && (
        <EditConnectionDialog
          connection={editing}
          settings={settings}
          open
          onOpenChange={(open) => {
            if (!open) setEditing(null);
          }}
          onSaved={() => {
            clearRowResult(editing.id);
            toast.success("Connection saved. Test it before you enable it.");
          }}
        />
      )}
    </section>
  );
}
