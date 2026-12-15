/**
 * ProviderCard — one connector in the marketplace grid. Connected cards link to
 * the detail/manage page; available cards open the Connect sheet.
 */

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
            {view.capabilities.length ? "MCP accounts" : "Setup incomplete"}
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
            {view.builtin ? "built-in" : view.credentialSource}
          </span>
        )}
      </div>

      <p className="flex-1 text-sm leading-relaxed text-muted-foreground">{view.blurb}</p>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <ZapIcon className="size-3 opacity-70" />
          {view.capabilities.length} powers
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

      <div className="flex items-center gap-2">
        {connected || (view.mcpOauth && !view.surfaces?.includes("cli")) ? (
          <>
            <Button asChild variant="outline" size="sm" className="flex-1">
              <Link to="/settings/integrations/$provider" params={{ provider: view.provider }}>
                {view.mcpOauth ? "Manage accounts" : "Manage"}
              </Link>
            </Button>
            {usage && (
              <span className="text-xs whitespace-nowrap text-muted-foreground">{usage}</span>
            )}
          </>
        ) : (
          <Button size="sm" className="flex-1" onClick={() => onConnect(view.provider)}>
            <PlusIcon className="size-3.5" />
            Connect
          </Button>
        )}
      </div>
    </div>
  );
}
