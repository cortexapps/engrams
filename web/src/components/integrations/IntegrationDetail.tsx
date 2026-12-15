import { EditConnector } from "./CustomConnectorModal";
import { ManagedDiscovery } from "./ManagedDiscovery";
/**
 * IntegrationDetail — per-provider manage page (/settings/integrations/$provider).
 * Credential posture + Replace + Test, the identity provider values of a
 * federated connector, its settings, the powers it grants, the egress it opens,
 * a sample of how it appears in a session, the profiles that use it, and
 * (custom only) a remove control.
 */

import { McpAccount } from "./McpAccount";
import { useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { toast } from "sonner";
import {
  ArrowUpRightIcon,
  ChevronLeftIcon,
  CircleCheckIcon,
  ExternalLinkIcon,
  LayersIcon,
  Loader2Icon,
  LockIcon,
  RotateCcwIcon,
  ShieldCheckIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
  TriangleAlertIcon,
  ZapIcon,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { EmptyState } from "@/components/empty-state";
import { SkeletonRows } from "@/components/skeleton-rows";
import { MintFieldKind } from "@/gen/engram/app/v1/mint_pb";
import {
  useConnectors,
  useDeleteConnector,
  useGrantClientCredentials,
  useMintKinds,
  useSetConnectorSettings,
  useTestConnector,
} from "@/hooks/useIntegrations";
import {
  credentialActions,
  humanizeAction,
  parseConnectorConfig,
  type ParsedSetting,
} from "@/lib/connectorModel";
import { ConnectorSettingsFields, settingValue, settingsValid } from "./ConnectorSettingsFields";
import { OidcFederationSetupCard } from "./OidcFederationSetupCard";
import { ProviderTile } from "./ProviderTile";
import { AccessTag, HostChip, StatusDot } from "./chips";
import { ConnectSheet } from "./ConnectSheet";
import { ReplaceCredentialSheet } from "./ReplaceCredentialSheet";
import { NamedConnectionsPanel } from "./NamedConnectionsPanel";
import { useConnectorViews, type ConnectorView } from "./useConnectorViews";

export function IntegrationDetail() {
  const { provider } = useParams({ strict: false }) as { provider?: string };
  const connectors = useConnectors();
  const { views, isLoading } = useConnectorViews();
  const view = views.find((v) => v.provider === provider);

  // Surface the OAuth callback outcome (the "Add to {provider}" redirect lands
  // back here with ?connected=1 / ?error=…), then strip the one-shot flag.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get("connected") === "1") {
      toast.success("Connected — workspace token stored");
    } else if (params.get("error")) {
      toast.error(`Connection failed: ${params.get("error")}`);
    } else {
      return;
    }
    window.history.replaceState({}, "", window.location.pathname);
  }, []);

  if (isLoading) return <SkeletonRows rows={3} />;
  if (!view) {
    return (
      <div className="mx-auto max-w-3xl">
        <BackLink />
        <EmptyState className="mt-4">No integration "{provider}".</EmptyState>
      </div>
    );
  }
  // A named connector lists its connections, each with its own settings and
  // its own test, instead of one organization-wide credential.
  if (view.connectionModel === "named") {
    return (
      <div className="mx-auto flex max-w-3xl flex-col gap-4">
        <BackLink />
        {!view.builtin && (
          <EditConnector
            usedBy={view.usedBy}
            configJson={
              connectors.data?.connectors.find((row) => row.provider === provider)?.configJson
            }
          />
        )}
        <NamedConnectionsPanel
          view={view}
          configJson={
            connectors.data?.connectors.find((row) => row.provider === provider)?.configJson
          }
        />
      </div>
    );
  }
  return <DetailBody view={view} />;
}

function BackLink() {
  return (
    <Button asChild variant="ghost" size="sm" className="-ml-2 text-muted-foreground">
      <Link to="/settings/integrations">
        <ChevronLeftIcon className="size-4" />
        Integrations
      </Link>
    </Button>
  );
}

function DetailBody({ view }: { view: ConnectorView }) {
  const navigate = useNavigate();
  const conns = useConnectors();
  const mintKinds = useMintKinds();
  const del = useDeleteConnector();
  const test = useTestConnector();
  const grant = useGrantClientCredentials();
  const [connecting, setConnecting] = useState(false);
  const [replacing, setReplacing] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [testState, setTestState] = useState<"idle" | "ok" | "fail">("idle");
  const [testMessage, setTestMessage] = useState("");
  // The profile a federated connector with the "profile" subject scope mints as.
  const [testProfileId, setTestProfileId] = useState("");

  const runTest = async () => {
    setTestState("idle");
    try {
      // Empty draft → the coordinator tests the stored credential.
      const r = await test.mutateAsync({
        provider: view.provider,
        draftValues: {},
        profileId: testProfileId,
      });
      setTestState(r.ok ? "ok" : "fail");
      setTestMessage(r.message);
    } catch (e) {
      setTestState("fail");
      setTestMessage(e instanceof Error ? e.message : String(e));
    }
  };

  const row = conns.data?.connectors.find((c) => c.provider === view.provider);
  const cfg = row ? parseConnectorConfig(row.configJson, view.provider) : undefined;
  const isMint = view.credentialSource === "mint";
  const federated = cfg?.federated;
  const mintKind = isMint
    ? mintKinds.data?.mintKinds.find(
        (k) => k.provider === view.provider || k.kind === cfg?.mintKind,
      )
    : undefined;

  // ADR 0058: a brokered OAuth inject carries NO secretRef — the token is held
  // server-side by the broker, not in an org secret, so it cannot be pasted.
  // Re-running consent is the only way to replace it, and the only way a
  // provider re-provisions the resources it creates at authorization time
  // (Linear mints an OAuth-app webhook per organization on authorize; an
  // install that predates the app's webhook settings never gets one).
  const injects = cfg?.injects ?? [];
  const brokeredOauth =
    view.credentialSource === "inject" &&
    cfg?.oauth !== undefined &&
    injects.some((i) => !i.secretRef);
  const actions = credentialActions({
    credentialSource: view.credentialSource,
    injects,
    hasOauth: cfg?.oauth !== undefined,
    status: view.status,
  });

  // A fresh consent round-trip. `force=1` re-prompts even when the provider
  // would otherwise silently re-issue the existing grant. A client-credentials
  // or service-account connector has no consent screen: the server runs the
  // grant again from the sealed secrets, in place.
  const reconnect = () => {
    const grantKind = cfg?.oauth?.grant;
    if (grantKind === "client_credentials" || grantKind === "service_account") {
      grant.mutate(
        { provider: view.provider },
        {
          onSuccess: () => toast.success(`${view.name} reconnected`),
          onError: (e) => toast.error(e instanceof Error ? e.message : String(e)),
        },
      );
      return;
    }
    window.location.href = `/api/v1/integrations/${encodeURIComponent(view.provider)}/oauth/authorize?force=1`;
  };

  const samples = sampleEvents(view);

  const remove = () => {
    del.mutate(
      { provider: view.provider },
      {
        onSuccess: () => {
          toast.success(`${view.name} removed`);
          void navigate({ to: "/settings/integrations" });
        },
      },
    );
  };

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-6">
      <div>
        <BackLink />
        <div className="mt-3 flex items-start gap-4">
          <ProviderTile {...view.icon} name={view.name} size={52} />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2.5">
              <h1 className="text-2xl font-semibold">{view.name}</h1>
              {!view.mcpOauth && view.status === "connected" && (
                <StatusDot
                  tone="nominal"
                  label={view.credentialSource === "none" ? "configured" : "connected"}
                />
              )}
              {view.status === "needs_reconnect" && (
                <StatusDot tone="caution" label="reconnect required" />
              )}
            </div>
            <div className="mt-1 flex items-center gap-2.5 text-sm text-muted-foreground">
              <Text variant="label" tone="muted" className="text-2xs">
                {view.category}
              </Text>
              <span>· {view.builtin ? "built-in" : "custom"}</span>
            </div>
          </div>
          {view.status === "needs_reconnect" && (
            <Button variant="outline" size="sm" onClick={reconnect}>
              <RotateCcwIcon className="size-3.5" />
              Reconnect
            </Button>
          )}
          <Button variant="outline" size="sm" onClick={runTest} disabled={test.isPending}>
            {test.isPending ? (
              <>
                <Loader2Icon className="size-3.5 animate-spin" />
                Testing…
              </>
            ) : (
              <>
                <ZapIcon className="size-3.5" />
                {view.mcpOauth
                  ? view.surfaces?.includes("cli")
                    ? "Test CLI"
                    : "Test metadata"
                  : view.credentialSource === "none"
                    ? "Check settings"
                    : "Test"}
              </>
            )}
          </Button>
        </div>
        {testState !== "idle" && (
          <div
            className={`mt-2.5 flex items-center gap-2 rounded-md border px-3 py-2 text-xs ${
              testState === "ok"
                ? "border-instrument-nominal/45 bg-instrument-nominal/[0.09]"
                : "border-destructive/45 bg-destructive/[0.06]"
            }`}
          >
            {testState === "ok" ? (
              <CircleCheckIcon className="size-3.5 shrink-0 text-instrument-nominal" />
            ) : (
              <TriangleAlertIcon className="size-3.5 shrink-0 text-destructive" />
            )}
            <span className="font-mono text-muted-foreground">{testMessage}</span>
          </div>
        )}
      </div>

      {!view.builtin && <EditConnector usedBy={view.usedBy} configJson={row?.configJson} />}
      {/* credential */}
      {view.mcpOauth && (
        <McpAccount
          profiles={view.usedByProfiles.map((p) => p.name)}
          id={view.defaultConnectionId}
          name={view.name}
        />
      )}
      {!view.builtin && row && JSON.parse(row.configJson).mcp?.transport === "http" && (
        <ManagedDiscovery
          missingCredential={
            !view.mcpOauth && view.credentialSource === "inject" && view.status !== "connected"
          }
          defaultId={view.defaultConnectionId}
          key={row.configJson}
          provider={view.provider}
          configJson={row.configJson}
        />
      )}
      <div className="rounded-lg border bg-card p-4">
        <div className="flex items-start gap-3">
          {view.credentialSource === "inject" ? (
            <LockIcon className="mt-0.5 size-4 text-instrument-nominal" />
          ) : (
            <ShieldCheckIcon className="mt-0.5 size-4 text-instrument-nominal" />
          )}
          <div className="flex-1">
            <div className="text-sm font-semibold">
              {view.credentialSource === "mint"
                ? "Minted per session"
                : view.credentialSource === "federated"
                  ? "Federated identity"
                  : view.credentialSource === "none"
                    ? view.mcpOauth
                      ? "MCP OAuth"
                      : "No credentials required"
                    : view.mcpOauth
                      ? "CLI authentication"
                      : "Organization credential"}
            </div>
            {view.credentialSource === "federated" ? (
              <div className="mt-1.5 flex flex-col gap-0.5 text-xs text-muted-foreground">
                <div>
                  Uses a short-lived identity token that this deployment signs. The provider
                  exchanges it for an access token. No secret is stored.
                </div>
                {injects.map((inj) => (
                  <div key={inj.header} className="font-mono">
                    header {inj.header}: {inj.template}
                  </div>
                ))}
              </div>
            ) : isMint ? (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {(mintKind?.fields ?? []).map((f) => (
                  <span
                    key={f.name}
                    className="inline-flex items-center gap-1.5 rounded-sm border bg-secondary px-2 py-0.5 font-mono text-xs"
                  >
                    <span className="text-muted-foreground">{f.label}</span>
                    <span>
                      {f.fieldKind === MintFieldKind.SEALED_SECRET
                        ? "•••• set"
                        : view.status === "connected"
                          ? "set"
                          : "—"}
                    </span>
                  </span>
                ))}
              </div>
            ) : (
              <div className="mt-1.5 flex flex-col gap-0.5 font-mono text-xs text-muted-foreground">
                {injects.map((inj) => (
                  <div key={inj.header}>
                    {inj.secretRef
                      ? `org secret · ${inj.secretRef} · `
                      : "OAuth token managed by the host · "}
                    header {inj.header}: {inj.template}
                  </div>
                ))}
                {brokeredOauth && (
                  <div className="mt-1.5 font-sans text-xs text-muted-foreground">
                    {view.status === "available"
                      ? "Connect to authorize access. The host stores the token after consent."
                      : "The host stores the token. Reconnect to authorize access again."}
                  </div>
                )}
              </div>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {actions.reconnect && view.status === "available" ? (
              <Button variant="outline" size="sm" onClick={() => setConnecting(true)}>
                {view.mcpOauth ? "Set up CLI" : "Connect"}
              </Button>
            ) : (
              actions.reconnect && (
                <Button variant="ghost" size="sm" onClick={reconnect}>
                  <RotateCcwIcon className="size-3.5" />
                  Reconnect
                </Button>
              )
            )}
            {actions.replace && (
              <Button variant="ghost" size="sm" onClick={() => setReplacing(true)}>
                <RotateCcwIcon className="size-3.5" />
                {view.status === "connected" ? "Replace" : "Add credential"}
              </Button>
            )}
          </div>
        </div>
      </div>

      {federated && (
        <OidcFederationSetupCard
          connectionId={view.defaultConnectionId}
          subjectScope={federated.subjectScope}
          profileId={testProfileId}
          onProfileIdChange={setTestProfileId}
        />
      )}

      {(cfg?.settings ?? []).length > 0 && (
        <ConnectorSettingsCard
          provider={view.provider}
          name={view.name}
          settings={cfg?.settings ?? []}
          stored={row?.settings ?? {}}
        />
      )}

      {/* powers */}
      <section className="flex flex-col gap-2.5">
        <h2 className="text-sm font-semibold">Powers · {view.capabilities.length}</h2>
        <div className="flex flex-col gap-1.5">
          {view.capabilities.map((cap) => (
            <div
              key={cap.action}
              className="flex items-center gap-2.5 rounded-md border bg-card px-3 py-2"
            >
              <span className="flex-1 text-sm">{humanizeAction(cap.action)}</span>
              {cap.asset && (
                <span className="inline-flex items-center gap-1 text-2xs text-muted-foreground">
                  <LayersIcon className="size-3" />
                  {cap.asset.replace(/_/g, " ")}
                </span>
              )}
              <code className="font-mono text-xs text-muted-foreground">
                {view.provider}:{cap.action}
              </code>
              <AccessTag access={cap.access} />
            </div>
          ))}
        </div>
      </section>

      {/* egress */}
      <section className="flex flex-col gap-2.5">
        <h2 className="text-sm font-semibold">Egress it can open</h2>
        <div className="flex flex-wrap gap-1.5">
          {view.hosts.map((h) => (
            <HostChip key={h} host={h} derived />
          ))}
        </div>
      </section>

      {/* in a session */}
      <section className="flex flex-col gap-2">
        <h2 className="text-sm font-semibold">In a session</h2>
        <p className="text-xs leading-relaxed text-muted-foreground">
          Every call this integration makes is tagged with its mark — in the run timeline, in audit,
          and on any asset it produces.
        </p>
        <div className="overflow-hidden rounded-lg border bg-card">
          {samples.map((e, i) => (
            <div
              key={i}
              className={`flex items-center gap-2.5 px-3 py-2.5 ${i > 0 ? "border-t" : ""}`}
            >
              <ProviderTile {...view.icon} name={view.name} size={20} />
              <span className="text-sm">{e.verb}</span>
              {e.ref && <code className="font-mono text-xs text-muted-foreground">{e.ref}</code>}
              <span className="flex-1" />
              {e.asset && (
                <span className="inline-flex items-center gap-1 text-2xs text-muted-foreground">
                  <LayersIcon className="size-3" />
                  {e.asset.replace(/_/g, " ")}
                </span>
              )}
              {e.external && (
                <span className="inline-flex items-center gap-1 text-xs text-primary">
                  <ExternalLinkIcon className="size-3" />
                  open
                </span>
              )}
              <AccessTag access={e.access} />
            </div>
          ))}
        </div>
      </section>

      {/* used by */}
      <section className="flex flex-col gap-2.5">
        <h2 className="text-sm font-semibold">
          Used by · {view.usedBy} profile{view.usedBy === 1 ? "" : "s"}
        </h2>
        {view.usedByProfiles.length === 0 ? (
          <EmptyState inline>No profile grants its powers yet.</EmptyState>
        ) : (
          <div className="flex flex-wrap gap-2">
            {view.usedByProfiles.map((p) => (
              <Button key={p.id} asChild variant="secondary" size="sm">
                <Link to="/settings/profiles/$id" params={{ id: p.id }}>
                  {p.name}
                  <ArrowUpRightIcon className="size-3 opacity-60" />
                </Link>
              </Button>
            ))}
          </div>
        )}
      </section>

      {/* danger zone (custom only) */}
      {!view.builtin && (
        <div className="border-t pt-4">
          {confirmRemove ? (
            <div className="flex items-center gap-3 rounded-lg border border-destructive/40 bg-destructive/5 p-3">
              <TriangleAlertIcon className="size-4 text-destructive" />
              <span className="flex-1 text-sm">
                {view.usedBy > 0
                  ? `${view.usedBy} profile(s) grant ${view.provider} powers — they'll stop unlocking on the next session.`
                  : federated
                    ? "Remove this integration?"
                    : "Remove this integration? The stored credential is kept."}
              </span>
              <Button variant="ghost" size="sm" onClick={() => setConfirmRemove(false)}>
                Cancel
              </Button>
              <Button variant="destructive" size="sm" onClick={remove} disabled={del.isPending}>
                Remove
              </Button>
            </div>
          ) : (
            <Button
              variant="ghost"
              size="sm"
              className="text-destructive"
              onClick={() => setConfirmRemove(true)}
            >
              <Trash2Icon className="size-3.5" />
              Remove integration
            </Button>
          )}
        </div>
      )}

      {connecting && (
        <ConnectSheet
          view={view}
          onClose={() => setConnecting(false)}
          onConnected={() => setConnecting(false)}
        />
      )}
      {replacing && (
        <ReplaceCredentialSheet
          view={view}
          onClose={() => setReplacing(false)}
          onReplaced={() => setReplacing(false)}
        />
      )}
    </div>
  );
}

interface SampleEvent {
  verb: string;
  ref?: string;
  asset?: string;
  external?: boolean;
  access: "read" | "write";
}

/**
 * The connector's `settings` facet on the manage page: the stored values with
 * an inline editor. Saving writes the whole map; the change reaches the next
 * session that starts (the policy and CLI env are compiled at launch).
 */
function ConnectorSettingsCard({
  provider,
  name,
  settings,
  stored,
}: {
  provider: string;
  name: string;
  settings: ParsedSetting[];
  stored: Record<string, string>;
}) {
  const save = useSetConnectorSettings();
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const values = Object.fromEntries(
    settings.map((s) => [s.name, settingValue(s, drafts, stored).trim()]),
  );
  const dirty = settings.some((s) => values[s.name] !== (stored[s.name] ?? s.default ?? ""));
  const complete = settingsValid(settings, (s) => values[s.name] ?? "");

  return (
    <div className="rounded-lg border bg-card p-4">
      <div className="flex items-start gap-3">
        <SlidersHorizontalIcon className="mt-0.5 size-4 text-instrument-nominal" />
        <div className="flex flex-1 flex-col gap-3">
          <div className="text-sm font-semibold">Instance</div>
          <ConnectorSettingsFields
            settings={settings}
            valueOf={(s) => settingValue(s, drafts, stored)}
            onChange={(settingName, v) => setDrafts((d) => ({ ...d, [settingName]: v }))}
          />
          <div className="flex items-center gap-3">
            <Button
              size="sm"
              disabled={!dirty || !complete || save.isPending}
              onClick={() =>
                save.mutate(
                  {
                    provider,
                    // An optional setting with no value is left out: the server
                    // refuses an empty value.
                    settings: Object.fromEntries(
                      Object.entries(values).filter(([, value]) => value !== ""),
                    ),
                  },
                  {
                    onSuccess: () => {
                      toast.success(`${name} settings saved`);
                      setDrafts({});
                    },
                    onError: (e) => toast.error(e instanceof Error ? e.message : String(e)),
                  },
                )
              }
            >
              {save.isPending ? "Saving…" : "Save"}
            </Button>
            <span className="text-xs text-muted-foreground">
              Applies to the next session that starts.
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}

/** Representative in-session events derived from the integration's powers. */
function sampleEvents(view: ConnectorView): SampleEvent[] {
  const out: SampleEvent[] = [];
  const writeAssets = view.capabilities.filter((c) => c.access === "write" && c.asset).slice(0, 2);
  writeAssets.forEach((c, i) =>
    out.push({
      verb: humanizeAction(c.action),
      ref: `#${1481 - i * 36}`,
      asset: c.asset,
      external: true,
      access: "write",
    }),
  );
  if (out.length < 3) {
    view.capabilities
      .filter((c) => c.access === "read")
      .slice(0, 3 - out.length)
      .forEach((c) => out.push({ verb: humanizeAction(c.action), access: "read" }));
  }
  if (out.length === 0 && view.capabilities[0]) {
    out.push({
      verb: humanizeAction(view.capabilities[0].action),
      access: view.capabilities[0].access,
    });
  }
  return out;
}
