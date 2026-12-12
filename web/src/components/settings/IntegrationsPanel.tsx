/**
 * Integrations marketplace (redesign) — the admin catalog of providers whose
 * powers a profile can grant. A searchable, category-tabbed grid of provider
 * cards split into Connected / Available, a guided Connect sheet, and the
 * power-user custom-connector modal. Per-provider management lives at
 * /settings/integrations/$provider.
 */

import { useMemo, useState } from "react";
import { useQuery } from "@connectrpc/connect-query";
import { getMcpSetup } from "@/gen/engram/app/v1/integration-IntegrationService_connectquery";
import { PlusIcon, SearchIcon } from "lucide-react";

import { EmptyState } from "@/components/empty-state";
import { SkeletonRows } from "@/components/skeleton-rows";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ConnectSheet } from "@/components/integrations/ConnectSheet";
import { CustomConnectorModal } from "@/components/integrations/CustomConnectorModal";
import { ProviderCard } from "@/components/integrations/ProviderCard";
import { McpConnections } from "@/components/integrations/McpConnections";
import { CategoryFilter } from "@/components/integrations/CategoryFilter";
import { CreateConnectionDialog } from "@/components/integrations/ConnectionFormDialog";
import { useConnectorViews, type ConnectorView } from "@/components/integrations/useConnectorViews";
import { PageHeading } from "../page-heading";
import { WebhookRegistrationsPanel } from "./WebhookRegistrationsPanel";

export function IntegrationsPanel() {
  const { views: allViews, isLoading, error } = useConnectorViews();
  const views = useMemo(() => allViews.filter((view) => view.provider !== "mcp"), [allViews]);
  const mcpSetup = useQuery(getMcpSetup, {});
  const [q, setQ] = useState("");
  const [cat, setCat] = useState("all");
  const [connect, setConnect] = useState<string | null>(null);
  const [custom, setCustom] = useState(false);

  const categories = useMemo(() => {
    const seen: string[] = [];
    for (const v of views) if (!seen.includes(v.category)) seen.push(v.category);
    return ["all", ...seen];
  }, [views]);

  // Provider count per category id (+ `all` = total) — the dropdown's live counts.
  const catCounts = useMemo(() => {
    const m: Record<string, number> = { all: views.length };
    for (const v of views) m[v.category] = (m[v.category] ?? 0) + 1;
    return m;
  }, [views]);

  const ql = q.trim().toLowerCase();
  const match = (v: ConnectorView) => {
    if (cat !== "all" && v.category !== cat) return false;
    if (!ql) return true;
    const hay = `${v.name} ${v.category} ${v.blurb} ${v.capabilities.map((c) => c.action).join(" ")}`;
    return hay.toLowerCase().includes(ql);
  };

  const shown = views.filter(match);
  // A featured connector heads its section; the sort is stable, so the
  // catalog's alphabetical order holds behind it.
  const featuredFirst = (a: ConnectorView, b: ConnectorView) =>
    Number(b.featured === true) - Number(a.featured === true);
  // needs_reconnect is a CONFIGURED connector whose refresh was terminally
  // rejected — it belongs with the connected group, flagged for action.
  const connected = shown.filter((v) => v.status !== "available").sort(featuredFirst);
  const available = shown.filter((v) => v.status === "available").sort(featuredFirst);
  const connectView = connect ? views.find((v) => v.provider === connect) : undefined;

  return (
    <div className="space-y-6">
      <PageHeading
        title="Integrations"
        actions={
          <Button variant="outline" size="sm" onClick={() => setCustom(true)}>
            <PlusIcon className="size-3.5" />
            Custom connector
          </Button>
        }
      />

      <div className="flex flex-wrap items-center gap-2.5 border-b pb-4">
        <div className="relative min-w-[200px] flex-1">
          <SearchIcon className="absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            className="pl-9"
            placeholder="Search providers and powers"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
        </div>
        <CategoryFilter cats={categories} counts={catCounts} active={cat} onChange={setCat} />
      </div>

      {error != null && (
        <EmptyState tone="error">Could not load integrations — {String(error)}</EmptyState>
      )}

      {isLoading ? (
        <SkeletonRows rows={3} />
      ) : (
        <>
          {connected.length > 0 && (
            <Section label="Connected" count={connected.length}>
              {connected.map((v) => (
                <ProviderCard key={v.provider} view={v} onConnect={setConnect} />
              ))}
            </Section>
          )}
          {available.length > 0 && (
            <Section label="Available" count={available.length}>
              {available.map((v) => (
                <ProviderCard key={v.provider} view={v} onConnect={setConnect} />
              ))}
            </Section>
          )}
          {shown.length === 0 && <EmptyState>No providers match "{q}".</EmptyState>}
        </>
      )}

      <section className="rounded-lg border bg-card p-4" aria-label="External MCP">
        <h2 className="text-sm font-semibold">External MCP</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {mcpSetup.isPending
            ? "Checking availability…"
            : mcpSetup.isError || !mcpSetup.data?.enabled || mcpSetup.data.destinations.length === 0
              ? "External MCP is unavailable."
              : "Choose an approved endpoint to configure a connection."}
        </p>
        {mcpSetup.data && <McpConnections setup={mcpSetup.data} />}
      </section>

      {/* Custom webhook endpoints are ingress credentials, so they live with
          the other connections rather than under the automations list. */}
      <WebhookRegistrationsPanel />

      {connectView?.connectionModel === "named" && (
        <CreateConnectionDialog
          provider={connectView.provider}
          connectorName={connectView.name}
          settings={connectView.settingDescriptors ?? []}
          open
          onOpenChange={(open) => {
            if (!open) setConnect(null);
          }}
        />
      )}
      {connectView && connectView.connectionModel !== "named" && (
        <ConnectSheet
          view={connectView}
          onClose={() => setConnect(null)}
          onConnected={() => setConnect(null)}
        />
      )}
      {custom && <CustomConnectorModal onClose={() => setCustom(false)} />}
    </div>
  );
}

function Section({
  label,
  count,
  children,
}: {
  label: string;
  count: number;
  children: React.ReactNode;
}) {
  return (
    <div className="space-y-3">
      <div className="flex items-baseline gap-2">
        <h2 className="text-sm font-semibold">{label}</h2>
        <span className="font-mono text-xs text-muted-foreground">{count}</span>
      </div>
      <div
        className="grid gap-3.5"
        style={{ gridTemplateColumns: "repeat(auto-fill, minmax(290px, 1fr))" }}
      >
        {children}
      </div>
    </div>
  );
}
