/**
 * ConnectionSetupPage — the setup of one named connection: the values its
 * identity provider needs, the setup files the connector supplies (a shell
 * script and Terraform), its settings, and the test and enable controls.
 * A connection that still uses the older issuer URL gets the action that
 * moves it to the current one.
 */

import { useState } from "react";
import { Link, useParams } from "@tanstack/react-router";
import { toast } from "sonner";
import {
  CheckCircle2Icon,
  ChevronLeftIcon,
  CircleIcon,
  CopyIcon,
  DownloadIcon,
  ShieldCheckIcon,
  TerminalIcon,
  TriangleAlertIcon,
} from "lucide-react";

import { CodeBlock } from "@/components/CodeBlock";
import { EmptyState } from "@/components/empty-state";
import { SkeletonRows } from "@/components/skeleton-rows";
import { StatusDot } from "@/components/status-dot";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  useConnectionSetup,
  useConnectors,
  useIntegrationConnections,
  useUpdateConnection,
} from "@/hooks/useIntegrations";
import {
  connectionSettingValues,
  parseConnectorConfig,
  splitHosts,
  type ParsedSetting,
} from "@/lib/connectorModel";
import { errorMessage } from "@/lib/errors";
import type { IntegrationConnection } from "@/gen/engram/app/v1/integration_pb";
import {
  ConnectionTestEnableControls,
  type ConnectionControlResult,
} from "./ConnectionTestEnableControls";
import { ConnectionFormDialog, EditConnectionDialog } from "./ConnectionFormDialog";
import { connectionStatusLabel } from "./NamedConnectionsPanel";
import { OidcFederationSetupCard } from "./OidcFederationSetupCard";
import { ProviderTile } from "./ProviderTile";
import { useConnectorViews } from "./useConnectorViews";

export function ConnectionSetupPage() {
  const { provider, connectionId } = useParams({ strict: false }) as {
    provider?: string;
    connectionId?: string;
  };
  if (provider === "mcp")
    return (
      <div className="mx-auto max-w-3xl">
        <Button asChild variant="ghost">
          <Link to="/settings/integrations">Manage external MCP connections</Link>
        </Button>
      </div>
    );
  return <ConnectionSetupWorkspace provider={provider ?? ""} connectionId={connectionId ?? ""} />;
}

export function ConnectionSetupWorkspace({
  provider,
  connectionId,
}: {
  provider: string;
  connectionId: string;
}) {
  const connections = useIntegrationConnections();
  const conns = useConnectors();
  const { views, isLoading: viewsLoading } = useConnectorViews();
  const [profileId, setProfileId] = useState("");
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [editing, setEditing] = useState(false);

  const view = views.find((entry) => entry.provider === provider);
  const row = conns.data?.connectors.find((entry) => entry.provider === provider);
  const config = row ? parseConnectorConfig(row.configJson, provider) : undefined;
  const subjectScope = config?.federated?.subjectScope ?? "connection";
  const setup = useConnectionSetup(connectionId, subjectScope === "profile" ? profileId : "");
  const connection = connections.data?.connections.find((entry) => entry.id === connectionId);

  if (connections.isLoading || conns.isLoading || viewsLoading) {
    return <SkeletonRows rows={3} />;
  }
  if (!connection || connection.provider !== provider || !view) {
    return (
      <div className="mx-auto max-w-3xl">
        <BackToConnector provider={provider} name={view?.name ?? "Integrations"} />
        <EmptyState className="mt-4">Connection not found.</EmptyState>
      </div>
    );
  }

  const settings = config?.settings ?? [];
  const tested = Boolean(connection.testedAt) || testResult?.ok === true;
  const enabled = connection.enabled;

  const onControlResult = (result: ConnectionControlResult) => {
    if (result.kind === "test") {
      setTestResult({ ok: result.ok, message: result.message });
      if (result.ok) toast.success("Connection verified");
      return;
    }
    if (!result.ok) {
      toast.error(result.message);
      return;
    }
    toast.success(result.enabled ? "Connection enabled" : "Connection disabled");
  };
  const onConfigChanged = (message: string) => {
    setTestResult(null);
    toast.success(message);
  };

  return (
    <main className="mx-auto flex w-full max-w-[96rem] flex-col gap-5">
      <BackToConnector provider={provider} name={view.name} />

      <header className="flex flex-wrap items-start justify-between gap-4 border-b pb-5">
        <div className="flex min-w-0 items-start gap-3">
          <ProviderTile {...view.icon} name={view.name} size={40} />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-2xl font-semibold">Set up {connection.displayName}</h1>
              <span className="inline-flex items-center gap-1.5 text-xs">
                <StatusDot tone={enabled ? "nominal" : "muted"} size={6} />
                {connectionStatusLabel(connection, tested)}
              </span>
            </div>
            <p className="mt-1 text-sm text-muted-foreground">
              Configure your identity provider to trust this connection, then test and enable it.
            </p>
          </div>
        </div>
      </header>

      <div className="grid min-w-0 gap-5 lg:grid-cols-[18rem_minmax(0,1fr)]">
        <aside className="space-y-4">
          <section className="rounded-lg border bg-card p-4">
            <h2 className="text-xs font-semibold text-muted-foreground">Progress</h2>
            <ol className="mt-4 space-y-4">
              <ProgressStep complete title="Connection created" detail={connection.alias} />
              <ProgressStep
                complete={tested}
                active={!tested}
                title="Configure the identity provider"
                detail="Use the values and the setup files on this page"
              />
              <ProgressStep
                complete={enabled}
                active={tested && !enabled}
                title="Test and enable"
                detail={enabled ? "Ready for profiles" : "Run the test"}
              />
            </ol>
          </section>

          <section className="rounded-lg border bg-card p-4">
            <div className="flex items-center justify-between gap-3">
              <h2 className="text-xs font-semibold text-muted-foreground">Settings</h2>
              <Button variant="ghost" size="sm" onClick={() => setEditing(true)}>
                Edit
              </Button>
            </div>
            <SettingValues settings={settings} connection={connection} />
          </section>
        </aside>

        <div className="flex min-w-0 flex-col gap-5">
          {!connection.genericOidcIssuer && (
            <IssuerMoveCard
              connection={connection}
              settings={settings}
              currentIssuer={setup.data?.currentIssuer}
              onMoved={() => onConfigChanged("Connection moved. Test it, then enable it.")}
            />
          )}

          <OidcFederationSetupCard
            connectionId={connection.id}
            subjectScope={subjectScope}
            profileId={profileId}
            onProfileIdChange={setProfileId}
          />

          {setup.data && (setup.data.terraform || setup.data.script) && (
            <SetupFiles
              alias={connection.alias}
              terraform={setup.data.terraform}
              script={setup.data.script}
            />
          )}

          <section className="min-w-0 overflow-hidden rounded-lg border bg-card">
            <div className="flex flex-wrap items-center justify-between gap-3 bg-muted/20 px-5 py-4">
              <div>
                <p className="text-sm font-medium">Verify the configuration</p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  The test signs an identity token and gets a credential from your identity
                  provider.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <ConnectionTestEnableControls
                  // An update makes the connection untested: a passed test no longer counts.
                  key={connection.updatedAt}
                  connection={connection}
                  testDisabled={!setup.data}
                  profileId={subjectScope === "profile" ? profileId : ""}
                  onResult={onControlResult}
                />
              </div>
            </div>
            {testResult && (
              <div
                className={`flex items-start gap-2 border-t px-5 py-3 text-sm ${
                  testResult.ok
                    ? "bg-instrument-nominal/[0.07]"
                    : "bg-destructive/[0.06] text-destructive"
                }`}
              >
                {testResult.ok ? (
                  <ShieldCheckIcon className="mt-0.5 size-4 shrink-0 text-instrument-nominal" />
                ) : (
                  <TriangleAlertIcon className="mt-0.5 size-4 shrink-0" />
                )}
                <span>{testResult.message}</span>
              </div>
            )}
          </section>
        </div>
      </div>

      <EditConnectionDialog
        connection={connection}
        settings={settings}
        open={editing}
        onOpenChange={setEditing}
        onSaved={() => onConfigChanged("Connection saved. Test it before you enable it.")}
      />
    </main>
  );
}

function BackToConnector({ provider, name }: { provider: string; name: string }) {
  return (
    <Button asChild variant="ghost" size="sm" className="-ml-2 w-fit text-muted-foreground">
      <Link to="/settings/integrations/$provider" params={{ provider }}>
        <ChevronLeftIcon className="size-4" /> {name}
      </Link>
    </Button>
  );
}

function SettingValues({
  settings,
  connection,
}: {
  settings: ParsedSetting[];
  connection: IntegrationConnection;
}) {
  const values = connectionSettingValues(connection.configJson);
  return (
    <dl className="mt-3 space-y-3 text-xs">
      {settings.map((setting) => {
        const value = values[setting.name] ?? setting.default ?? "";
        const hosts = setting.kind === "hosts" ? splitHosts(value) : [];
        return (
          <div key={setting.name}>
            <dt className="text-muted-foreground">{setting.label}</dt>
            {setting.kind === "hosts" ? (
              <dd className="mt-2 flex flex-wrap gap-1.5">
                {hosts.map((host) => (
                  <span key={host} className="rounded border px-1.5 py-1 font-mono text-2xs">
                    {host}
                  </span>
                ))}
                {hosts.length === 0 && <span className="text-muted-foreground">Not set</span>}
              </dd>
            ) : (
              <dd className="mt-1 font-mono break-all">
                {value || <span className="font-sans text-muted-foreground">Not set</span>}
              </dd>
            )}
          </div>
        );
      })}
    </dl>
  );
}

/**
 * The move from the older issuer URL to the deployment's current one. The
 * request also carries the settings, so the administrator can name a new
 * identity provider in the same step.
 */
function IssuerMoveCard({
  connection,
  settings,
  currentIssuer,
  onMoved,
}: {
  connection: IntegrationConnection;
  settings: ParsedSetting[];
  /** The issuer URL after the move. Absent while the setup values load. */
  currentIssuer: string | undefined;
  onMoved: () => void;
}) {
  const update = useUpdateConnection();
  const [confirming, setConfirming] = useState(false);
  const close = (open: boolean) => {
    if (!open) update.reset();
    setConfirming(open);
  };

  return (
    <section className="rounded-lg border border-instrument-caution/40 bg-instrument-caution/[0.06] p-4">
      <div className="flex items-start gap-3">
        <TriangleAlertIcon className="mt-0.5 size-4 shrink-0 text-instrument-caution-ink" />
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <h2 className="text-sm font-semibold">This connection uses an older issuer URL</h2>
          <p className="text-xs leading-relaxed text-muted-foreground">
            Its identity tokens use an issuer URL that only older connections use. Move it to the
            current issuer URL of this deployment. First add an identity provider in your cloud
            account that trusts the current issuer URL. Give it the same audience rule, attribute
            mapping, and condition as the identity provider this connection uses now.
          </p>
          {currentIssuer && (
            <p className="text-xs text-muted-foreground">
              Current issuer URL: <code className="font-mono break-all">{currentIssuer}</code>
            </p>
          )}
          <Button size="sm" variant="outline" className="w-fit" onClick={() => setConfirming(true)}>
            Move to the current issuer
          </Button>
        </div>
      </div>

      <ConnectionFormDialog
        open={confirming}
        onOpenChange={close}
        title="Move to the current issuer"
        description="Read these points before you move the connection."
        settings={settings}
        connection={connection}
        notice={<IssuerMoveNotice currentIssuer={currentIssuer} />}
        submitLabel="Move connection"
        pending={update.isPending}
        error={update.error}
        onSubmit={(values) =>
          update.mutate(
            { id: connection.id, ...values, useGenericIssuer: true },
            {
              onSuccess: () => {
                close(false);
                onMoved();
              },
            },
          )
        }
      />
    </section>
  );
}

function IssuerMoveNotice({ currentIssuer }: { currentIssuer: string | undefined }) {
  return (
    <ul className="list-disc space-y-1.5 rounded-md border border-instrument-caution/30 bg-instrument-caution/[0.07] py-3 pr-3 pl-7 text-xs leading-relaxed text-muted-foreground">
      <li>
        After the move, the connection sends identity tokens with a new issuer URL
        {currentIssuer ? (
          <>
            : <code className="font-mono break-all">{currentIssuer}</code>
          </>
        ) : (
          "."
        )}
      </li>
      <li>
        Your cloud account must have an identity provider that trusts the new issuer URL. Add a new
        identity provider before the move, and put its name in the settings above. Do not change the
        identity provider that running sessions use.
      </li>
      <li>Sessions that are already running keep the old issuer.</li>
      <li>
        The connection becomes disabled. It must pass its test again before you can enable it.
      </li>
      <li className="font-medium text-foreground">You cannot undo this change.</li>
    </ul>
  );
}

function ProgressStep({
  complete = false,
  active = false,
  title,
  detail,
}: {
  complete?: boolean;
  active?: boolean;
  title: string;
  detail: string;
}) {
  return (
    <li className="flex items-start gap-3">
      {complete ? (
        <CheckCircle2Icon className="mt-0.5 size-4 shrink-0 text-instrument-nominal" />
      ) : (
        <CircleIcon
          className={`mt-0.5 size-4 shrink-0 ${active ? "text-primary" : "text-muted-foreground/50"}`}
        />
      )}
      <div>
        <p className={`text-sm font-medium ${active ? "text-foreground" : ""}`}>{title}</p>
        <p className="mt-0.5 text-xs text-muted-foreground">{detail}</p>
      </div>
    </li>
  );
}

/** The setup files of the connector, one tab each. Shiki loads itself lazily,
 * so CodeBlock costs nothing until a file renders. */
function SetupFiles({
  alias,
  terraform,
  script,
}: {
  alias: string;
  terraform: string;
  script: string;
}) {
  return (
    <section className="min-w-0 overflow-hidden rounded-lg border bg-card">
      <div className="border-b px-5 py-4">
        <h2 className="text-sm font-semibold">Setup files</h2>
        <p className="mt-1 text-xs text-muted-foreground">
          Choose the format that matches how you manage your infrastructure.
        </p>
      </div>
      <Tabs defaultValue={terraform ? "terraform" : "script"} className="min-w-0 gap-0">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b px-5 py-2">
          <TabsList variant="line">
            {terraform && <TabsTrigger value="terraform">Terraform</TabsTrigger>}
            {script && (
              <TabsTrigger value="script">
                <TerminalIcon className="size-3.5" /> Shell script
              </TabsTrigger>
            )}
          </TabsList>
        </div>
        {terraform && (
          <TabsContent value="terraform" className="min-w-0 p-5">
            <SetupCode
              label="Terraform configuration"
              filename={`${alias}.tf`}
              language="terraform"
              value={terraform}
            />
          </TabsContent>
        )}
        {script && (
          <TabsContent value="script" className="min-w-0 p-5">
            <SetupCode
              label="Shell script"
              filename={`${alias}.sh`}
              language="shellscript"
              value={script}
            />
          </TabsContent>
        )}
      </Tabs>
    </section>
  );
}

function SetupCode({
  label,
  filename,
  language,
  value,
}: {
  label: string;
  filename: string;
  language: "terraform" | "shellscript";
  value: string;
}) {
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
    } catch (error) {
      toast.error(errorMessage(error));
      return;
    }
    toast.success(`${label} copied`);
  };

  const download = () => {
    const url = URL.createObjectURL(new Blob([value], { type: "text/plain;charset=utf-8" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="min-w-0">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="text-sm font-medium">{label}</p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Review the file in your infrastructure repository before you apply it.
          </p>
        </div>
        <div className="flex items-center gap-1">
          <Button
            variant="ghost"
            size="sm"
            aria-label={`Copy ${label}`}
            onClick={() => void copy()}
          >
            <CopyIcon className="size-3.5" /> Copy
          </Button>
          <Button variant="ghost" size="sm" onClick={download}>
            <DownloadIcon className="size-3.5" /> Download
          </Button>
        </div>
      </div>
      <pre className="max-h-[min(62vh,44rem)] min-h-72 w-full overflow-auto rounded-md border bg-muted/30 p-4 font-mono text-xs leading-6 whitespace-pre-wrap break-words">
        <CodeBlock code={value} language={language} />
      </pre>
    </div>
  );
}
