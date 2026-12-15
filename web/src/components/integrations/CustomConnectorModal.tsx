/** Administrators can define HTTP and stdio servers or import a connector.
 * The orchestrator validates both inputs. Draft secrets stay outside the definition.
 */

import { memo, useCallback, useMemo, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { toast } from "sonner";
import {
  CornerDownRightIcon,
  ExternalLinkIcon,
  LockIcon,
  PlusIcon,
  UploadIcon,
  XIcon,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/empty-state";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Text } from "@/components/ui/text";
import {
  useDiscoverMcpTools,
  useUpsertConnector,
  useUploadConnectorLogo,
} from "@/hooks/useIntegrations";
import { useUploadSkill } from "@/hooks/useSkills";
import { usePutOrgSecret } from "@/hooks/useOrgSecrets";
import { accessOf, defaultIconMono, humanizeAction, powerAccess } from "@/lib/connectorModel";
import { ProviderTile } from "./ProviderTile";
import { AccessTag } from "./chips";
import { ConnectorJsonImport } from "./ConnectorJsonImport";
import { SecretField } from "./SecretField";

const CATEGORIES = [
  "Source control",
  "Observability",
  "Incident",
  "Communication",
  "Project tracking",
  "Security",
];
const PALETTE = [
  "#4c4a73",
  "#1f2328",
  "#632ca6",
  "#0052cc",
  "#06ac38",
  "#b8324f",
  "#c4622d",
  "#2a6f6f",
];

let nextOpId = 1;
interface OpRow {
  id: number;
  grant: string;
  /** REST (`method`/`path`) or GraphQL (`operation`/`field`) — ADR 0059. */
  kind: "rest" | "graphql";
  method: string;
  path: string;
  operation: string;
  field: string;
}
const newOp = (): OpRow => ({
  id: nextOpId++,
  grant: "",
  kind: "rest",
  method: "GET",
  path: "",
  operation: "mutation",
  field: "",
});

// ADR 0058: a connector may inject several headers, each backed by its own org
// secret (most APIs need one; some, e.g. Datadog, need DD-API-KEY + DD-APPLICATION-KEY).
let nextCredId = 1;
interface CredRow {
  id: number;
  header: string;
  template: string;
  secretRef: string;
  credVal: string;
}
const newCred = (): CredRow => ({
  id: nextCredId++,
  header: "Authorization",
  template: "Bearer {}",
  secretRef: "",
  credVal: "",
});
/** A safe default org-secret name from a header (`DD-API-KEY` → `dd-api-key`). */
const sanitizeRef = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

const splitList = (t: string) =>
  t
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);

/** Parse "KEY=value" lines into a dummyEnv map (blank lines skipped). */
const parseEnvLines = (t: string): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const line of t.split(/\r?\n/)) {
    const s = line.trim();
    const eq = s.indexOf("=");
    if (eq <= 0) continue;
    out[s.slice(0, eq).trim()] = s.slice(eq + 1).trim();
  }
  return out;
};
/** PATH command name from a bin path (`bin/mytool` → `mytool`). */
const basename = (p: string) => p.split("/").pop() ?? p;
/**
 * One credential-header row.
 *
 * Memoized, and this is load-bearing rather than decorative: the modal holds
 * every field of the form in one component, so without it a keystroke in ANY
 * field re-renders every credential and operation row. Measured at ~33 ms per
 * keystroke, with the operation list alone accounting for ~37% of it.
 *
 * For the bail-out to actually happen the props must be stable, which is why
 * `onPatch`/`onRemove` are `useCallback`'d over functional `setState` in the
 * parent rather than closed over the current row list.
 */
const CredentialRow = memo(function CredentialRow({
  cred: c,
  provider,
  canRemove,
  onPatch,
  onRemove,
}: {
  cred: CredRow;
  provider: string;
  canRemove: boolean;
  onPatch: (id: number, patch: Partial<CredRow>) => void;
  onRemove: (id: number) => void;
}) {
  return (
    <div className="relative grid grid-cols-2 gap-3 rounded-md border bg-card/40 p-3">
      <label className="flex flex-col gap-1.5">
        <Text variant="label">Header</Text>
        <Input
          className="font-mono"
          value={c.header}
          onChange={(e) => onPatch(c.id, { header: e.target.value })}
        />
      </label>
      <label className="flex flex-col gap-1.5">
        <Text variant="label">Template</Text>
        <Input
          className="font-mono"
          value={c.template}
          onChange={(e) => onPatch(c.id, { template: e.target.value })}
        />
      </label>
      <label className="flex flex-col gap-1.5">
        <Text variant="label">Org-secret name</Text>
        <Input
          className="font-mono"
          placeholder={`${provider}-token`}
          spellCheck={false}
          value={c.secretRef}
          onChange={(e) => onPatch(c.id, { secretRef: e.target.value })}
        />
      </label>
      <label className="flex flex-col gap-1.5">
        <Text variant="label">Credential value</Text>
        <SecretField
          value={c.credVal}
          onChange={(v) => onPatch(c.id, { credVal: v })}
          placeholder="•••••"
        />
      </label>
      {canRemove && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label="remove header"
          className="absolute right-1 top-1 size-7 p-0"
          onClick={() => onRemove(c.id)}
        >
          <XIcon className="size-3.5" />
        </Button>
      )}
    </div>
  );
});

/** One operation row. Memoized for the same reason as [`CredentialRow`]. */
const OperationRow = memo(function OperationRow({
  op: o,
  provider,
  onPatch,
  onRemove,
}: {
  op: OpRow;
  provider: string;
  onPatch: (id: number, patch: Partial<OpRow>) => void;
  onRemove: (id: number) => void;
}) {
  const g = o.grant.trim();
  const access = powerAccess(
    g,
    o.kind === "graphql" ? (o.operation === "query" ? "read" : "write") : accessOf(o.method),
  );
  return (
    <div className="flex flex-col gap-1.5">
      <div className="grid grid-cols-[1.4fr_5.5rem_1fr_2rem] items-center gap-2">
        <Input
          className="font-mono text-xs"
          placeholder="issues:read"
          aria-label="action slug"
          spellCheck={false}
          value={o.grant}
          onChange={(e) => onPatch(o.id, { grant: e.target.value.replace(/\s/g, "") })}
        />
        <Select value={o.kind} onValueChange={(v) => onPatch(o.id, { kind: v as OpRow["kind"] })}>
          <SelectTrigger className="text-xs" aria-label="operation kind">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="rest">REST</SelectItem>
            <SelectItem value="graphql">GraphQL</SelectItem>
          </SelectContent>
        </Select>
        {o.kind === "graphql" ? (
          <div className="grid grid-cols-[7rem_1fr] gap-2">
            <Select value={o.operation} onValueChange={(v) => onPatch(o.id, { operation: v })}>
              <SelectTrigger className="font-mono text-xs" aria-label="graphql operation">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="query">query</SelectItem>
                <SelectItem value="mutation">mutation</SelectItem>
                <SelectItem value="subscription">subscription</SelectItem>
              </SelectContent>
            </Select>
            <Input
              className="font-mono text-xs"
              placeholder="mergePullRequest"
              aria-label="graphql field"
              spellCheck={false}
              value={o.field}
              onChange={(e) => onPatch(o.id, { field: e.target.value.replace(/\s/g, "") })}
            />
          </div>
        ) : (
          <div className="grid grid-cols-[4.5rem_1fr] gap-2">
            <Input
              className="font-mono text-xs"
              placeholder="GET"
              aria-label="method"
              value={o.method}
              onChange={(e) => onPatch(o.id, { method: e.target.value.toUpperCase() })}
            />
            <Input
              className="font-mono text-xs"
              placeholder="/api/0/issues/*"
              aria-label="path"
              spellCheck={false}
              value={o.path}
              onChange={(e) => onPatch(o.id, { path: e.target.value })}
            />
          </div>
        )}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label="remove operation"
          onClick={() => onRemove(o.id)}
        >
          <XIcon className="size-3.5" />
        </Button>
      </div>
      {g && (
        <div className="flex flex-wrap items-center gap-2 pl-1 text-muted-foreground">
          <CornerDownRightIcon className="size-3 opacity-60" />
          <code className="rounded-sm border bg-secondary px-2 py-px font-mono text-xs">
            {provider}:{g}
          </code>
          <span className="text-xs">"{humanizeAction(g)}"</span>
          <AccessTag access={access} />
          {o.kind === "graphql"
            ? o.field && (
                <span className="text-xs">
                  · gate{" "}
                  <code className="font-mono">
                    {o.operation} {o.field}
                  </code>
                </span>
              )
            : o.path && (
                <span className="text-xs">
                  · gate{" "}
                  <code className="font-mono">
                    {(o.method || "GET").toUpperCase()} {o.path}
                  </code>
                </span>
              )}
        </div>
      )}
    </div>
  );
});

export function CustomConnectorModal({ onClose }: { onClose: () => void }) {
  const navigate = useNavigate();
  const upsert = useUpsertConnector();
  const putSecret = usePutOrgSecret();
  const uploadLogo = useUploadConnectorLogo();

  const discovery = useDiscoverMcpTools();
  const [transport, setTransport] = useState("");
  const [noAuth, setNoAuth] = useState(false);
  const [named, setNamed] = useState(false);
  const [issuer, setIssuer] = useState("");
  const [scopes, setScopes] = useState("");
  const [registration, setRegistration] = useState(false);
  const [endpoint, setEndpoint] = useState("/mcp");
  const [serverHost, setServerHost] = useState("");
  const [command, setCommand] = useState("");
  const [args, setArgs] = useState("");
  const [source, setSource] = useState("image");
  const [binary, setBinary] = useState<File | null>(null);
  const [dummy, setDummy] = useState("");
  const [serverEnv, setServerEnv] = useState("");
  const [wild, setWild] = useState(false);
  const [reviewed, setReviewed] = useState(false);
  const [tools, setTools] = useState<
    Array<{ name: string; grant: string; read: boolean; description: string }>
  >([]);
  const [name, setName] = useState("");
  const [category, setCategory] = useState(CATEGORIES[1]!);
  const [hosts, setHosts] = useState("");
  const [creds, setCreds] = useState<CredRow[]>([newCred()]);
  const [ops, setOps] = useState<OpRow[]>([newOp()]);
  // ADR 0059: the single path GraphQL ops POST to. Shown only when ≥1 GraphQL op.
  const [graphqlEndpoint, setGraphqlEndpoint] = useState("/graphql");
  const [mono, setMono] = useState("");
  const [color, setColor] = useState(PALETTE[0]!);
  const [logo, setLogo] = useState<File | null>(null);
  const [error, setError] = useState<string | null>(null);

  // ADR 0058 UB3: optional CLI facet. `uploaded` registers a mount_catalog bundle
  // (an admin-prepared archive + a declared bin) and references it; `bundled`
  // reuses a tool already in the shared integrations bundle.
  const uploadSkill = useUploadSkill();
  const [cliOn, setCliOn] = useState(false);
  const [cliSource, setCliSource] = useState<"uploaded" | "bundled">("uploaded");
  const [cliBins, setCliBins] = useState(""); // uploaded: archive paths (bin/tool); bundled: command names
  const [cliDoc, setCliDoc] = useState("");
  const [cliEnv, setCliEnv] = useState(""); // KEY=value lines
  const [cliFile, setCliFile] = useState<File | null>(null);
  const [cliBundle, setCliBundle] = useState("");

  const provider =
    name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, "") || "provider";
  const autoMono = defaultIconMono(name.trim() || "?");
  const monogram = (mono.trim() || autoMono).slice(0, 2).toUpperCase();
  const logoUrl = useMemo(() => (logo ? URL.createObjectURL(logo) : undefined), [logo]);
  const cliValid =
    !cliOn ||
    (splitList(cliBins).length > 0 &&
      cliDoc.trim().length > 0 &&
      (cliSource === "bundled" || cliFile !== null));
  // ADR 0059: any GraphQL op opens the `graphqlEndpoint` field + the GraphQL gate.
  const hasGraphql = ops.some((o) => o.grant.trim() && o.kind === "graphql");
  const oauth = transport === "http" && issuer.trim() !== "";
  const valid = Boolean(
    name.trim() &&
    (hosts.trim() || (noAuth && transport === "stdio")) &&
    (ops.some((o) => o.grant.trim()) ||
      (transport && tools.length) ||
      (transport === "http" && oauth)) &&
    (transport !== "http" || ((tools.length || oauth) && endpoint.startsWith("/"))) &&
    (transport !== "stdio" || (command.trim() && (source !== "uploaded" || binary))) &&
    (!transport ||
      !tools.length ||
      (reviewed &&
        tools.every((t) => t.grant.trim() && t.name.trim() && (wild || !t.name.includes("*"))))) &&
    // A GraphQL op needs a field; the server rejects an empty one anyway.
    ops.every((o) => !o.grant.trim() || o.kind !== "graphql" || o.field.trim()) &&
    (noAuth || creds.some((c) => c.header.trim())) &&
    cliValid,
  );
  const pending =
    discovery.isPending ||
    upsert.isPending ||
    putSecret.isPending ||
    uploadLogo.isPending ||
    uploadSkill.isPending;
  // Stable identities so the memoized rows above can actually bail out. They
  // use functional setState, so they never need to close over the current list.
  const patchCred = useCallback(
    (id: number, patch: Partial<CredRow>) =>
      setCreds((r) => r.map((c) => (c.id === id ? { ...c, ...patch } : c))),
    [],
  );
  const removeCred = useCallback((id: number) => setCreds((r) => r.filter((x) => x.id !== id)), []);
  const patchOp = useCallback(
    (id: number, patch: Partial<OpRow>) =>
      setOps((r) => r.map((x) => (x.id === id ? { ...x, ...patch } : x))),
    [],
  );
  // The last operation is not removable — the connector needs at least one.
  const removeOp = useCallback(
    (id: number) => setOps((r) => (r.length > 1 ? r.filter((x) => x.id !== id) : r)),
    [],
  );

  const single = creds.filter((c) => c.header.trim()).length === 1;
  const resolved = (noAuth ? [] : creds)
    .filter((c) => c.header.trim())
    .map((c) => ({
      ...c,
      ref:
        c.secretRef.trim() ||
        (single ? `${provider}-token` : `${provider}-${sanitizeRef(c.header)}`),
    }));
  const credential = noAuth
    ? { source: "none" }
    : {
        source: "inject",
        injects: resolved.map((c) => ({
          header: c.header.trim(),
          secretRef: c.ref,
          template: c.template,
        })),
      };
  const remote = {
    transport: "http",
    endpoint,
    host: serverHost || splitList(hosts)[0],
    ...(oauth
      ? {
          authorization: {
            issuer: issuer.trim(),
            scopes: scopes.split(/[ ,]+/).filter(Boolean),
            allowRegistration: registration,
          },
        }
      : {}),
  };
  const discover = async () => {
    setError(null);
    try {
      const config = {
        provider,
        protocol: "http",
        hosts: splitList(hosts),
        credential,
        mcp: remote,
        operations: [{ grants: ["tools:read"], match: { mcpTool: "discovery" } }],
      };
      const response = await discovery.mutateAsync({
        provider,
        configJson: JSON.stringify(config),
        draftValues: Object.fromEntries(resolved.map((c) => [c.ref, c.credVal])),
      });
      setTools((previous) => [
        ...previous,
        ...response.tools
          .filter((t) => !previous.some((p) => p.name === t.name))
          .map((t) => ({
            name: t.name,
            description: t.description,
            grant: t.readOnlyHint ? "tools:read" : "tools:write",
            read: t.readOnlyHint,
          })),
      ]);
      setReviewed(false);
    } catch {
      setError(
        "Discovery failed. Check the endpoint and enter draft credentials for every header.",
      );
    } finally {
      discovery.reset();
    }
  };

  const save = async () => {
    setError(null);
    // Each header gets its own org secret. A blank name defaults to
    // `${provider}-token` for a single header, else `${provider}-<header>`.
    const operations = ops
      .filter((o) => o.grant.trim())
      .map((o) => {
        const match: Record<string, string> = {};
        if (o.kind === "graphql") {
          // ADR 0059: a GraphQL match is { operation, field }.
          if (o.operation.trim()) match.operation = o.operation.trim();
          if (o.field.trim()) match.field = o.field.trim();
        } else {
          if (o.method.trim()) match.method = o.method.trim();
          if (o.path.trim()) match.path = o.path.trim();
        }
        return { grants: [o.grant.trim()], ...(Object.keys(match).length ? { match } : {}) };
      });
    try {
      // ADR 0058 UB3: register the uploaded binary bundle first (content-addressed,
      // fleet-staged), then reference it from the connector's cli facet.
      let cli: Record<string, unknown> | undefined;
      if (cliOn) {
        const binEntries = splitList(cliBins);
        const env = parseEnvLines(cliEnv);
        const envPart = Object.keys(env).length ? { dummyEnv: env } : {};
        if (cliSource === "uploaded") {
          const bundleName = cliBundle.trim() || `${provider}-cli`;
          const bytes = new Uint8Array(await cliFile!.arrayBuffer());
          await uploadSkill.mutateAsync({
            name: bundleName,
            description: `${name.trim()} CLI`,
            payloadTar: bytes,
            bins: binEntries,
          });
          cli = {
            bins: binEntries.map(basename),
            binSource: "uploaded",
            bundle: bundleName,
            ...envPart,
            doc: cliDoc.trim(),
          };
        } else {
          cli = { bins: binEntries, binSource: "bundled", ...envPart, doc: cliDoc.trim() };
        }
      }
      const bundle = provider + "-mcp";
      const basenameIfUploaded = source === "uploaded" ? basename(command) : command;
      if (transport === "stdio" && source === "uploaded" && binary) {
        await uploadSkill.mutateAsync({
          name: bundle,
          description: name + " MCP server",
          payloadTar: new Uint8Array(await binary.arrayBuffer()),
          bins: [command],
        });
      }
      const connector = {
        provider,
        protocol: "http",
        ...(oauth && named && !cliOn ? { connectionModel: "named" } : {}),
        display: { name: name.trim(), category, icon: { mono: monogram, color } },
        credential,
        ...(transport === "http"
          ? { mcp: remote }
          : transport === "stdio"
            ? {
                mcp: {
                  transport,
                  command: basenameIfUploaded,
                  args: args ? args.split("\n") : [],
                  binSource: source,
                  ...(source === "uploaded" ? { bundle } : {}),
                  env: parseEnvLines(serverEnv),
                  dummyEnv: parseEnvLines(dummy),
                },
              }
            : {}),
        hosts: splitList(hosts),
        ...(hasGraphql ? { graphqlEndpoint: graphqlEndpoint.trim() || "/graphql" } : {}),
        operations: [
          ...operations,
          ...(transport
            ? tools.map((tool) => ({
                grants: [tool.grant.trim()],
                match: { mcpTool: tool.name, access: tool.read ? "read" : "write" },
              }))
            : []),
        ],
        ...(cli ? { cli } : {}),
      };
      await upsert.mutateAsync({ configJson: JSON.stringify(connector) });
      for (const c of resolved) {
        if (c.credVal.trim()) await putSecret.mutateAsync({ name: c.ref, value: c.credVal });
      }
      if (logo) {
        const data = new Uint8Array(await logo.arrayBuffer());
        await uploadLogo.mutateAsync({ provider, data, mediaType: logo.type });
      }
      toast.success(`${name.trim()} added`);
      onClose();
      void navigate({ to: "/settings/integrations/$provider", params: { provider } });
    } catch (e) {
      setError(String(e));
    }
  };

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Custom connector</DialogTitle>
          <DialogDescription>Map each power to API calls or MCP tools.</DialogDescription>
        </DialogHeader>

        <Tabs defaultValue="form" className="gap-4">
          <TabsList>
            <TabsTrigger value="form">Form</TabsTrigger>
            <TabsTrigger value="json">Import JSON</TabsTrigger>
          </TabsList>
          <TabsContent value="json">
            <ConnectorJsonImport onClose={onClose} />
          </TabsContent>
          <TabsContent value="form">
            <div className="flex flex-col gap-4">
              <div className="grid grid-cols-2 gap-3">
                <label className="flex flex-col gap-1.5">
                  <Text variant="label">Provider</Text>
                  <Input
                    className="font-mono"
                    placeholder="sentry"
                    spellCheck={false}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                  />
                </label>
                <label className="flex flex-col gap-1.5">
                  <Text variant="label">Category</Text>
                  <Select value={category} onValueChange={setCategory}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {CATEGORIES.map((c) => (
                        <SelectItem key={c} value={c}>
                          {c}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </label>
              </div>

              {/* identity */}
              <div className="flex flex-col gap-2">
                <Text variant="label">Icon</Text>
                <div className="flex items-center gap-4 rounded-md border bg-card p-3">
                  <ProviderTile
                    mono={monogram}
                    color={color}
                    {...(logoUrl ? { logo: logoUrl } : {})}
                    size={46}
                  />
                  <div className="flex min-w-0 flex-1 flex-col gap-2">
                    <div className="flex items-center gap-2">
                      <Input
                        className="w-16 text-center font-mono"
                        placeholder={autoMono}
                        maxLength={2}
                        value={mono}
                        onChange={(e) => setMono(e.target.value.slice(0, 2))}
                      />
                      <div className="flex flex-wrap gap-1.5">
                        {PALETTE.map((sw) => (
                          <button
                            key={sw}
                            type="button"
                            aria-label={`color ${sw}`}
                            onClick={() => setColor(sw)}
                            className="size-5 rounded-sm ring-offset-1"
                            style={{
                              background: sw,
                              outline: color === sw ? "2px solid var(--ring)" : "none",
                            }}
                          />
                        ))}
                      </div>
                    </div>
                    <div className="flex items-center gap-3">
                      <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-primary">
                        <UploadIcon className="size-3.5" />
                        {logo ? "Replace logo" : "Upload logo"}
                        <input
                          type="file"
                          accept="image/svg+xml,image/png"
                          className="hidden"
                          onChange={(e) => setLogo(e.target.files?.[0] ?? null)}
                        />
                      </label>
                      {logo && (
                        <button
                          type="button"
                          onClick={() => setLogo(null)}
                          className="inline-flex items-center gap-1 text-xs text-muted-foreground"
                        >
                          <XIcon className="size-3" />
                          Remove
                        </button>
                      )}
                      <span className="text-2xs text-muted-foreground">
                        SVG or square PNG · falls back to the monogram
                      </span>
                    </div>
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-2.5 rounded-md border bg-secondary p-3">
                <LockIcon className="size-4 shrink-0 text-instrument-nominal" />
                <span className="text-xs leading-relaxed text-muted-foreground">
                  <strong className="text-foreground">Brokered credential.</strong> The token is
                  sealed as an org secret and substituted into the request at the egress proxy — it
                  never enters the sandbox. Platform-minted providers (like GitHub) are built-in and
                  can't be added here.
                </span>
              </div>

              <label className="flex flex-col gap-1.5">
                <Text variant="label">Hosts (egress)</Text>
                <Input
                  className="font-mono"
                  placeholder="sentry.io, *.sentry.io"
                  spellCheck={false}
                  value={hosts}
                  onChange={(e) => {
                    setHosts(e.target.value);
                    setReviewed(false);
                  }}
                />
              </label>

              <label className="flex gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={noAuth}
                  onChange={(e) => setNoAuth(e.target.checked)}
                />{" "}
                No static headers
              </label>
              {!noAuth && (
                <div className="flex flex-col gap-2">
                  <h3 className="text-sm font-semibold">Credential header(s)</h3>
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    Each header is injected at the egress proxy from its own org secret. Most APIs
                    need one; some (e.g. Datadog) need several.
                  </p>
                  {creds.map((c) => (
                    <CredentialRow
                      key={c.id}
                      cred={c}
                      provider={provider}
                      canRemove={creds.length > 1}
                      onPatch={patchCred}
                      onRemove={removeCred}
                    />
                  ))}
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="self-start"
                    onClick={() => setCreds((r) => [...r, newCred()])}
                  >
                    <PlusIcon className="size-3.5" />
                    Header
                  </Button>
                </div>
              )}
              <section className="flex flex-col gap-3 rounded-lg border p-3 text-sm">
                <label className="flex items-center justify-between">
                  MCP server
                  <select
                    className="rounded border bg-background p-1"
                    value={transport}
                    onChange={(e) => {
                      setTransport(e.target.value);
                      setReviewed(false);
                    }}
                  >
                    <option value="">Off</option>
                    <option value="http">Streamable HTTP</option>
                    <option value="stdio">Local stdio</option>
                  </select>
                </label>
                {transport === "http" && (
                  <>
                    <label>
                      Server host
                      <Input
                        placeholder={splitList(hosts)[0] || "mcp.example.com"}
                        value={serverHost}
                        onChange={(e) => {
                          setServerHost(e.target.value);
                          setReviewed(false);
                        }}
                      />
                    </label>
                    <label>
                      Endpoint
                      <Input
                        value={endpoint}
                        onChange={(e) => {
                          setEndpoint(e.target.value);
                          setReviewed(false);
                        }}
                      />
                    </label>
                    <label className="grid gap-1 text-sm">
                      MCP OAuth issuer (optional)
                      <Input
                        value={issuer}
                        placeholder="https://auth.example.com"
                        onChange={(e) => {
                          setIssuer(e.target.value);
                          setReviewed(false);
                          if (e.target.value) setNoAuth(true);
                        }}
                      />
                    </label>
                    {oauth && (
                      <>
                        <label className="grid gap-1 text-sm">
                          Scopes
                          <Input
                            value={scopes}
                            onChange={(e) => setScopes(e.target.value)}
                            placeholder="read write"
                          />
                        </label>
                        <label className="flex gap-2 text-sm">
                          <input
                            type="checkbox"
                            checked={registration}
                            onChange={(e) => setRegistration(e.target.checked)}
                          />
                          Allow public client registration at this issuer
                        </label>
                        {!cliOn && (
                          <label className="flex gap-2 text-sm">
                            <input
                              type="checkbox"
                              checked={named}
                              onChange={(e) => setNamed(e.target.checked)}
                            />{" "}
                            Use named connections for separate accounts
                          </label>
                        )}
                        <p className="text-sm text-muted-foreground">
                          Save the server and connect an account before discovery.
                        </p>
                      </>
                    )}
                    <Button
                      type="button"
                      variant="outline"
                      disabled={pending || !hosts.trim() || !name.trim() || oauth}
                      onClick={discover}
                    >
                      {discovery.isPending ? "Discovering…" : "Discover tools"}
                    </Button>
                  </>
                )}
                {transport === "stdio" && (
                  <>
                    <label>
                      Binary source{" "}
                      <select
                        className="rounded border bg-background p-1"
                        value={source}
                        onChange={(e) => setSource(e.target.value)}
                      >
                        <option value="image">Image</option>
                        <option value="bundled">Integrations bundle</option>
                        <option value="uploaded">Upload</option>
                      </select>
                    </label>
                    {source === "uploaded" && (
                      <label>
                        Binary archive
                        <Input
                          type="file"
                          onChange={(e) => setBinary(e.target.files?.[0] ?? null)}
                        />
                      </label>
                    )}
                    <label>
                      {source === "uploaded" ? "Archive path" : "Command"}
                      <Input value={command} onChange={(e) => setCommand(e.target.value)} />
                    </label>
                    <label>
                      Arguments, one per line
                      <textarea
                        className="block w-full rounded border p-2"
                        value={args}
                        onChange={(e) => setArgs(e.target.value)}
                      />
                    </label>
                    <label>
                      Non-secret settings, one KEY=value per line
                      <textarea
                        className="block w-full rounded border p-2"
                        value={serverEnv}
                        onChange={(e) => setServerEnv(e.target.value)}
                      />
                    </label>
                    <label>
                      Placeholder environment, one KEY=value per line
                      <textarea
                        className="block w-full rounded border p-2"
                        value={dummy}
                        onChange={(e) => setDummy(e.target.value)}
                      />
                    </label>
                  </>
                )}
                {transport && (
                  <>
                    {tools.map((tool, index) => {
                      const patch = (change: Partial<typeof tool>) => {
                        setTools((all) =>
                          all.map((t, i) => (i === index ? { ...t, ...change } : t)),
                        );
                        setReviewed(false);
                      };
                      return (
                        <div key={index} className="space-y-1">
                          <div className="flex gap-2">
                            <Input
                              aria-label="Tool name"
                              placeholder="Tool name"
                              value={tool.name}
                              onChange={(e) => patch({ name: e.target.value })}
                            />
                            <Input
                              aria-label="Power"
                              placeholder="Power"
                              value={tool.grant}
                              onChange={(e) => patch({ grant: e.target.value })}
                            />
                            <select
                              className="rounded border bg-background"
                              aria-label="Access"
                              value={tool.read ? "read" : "write"}
                              onChange={(e) => patch({ read: e.target.value === "read" })}
                            >
                              <option value="read">Read</option>
                              <option value="write">Write</option>
                            </select>
                            <Button
                              type="button"
                              size="icon"
                              variant="ghost"
                              aria-label="Remove tool"
                              onClick={() => {
                                setTools((all) => all.filter((_, i) => index !== i));
                                setReviewed(false);
                              }}
                            >
                              <XIcon />
                            </Button>
                          </div>
                          <p className="text-xs text-muted-foreground">{tool.description}</p>
                        </div>
                      );
                    })}
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => {
                        setTools((all) => [
                          ...all,
                          { name: "", grant: "tools:write", read: false, description: "" },
                        ]);
                        setReviewed(false);
                      }}
                    >
                      Add MCP tool
                    </Button>
                    {tools.some((t) => t.name.includes("*")) && (
                      <label>
                        <input
                          type="checkbox"
                          checked={wild}
                          onChange={(e) => setWild(e.target.checked)}
                        />{" "}
                        Allow wildcards, including future matching tools
                      </label>
                    )}
                    {!!tools.length && (
                      <label>
                        <input
                          type="checkbox"
                          checked={reviewed}
                          onChange={(e) => setReviewed(e.target.checked)}
                        />{" "}
                        I reviewed the tool names, powers and access levels
                      </label>
                    )}
                  </>
                )}
              </section>
              {/* operations */}
              <div className="flex flex-col gap-2">
                <h3 className="text-sm font-semibold">Operations</h3>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  The <strong>action slug</strong> is the capability a profile grants. For{" "}
                  <strong>REST</strong> the <strong>method + path</strong> are the proxy's gate (the
                  path is a glob — <code className="font-mono">*</code> matches any characters); for{" "}
                  <strong>GraphQL</strong> the <strong>operation + field</strong> are matched
                  against the request body, so the same power can cover both surfaces. Read/write
                  and the label are derived for display — not stored.
                </p>
                {hasGraphql && (
                  <div className="grid grid-cols-[1.4fr_1fr] items-center gap-2">
                    <span className="text-xs text-muted-foreground">GraphQL endpoint</span>
                    <Input
                      className="font-mono text-xs"
                      placeholder="/graphql"
                      aria-label="graphql endpoint"
                      spellCheck={false}
                      value={graphqlEndpoint}
                      onChange={(e) => setGraphqlEndpoint(e.target.value)}
                    />
                  </div>
                )}
                {ops.map((o) => (
                  <OperationRow
                    key={o.id}
                    op={o}
                    provider={provider}
                    onPatch={patchOp}
                    onRemove={removeOp}
                  />
                ))}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="self-start"
                  onClick={() => setOps((r) => [...r, newOp()])}
                >
                  <PlusIcon className="size-3.5" />
                  Operation
                </Button>
              </div>

              {/* CLI tool (ADR 0058 uploaded-binary arm) */}
              <div className="flex flex-col gap-2">
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    className="size-3.5"
                    checked={cliOn}
                    onChange={(e) => setCliOn(e.target.checked)}
                  />
                  <Text variant="label">Drive a CLI (optional)</Text>
                </label>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  Give the agent a command-line tool for this integration. Auth is brokered — the
                  CLI runs with a harmless placeholder; the proxy injects the real credential on the
                  hosts above. The binary is staged read-only into sessions that grant a power.
                </p>
                {cliOn && (
                  <div className="flex flex-col gap-3 rounded-md border p-3">
                    <div className="grid grid-cols-2 gap-3">
                      <label className="flex flex-col gap-1.5">
                        <Text variant="label">Binary source</Text>
                        <Select
                          value={cliSource}
                          onValueChange={(v) => setCliSource(v as "uploaded" | "bundled")}
                        >
                          <SelectTrigger>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="uploaded">Upload a binary bundle</SelectItem>
                            <SelectItem value="bundled">Reuse a built-in tool</SelectItem>
                          </SelectContent>
                        </Select>
                      </label>
                      <label className="flex flex-col gap-1.5">
                        <Text variant="label">
                          {cliSource === "uploaded"
                            ? "Binary path(s) in the archive"
                            : "Command name(s)"}
                        </Text>
                        <Input
                          className="font-mono text-xs"
                          spellCheck={false}
                          placeholder={cliSource === "uploaded" ? "bin/mytool" : "gh"}
                          value={cliBins}
                          onChange={(e) => setCliBins(e.target.value)}
                        />
                      </label>
                    </div>
                    {cliSource === "uploaded" && (
                      <>
                        <div className="grid grid-cols-2 gap-3">
                          <label className="flex flex-col gap-1.5">
                            <Text variant="label">Bundle name</Text>
                            <Input
                              className="font-mono text-xs"
                              spellCheck={false}
                              placeholder={`${provider}-cli`}
                              value={cliBundle}
                              onChange={(e) => setCliBundle(e.target.value)}
                            />
                          </label>
                          <label className="flex flex-col gap-1.5">
                            <Text variant="label">Archive (.tar / .tar.gz / .zip)</Text>
                            <input
                              type="file"
                              accept=".tar,.gz,.tgz,.zip"
                              className="text-xs file:mr-2 file:rounded file:border file:bg-secondary file:px-2 file:py-1"
                              onChange={(e) => setCliFile(e.target.files?.[0] ?? null)}
                            />
                          </label>
                        </div>
                        <p className="text-xs leading-relaxed text-muted-foreground">
                          The archive must contain your executable at the path(s) above plus a
                          top-level <code className="font-mono">SKILL.md</code> describing the tool.
                          It's content-addressed and staged fleet-wide; the binary runs against the
                          base image's libc (statically-linked is safest).
                        </p>
                      </>
                    )}
                    <label className="flex flex-col gap-1.5">
                      <Text variant="label">Placeholder env (KEY=value per line)</Text>
                      <textarea
                        className="min-h-[3rem] rounded-md border bg-transparent px-3 py-2 font-mono text-xs"
                        placeholder="GH_TOKEN=x-engrams-managed"
                        spellCheck={false}
                        value={cliEnv}
                        onChange={(e) => setCliEnv(e.target.value)}
                      />
                    </label>
                    <label className="flex flex-col gap-1.5">
                      <Text variant="label">How-to (shown to the agent)</Text>
                      <textarea
                        className="min-h-[4rem] rounded-md border bg-transparent px-3 py-2 text-xs"
                        placeholder="Use `mytool` to query… Authentication is automatic — do NOT log in."
                        value={cliDoc}
                        onChange={(e) => setCliDoc(e.target.value)}
                      />
                    </label>
                  </div>
                )}
              </div>

              {/* appears-as */}
              <div className="flex flex-col gap-2">
                <h3 className="text-sm font-semibold">Appears as</h3>
                <div className="flex flex-wrap items-center gap-4 rounded-md border border-dashed p-3">
                  <span className="inline-flex items-center gap-2">
                    <ProviderTile
                      mono={monogram}
                      color={color}
                      {...(logoUrl ? { logo: logoUrl } : {})}
                      size={28}
                    />
                    <span className="text-sm font-semibold">{name.trim() || "Provider"}</span>
                  </span>
                  <span className="h-5 w-px bg-border" />
                  <span className="inline-flex items-center gap-2 text-sm">
                    <ProviderTile
                      mono={monogram}
                      color={color}
                      {...(logoUrl ? { logo: logoUrl } : {})}
                      size={18}
                    />
                    <span>Created issue</span>
                    <code className="font-mono text-xs text-muted-foreground">#1481</code>
                    <ExternalLinkIcon className="size-3 text-muted-foreground" />
                  </span>
                </div>
                <span className="text-xs leading-relaxed text-muted-foreground">
                  This mark follows the integration everywhere — the catalog, profile powers, the
                  session policy, and in-session events.
                </span>
              </div>
              {error && (
                <EmptyState tone="error" inline>
                  {error}
                </EmptyState>
              )}
            </div>

            <DialogFooter className="mt-2">
              <Button type="button" variant="ghost" onClick={onClose} disabled={pending}>
                Cancel
              </Button>
              <Button type="button" onClick={save} disabled={!valid || pending}>
                {pending ? "Adding…" : "Add connector"}
              </Button>
            </DialogFooter>
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
