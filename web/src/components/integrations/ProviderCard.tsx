/**
 * ProviderCard — one connector in the marketplace grid. Connected cards link to
 * the detail/manage page; available cards open the Connect sheet.
 */

import { accountReadiness, useMcpAccount } from "./McpAccount";
import { Link } from "@tanstack/react-router";
import { GlobeIcon, PencilIcon, PlusIcon, SparklesIcon, ZapIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { ProviderTile } from "./ProviderTile";
import { StatusDot } from "./chips";
import { writeCount, type ConnectorView } from "./useConnectorViews";

export function ProviderCard({
  view,
  onConnect,
}: {
  view: ConnectorView;
  onConnect: (provider: string) => void;
}) {
  const connected = view.status === "connected";
  const singleton = view.mcpOauth && view.connectionModel !== "named";
  const { account } = useMcpAccount(singleton ? view.defaultConnectionId : "", false);
  const org = account.data;
  const needsTools = view.requiresMcpTool && !view.capabilities.length;
  const readiness = org && accountReadiness(org);
  const action =
    needsTools && org?.approved && org.connected && !org.revoking
      ? "Discover tools"
      : (readiness?.action ?? "Manage accounts");
  const writes = writeCount(view.capabilities);
  const usage =
    view.connectionModel === "named"
      ? `${view.connectionCount ?? 0} connection${view.connectionCount === 1 ? "" : "s"}`
      : view.usedBy > 0
        ? `${view.usedBy} profile${view.usedBy === 1 ? "" : "s"}`
        : null;

  return (
    <div
      role="group"
      aria-label={`${view.name} integration`}
      className={`flex min-h-[168px] flex-col gap-3 rounded-lg border bg-card p-4 ${
        view.featured ? "border-primary/50" : ""
      }`}
    >
      <div className="flex items-start gap-3">
        <ProviderTile {...view.icon} name={view.name} size={42} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="text-base font-semibold">{view.name}</span>
            {view.featured && (
              <span className="inline-flex items-center gap-1 rounded-sm bg-primary/15 px-1.5 py-0.5 text-2xs font-medium text-primary">
                <SparklesIcon className="size-3" />
                Featured
              </span>
            )}
          </div>
          <Text variant="label" tone="muted" className="text-2xs">
            {view.category}
          </Text>
        </div>
        {view.mcpOauth ? (
          <span className="text-xs">
            {singleton
              ? readiness
                ? readiness.status
                : account.isError
                  ? "Status unavailable"
                  : "Checking account…"
              : (usage ?? "No accounts")}
          </span>
        ) : connected ? (
          <StatusDot
            tone="nominal"
            label={view.credentialSource === "none" ? "configured" : "connected"}
          />
        ) : view.status === "needs_reconnect" ? (
          <StatusDot tone="caution" label="reconnect" />
        ) : (
          <span className="text-2xs font-medium capitalize text-muted-foreground">
            {view.builtin ? "built-in" : "Setup required"}
          </span>
        )}
      </div>

      <p className="flex-1 text-sm leading-relaxed text-muted-foreground">{view.blurb}</p>

      {singleton && org && (
        <div className="text-sm">
          <p>
            {org.approved && !org.machineOnly
              ? "Available to members"
              : org.machineOnly
                ? "Machine access only"
                : "Member access pending approval"}
          </p>
          <p>Organization · {org.connected && !org.revoking ? "Connected" : "Not connected"}</p>
        </div>
      )}
      {needsTools && (
        <p className="text-sm">No tools configured. Review tools before granting access.</p>
      )}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <ZapIcon className="size-3 opacity-70" />
          {view.capabilities.length} {view.capabilities.length === 1 ? "power" : "powers"}
        </span>
        {writes > 0 && (
          <span className="inline-flex items-center gap-1.5">
            <PencilIcon className="size-3 opacity-70" />
            {writes} write
          </span>
        )}
        {view.hosts[0] && (
          <span className="inline-flex items-center gap-1.5">
            <GlobeIcon className="size-3 opacity-70" />
            {view.hosts[0]}
          </span>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {connected || singleton ? (
          <>
            <Button asChild variant="outline" size="sm" className="flex-1">
              <Link
                to="/settings/integrations/$provider"
                params={{ provider: view.provider }}
                hash={singleton && !needsTools ? "account-" + view.defaultConnectionId : undefined}
              >
                {view.mcpOauth ? action : "Manage"}
              </Link>
            </Button>
            {singleton && view.surfaces?.includes("cli") && !connected && (
              <Button size="sm" variant="outline" onClick={() => onConnect(view.provider)}>
                Set up CLI
              </Button>
            )}
            {usage && !view.mcpOauth && (
              <span className="text-xs whitespace-nowrap text-muted-foreground">{usage}</span>
            )}
          </>
        ) : (
          <Button size="sm" className="flex-1" onClick={() => onConnect(view.provider)}>
            <PlusIcon className="size-3.5" />
            {view.mcpOauth ? "Add account" : "Connect"}
          </Button>
        )}
      </div>
    </div>
  );
}
