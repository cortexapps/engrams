import { errorMessage } from "@/lib/errors";
import { Arguments, Variables, variableIssue, type Variable } from "./StdioFields";
import { editableConnector } from "./editableConnector";
import { EndpointMatch, RemoteSetup, parseEndpoint } from "./RemoteSetup";
import { discoveryError, ToolReview, type Tool } from "./ToolReview";
import { ClientRegistration, emptyClient, registrationConfig } from "./ClientRegistration";
/** Administrators can define HTTP and stdio servers or import a connector.
 * The orchestrator validates both inputs. Draft secrets stay outside the definition.
 */

import { memo, useCallback, useMemo, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { toast } from "sonner";
import { ExternalLinkIcon, PlusIcon, UploadIcon, XIcon } from "lucide-react";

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
import { defaultIconMono } from "@/lib/connectorModel";
import { ProviderTile } from "./ProviderTile";
import {
  OperationsEditor,
  PowerPreview,
  newOp,
  fromOperation,
  serialize,
  type OpRow,
} from "./OperationsEditor";
import { ConnectorJsonImport } from "./ConnectorJsonImport";
import { SecretField } from "./SecretField";

const CATEGORIES = [
  "Source control",
  "Observability",
  "Incident",
  "Communication",
  "Project tracking",
  "Security",
  "Other",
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

export function CustomConnectorModal({
  onClose,
  initialJson,
}: {
  onClose: () => void;
  initialJson?: string;
}) {
  const initial = useMemo(
    () => (initialJson ? editableConnector(initialJson) : undefined),
    [initialJson],
  );
  const mcp = initial?.mcp;
  const authorization = mcp?.authorization;
  const existingHost = mcp?.transport === "http" ? (mcp.host ?? initial?.hosts[0]) : undefined;
  const advanced = !!initialJson && !initial;
  const existingCli = initial?.cli;
  const navigate = useNavigate();
  const upsert = useUpsertConnector();
  const putSecret = usePutOrgSecret();
  const uploadLogo = useUploadConnectorLogo();

  const discovery = useDiscoverMcpTools();

  const [transport, setTransport] = useState<string>(mcp?.transport ?? "");
  const [auth, setAuth] = useState<string>(
    authorization ? "oauth" : initial?.credential.source === "none" ? "none" : "headers",
  );
  const noAuth = auth !== "headers";
  const oauth = auth === "oauth";
  const [named, setNamed] = useState(initial?.connectionModel === "named");
  const [issuer, setIssuer] = useState<string>(authorization?.issuer ?? "");
  const [scopes, setScopes] = useState<string[]>(authorization?.scopes ?? []);
  const [client, setClient] = useState({
    ...emptyClient,
    registeredId: authorization?.clientId ?? "",
    registration: authorization?.allowRegistration ?? false,
    clientMethod: authorization?.authentication?.method ?? "",
    clientSecretRef: authorization?.authentication?.secretRef ?? "",
    tokenEndpoint: authorization?.authentication?.tokenEndpoint ?? "",
    signingKeyId: authorization?.authentication?.keyId ?? "",
  });
  const [url, setUrl] = useState(existingHost ? "https://" + existingHost + mcp?.endpoint : "");
  const parsed = transport === "http" ? parseEndpoint(url) : undefined;
  const [candidates, setCandidates] = useState<Tool[]>();
  const [command, setCommand] = useState<string>(mcp?.command ?? "");
  const [args, setArgs] = useState<string[]>(mcp?.args ?? []);
  const [source, setSource] = useState<string>(mcp?.binSource ?? "image");
  const [binary, setBinary] = useState<File | null>(null);
  const envLines = (env?: Record<string, string>) =>
    Object.entries(env ?? {})
      .map(([k, v]) => k + "=" + v)
      .join("\n");
  const [dummy, setDummy] = useState<Variable[]>(Object.entries(mcp?.dummyEnv ?? {}));
  const [serverEnv, setServerEnv] = useState<Variable[]>(Object.entries(mcp?.env ?? {}));
  const [wild, setWild] = useState(false);
  const [reviewed, setReviewed] = useState(false);
  const [name, setName] = useState<string>(initial?.display?.name ?? initial?.provider ?? "");
  const [category, setCategory] = useState<string>(initial?.display?.category ?? "Other");
  const [hosts, setHosts] = useState<string>(
    initial?.hosts.filter((h: string) => h !== existingHost).join(", ") ?? "",
  );
  const allHosts = [...new Set([...(parsed ? [parsed.host] : []), ...splitList(hosts)])];
  const [creds, setCreds] = useState<CredRow[]>(
    () =>
      initial?.credential.injects?.map((c) => ({
        ...newCred(),
        ...c,
        template: c.template ?? "{}",
      })) ?? [newCred()],
  );
  const [ops, updateOps] = useState<OpRow[]>(
    () => initial?.operations.map(fromOperation) ?? [newOp()],
  );
  const setOps = useCallback((next: Parameters<typeof updateOps>[0]) => {
    setReviewed(false);
    setWild(false);
    updateOps(next);
  }, []);
  const tools = ops.filter((o) => o.kind === "tool");
  const [graphqlEndpoint, setGraphqlEndpoint] = useState<string>(
    initial?.graphqlEndpoint ?? "/graphql",
  );
  const [mono, setMono] = useState<string>(initial?.display?.icon?.mono ?? "");
  const [color, setColor] = useState<string>(initial?.display?.icon?.color ?? PALETTE[0]!);
  const [logo, setLogo] = useState<File | null>(null);
  const [error, setError] = useState<string | null>(null);

  // ADR 0058 UB3: optional CLI facet. `uploaded` registers a mount_catalog bundle
  // (an admin-prepared archive + a declared bin) and references it; `bundled`
  // reuses a tool already in the shared integrations bundle.
  const uploadSkill = useUploadSkill();
  const [cliOn, setCliOn] = useState(!!existingCli);
  const [cliSource, setCliSource] = useState<"uploaded" | "bundled">(
    existingCli?.binSource ?? "uploaded",
  );
  const [cliBins, setCliBins] = useState(existingCli?.bins.join(", ") ?? ""); // uploaded: archive paths (bin/tool); bundled: command names
  const [cliDoc, setCliDoc] = useState(existingCli?.doc ?? "");
  const [cliEnv, setCliEnv] = useState(envLines(existingCli?.dummyEnv)); // KEY=value lines
  const [cliFile, setCliFile] = useState<File | null>(null);
  const [cliBundle, setCliBundle] = useState(existingCli?.bundle ?? "");

  const provider =
    initial?.provider ||
    name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, "") ||
    "provider";
  const autoMono = defaultIconMono(name.trim() || "?");
  const monogram = (mono.trim() || autoMono).slice(0, 2).toUpperCase();
  const logoUrl = useMemo(() => (logo ? URL.createObjectURL(logo) : undefined), [logo]);
  const cliValid =
    !cliOn ||
    (splitList(cliBins).length > 0 &&
      cliDoc.trim().length > 0 &&
      (cliSource === "bundled" ||
        cliFile !== null ||
        (!!existingCli?.bundle &&
          cliBundle === existingCli.bundle &&
          cliBins === existingCli.bins.join(", "))));
  // ADR 0059: any GraphQL op opens the `graphqlEndpoint` field + the GraphQL gate.
  const hasGraphql = ops.some((o) => o.grant.trim() && o.kind === "graphql");

  const wildcard = tools.some((o) => o.tool.includes("*"));
  function validationIssue() {
    if (transport === "stdio") {
      const issue = variableIssue([...serverEnv, ...dummy]);
      if (issue) return issue;
    }
    if (initial && (initial.connectionModel === "named") !== (oauth && named && !cliOn))
      return "Keep the original connection model when editing this provider.";
    if (!name.trim()) return "Enter a provider name.";
    if (transport === "http" && !parsed)
      return "Enter the full HTTPS server URL without credentials, wildcards or fragments.";
    if (
      oauth &&
      (!issuer.startsWith("https://") ||
        scopes.length > 50 ||
        scopes.some((s) => !/^[\x21\x23-\x5b\x5d-\x7e]{1,200}$/.test(s)))
    )
      return "Check the HTTPS issuer and requested scopes.";
    if (
      oauth &&
      client.registeredId &&
      client.clientMethod &&
      (!client.clientSecretRef || !client.tokenEndpoint)
    )
      return "Choose a client secret and enter the token endpoint.";
    if (!allHosts.length && !(noAuth && transport === "stdio")) return "Add an API host.";
    if (!noAuth && !creds.some((c) => c.header.trim())) return "Add a credential header.";
    if (
      transport === "stdio" &&
      (!command.trim() || (source === "uploaded" && !binary && !mcp?.bundle))
    )
      return "Enter a command and provide the server binary.";
    if (transport === "stdio" && !noAuth && !ops.some((o) => o.kind !== "tool"))
      return "Add an outbound API operation for the local server.";
    if (!ops.length && !oauth) {
      if (transport === "stdio") return "Add an MCP tool and enter its exact name.";
      if (transport === "http" && candidates)
        return candidates.length
          ? "Select tools and add them to the integration, or add a tool manually."
          : "No tools found. Add a tool manually or check the server URL.";
      return transport === "http" ? "Add an MCP tool or discover tools." : "Add an operation.";
    }
    if (transport === "http" && ops.length && !tools.length)
      return "Add an MCP tool for this HTTP server.";
    if (!transport && tools.length) return "Remove MCP tools or choose an MCP server.";
    if (
      ops.some(
        (o) =>
          !o.grant.trim() ||
          (o.kind === "graphql" && !o.field.trim()) ||
          (o.kind === "rest" && (!o.method.trim() || !o.path.trim())),
      )
    )
      return "Complete each power and its operation or remove the row.";
    if (
      tools.some(
        (o) =>
          !o.tool || /[\s\p{Cc}]/u.test(o.tool) || new TextEncoder().encode(o.tool).length > 128,
      )
    )
      return "Use tool names up to 128 bytes without spaces or control characters.";
    if (wildcard && !wild) return "Confirm wildcard access.";
    if (tools.length && !reviewed) return "Review the selected tools and powers.";
    if (!cliValid) return "Complete the CLI binary and instructions.";
    return "";
  }
  const issue = validationIssue();
  const valid = !issue;
  const pending =
    discovery.isPending ||
    upsert.isPending ||
    putSecret.isPending ||
    uploadLogo.isPending ||
    uploadSkill.isPending;
  // Stable identities so the memoized rows above can actually bail out. They
  // use functional setState, so they never need to close over the current list.
  const patchCred = useCallback((id: number, patch: Partial<CredRow>) => {
    setCandidates(undefined);
    setCreds((r) => r.map((c) => (c.id === id ? { ...c, ...patch } : c)));
  }, []);
  const removeCred = useCallback((id: number) => setCreds((r) => r.filter((x) => x.id !== id)), []);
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
    ...parsed,
    ...(oauth
      ? {
          authorization: {
            issuer: issuer.trim(),
            scopes,
            ...registrationConfig(client),
          },
        }
      : {}),
  };
  const discoveryIssue = !parsed
    ? "Enter a valid HTTPS server URL."
    : !name.trim()
      ? "Enter a provider name."
      : !noAuth && (!resolved.length || resolved.some((c) => !c.credVal.trim()))
        ? "Enter a draft value for each header. To use saved credentials, discover from the saved integration."
        : "";
  const discover = async () => {
    setCandidates(undefined);
    setError(null);
    try {
      const config = {
        provider,
        protocol: "http",
        hosts: allHosts,
        credential,
        mcp: remote,
        operations: [{ grants: ["tools:read"], match: { mcpTool: "discovery" } }],
      };
      const response = await discovery.mutateAsync({
        provider,
        configJson: JSON.stringify(config),
        draftValues: Object.fromEntries(resolved.map((c) => [c.ref, c.credVal])),
      });
      setCandidates(response.tools);
    } catch (e) {
      setError(discoveryError(e));
    } finally {
      discovery.reset();
    }
  };

  const save = async () => {
    setError(null);
    if (!valid || pending) return;
    const operations = serialize(ops);
    try {
      // ADR 0058 UB3: register the uploaded binary bundle first (content-addressed,
      // fleet-staged), then reference it from the integration's cli facet.
      let cli: Record<string, unknown> | undefined;
      if (cliOn) {
        const binEntries = splitList(cliBins);
        const env = parseEnvLines(cliEnv);
        const envPart = Object.keys(env).length ? { dummyEnv: env } : {};
        if (cliSource === "uploaded") {
          const bundleName = cliBundle.trim() || `${provider}-cli`;
          if (cliFile) {
            const bytes = new Uint8Array(await cliFile.arrayBuffer());
            await uploadSkill.mutateAsync({
              name: bundleName,
              description: `${name.trim()} CLI`,
              payloadTar: bytes,
              bins: binEntries,
            });
          }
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
      const bundle = mcp?.bundle ?? provider + "-mcp";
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
        display: {
          ...initial?.display,
          name: name.trim(),
          category,
          icon: { mono: monogram, color },
        },
        credential,
        ...(transport === "http"
          ? { mcp: remote }
          : transport === "stdio"
            ? {
                mcp: {
                  transport,
                  command: basenameIfUploaded,
                  args,
                  binSource: source,
                  ...(source === "uploaded" ? { bundle } : {}),
                  env: Object.fromEntries(serverEnv),
                  dummyEnv: Object.fromEntries(dummy),
                },
              }
            : {}),
        hosts: allHosts,
        ...(hasGraphql ? { graphqlEndpoint: graphqlEndpoint.trim() || "/graphql" } : {}),
        operations,
        ...(cli ? { cli } : {}),
      };
      await upsert.mutateAsync({
        expectedConfigJson: initialJson,
        configJson: JSON.stringify(connector),
      });
      for (const c of resolved) {
        if (c.credVal.trim()) await putSecret.mutateAsync({ name: c.ref, value: c.credVal });
      }
      if (logo) {
        const data = new Uint8Array(await logo.arrayBuffer());
        await uploadLogo.mutateAsync({ provider, data, mediaType: logo.type });
      }
      toast.success(name.trim() + (initial ? " updated" : " added"));
      onClose();
      void navigate({ to: "/settings/integrations/$provider", params: { provider } });
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{initialJson ? "Edit integration" : "Custom integration"}</DialogTitle>
          <DialogDescription>
            {advanced
              ? "This integration uses advanced fields. Edit the full JSON definition to preserve them."
              : "Map each power to API calls or MCP tools."}
          </DialogDescription>
        </DialogHeader>

        <Tabs defaultValue={advanced ? "json" : "form"} className="gap-4">
          <TabsList>
            <TabsTrigger disabled={!!advanced} value="form">
              Form
            </TabsTrigger>
            <TabsTrigger value="json">JSON</TabsTrigger>
          </TabsList>
          <TabsContent value="json">
            <ConnectorJsonImport initialJson={initialJson} onClose={onClose} />
          </TabsContent>
          <TabsContent value="form">
            <div className="flex flex-col gap-4">
              <label>
                Integration type{" "}
                <select
                  className="rounded border p-2"
                  value={transport}
                  disabled={pending}
                  onChange={(e) => {
                    if (
                      e.target.value &&
                      ops.length === 1 &&
                      ops[0]?.kind === "rest" &&
                      !ops[0].grant &&
                      !ops[0].path
                    )
                      setOps([]);
                    setTransport(e.target.value);
                    setWild(false);
                    setCandidates(undefined);
                    setReviewed(false);
                    if (oauth) setAuth("headers");
                  }}
                >
                  <option value="">REST or GraphQL</option>
                  <option value="http">Remote MCP (Streamable HTTP)</option>
                  <option value="stdio">Local MCP (stdio)</option>
                </select>
              </label>
              {transport === "http" && (
                <label>
                  Server URL
                  <Input
                    aria-label="Server URL"
                    placeholder="https://mcp.example.com/mcp"
                    disabled={pending}
                    value={url}
                    onChange={(e) => {
                      setUrl(e.target.value);
                      setCandidates(undefined);
                      setIssuer("");
                      setClient(emptyClient);
                      setScopes([]);
                      setReviewed(false);
                    }}
                  />
                  {parsed && (
                    <small>
                      Allow HTTPS to {parsed.host} at {parsed.endpoint}
                    </small>
                  )}
                </label>
              )}
              {parsed && <EndpointMatch url={url} exclude={initial?.provider} />}
              <div className="grid grid-cols-2 gap-3">
                <label className="flex flex-col gap-1.5">
                  <Text variant="label">{initial ? "Display name" : "Provider"}</Text>
                  {initial && <code>{initial.provider}</code>}
                  <Input
                    className="font-mono"
                    placeholder="sentry"
                    spellCheck={false}
                    value={name}
                    onChange={(e) => {
                      setError(null);
                      setName(e.target.value);
                    }}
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
              <label className="flex flex-col gap-1.5">
                <Text variant="label">
                  {transport === "http" ? "Additional API hosts (optional)" : "API hosts"}
                </Text>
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

              <label>
                Authentication{" "}
                <select
                  disabled={pending}
                  value={auth}
                  onChange={(e) => {
                    setAuth(e.target.value);
                    setReviewed(false);
                    setCandidates(undefined);
                  }}
                >
                  <option value="headers">API key or token headers</option>
                  <option value="none">No credentials</option>
                  {transport === "http" && <option value="oauth">MCP OAuth</option>}
                </select>
              </label>
              {!noAuth && (
                <div className="flex flex-col gap-2">
                  <h3 className="text-sm font-semibold">Credential headers</h3>
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    The host inserts each header from an organization secret. Use{" "}
                    <code>{"{}"}</code> as the placeholder. Leave a value empty to keep the saved
                    secret.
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
              <section className="flex flex-col gap-3 rounded-lg border p-3 text-sm empty:hidden">
                {transport === "http" &&
                  (oauth ? (
                    <>
                      <RemoteSetup
                        key={url}
                        endpoint={url}
                        issuer={issuer}
                        setIssuer={(value) => {
                          if (issuer !== value) {
                            setClient(emptyClient);
                            setReviewed(false);
                          }
                          setIssuer(value);
                        }}
                        scopes={scopes}
                        setScopes={setScopes}
                      />
                      <ClientRegistration value={client} onChange={setClient} />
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
                        Save the server, approve the OAuth destinations, then connect a personal or
                        organization account to discover tools.
                      </p>
                    </>
                  ) : (
                    <>
                      {discoveryIssue && <p>{discoveryIssue}</p>}
                      <Button
                        type="button"
                        variant="outline"
                        disabled={pending || !!discoveryIssue}
                        onClick={discover}
                      >
                        {discovery.isPending ? "Listing tools…" : "Discover tools"}
                      </Button>
                      {candidates?.length === 0 && (
                        <p role="status">The server returned no tools for this account.</p>
                      )}
                      {candidates && candidates.length > 0 && (
                        <ToolReview
                          key={JSON.stringify(serialize(ops))}
                          tools={candidates}
                          operations={serialize(ops)}
                          busy={pending}
                          onAdd={(added) => {
                            setOps((rows) => [...rows, ...added.map(fromOperation)]);
                            setCandidates(undefined);
                          }}
                        />
                      )}
                    </>
                  ))}
                {transport === "stdio" && (
                  <>
                    <label>
                      Executable source{" "}
                      <select
                        className="rounded border bg-background p-1"
                        value={source}
                        onChange={(e) => setSource(e.target.value)}
                      >
                        <option value="image">Preinstalled in sandbox image</option>

                        <option value="uploaded">Upload executable archive</option>
                      </select>
                    </label>
                    <p className="text-sm">
                      The server runs inside each session’s sandbox.{" "}
                      {source === "image"
                        ? "Choose a command on the image’s PATH or enter its absolute path."
                        : "Upload a Linux executable for the sandbox architecture and enter its path inside the archive."}
                    </p>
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
                    <Arguments args={args} change={setArgs} />
                    <Variables rows={serverEnv} change={setServerEnv} />
                    <Variables placeholder rows={dummy} change={setDummy} />
                  </>
                )}
              </section>
              <div className="grid gap-2">
                <h3 className="font-semibold">Operations</h3>
                <p className="text-sm">
                  Give related operations the same power to grant them together. An asterisk matches
                  any sequence of characters.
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
                      onChange={(e) => {
                        setReviewed(false);
                        setGraphqlEndpoint(e.target.value);
                      }}
                    />
                  </div>
                )}
                <OperationsEditor
                  ops={ops}
                  setOps={setOps}
                  provider={provider}
                  transport={transport}
                />
              </div>
              {ops.length > 0 && (
                <section className="grid gap-2 rounded border p-3 text-sm">
                  <PowerPreview ops={ops} />
                  {wildcard && (
                    <label>
                      <input
                        type="checkbox"
                        checked={wild}
                        onChange={(e) => setWild(e.target.checked)}
                      />{" "}
                      Allow matching tools, including future tools
                    </label>
                  )}
                  {!!tools.length && (
                    <label>
                      <input
                        type="checkbox"
                        checked={reviewed}
                        onChange={(e) => setReviewed(e.target.checked)}
                      />{" "}
                      I reviewed these tools and powers
                    </label>
                  )}
                </section>
              )}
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
                  Give the agent a command-line tool for this integration. The host adds credentials
                  to authorized requests. Sessions with access receive a read-only copy of the
                  executable.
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
                            <SelectItem value="uploaded">Upload executable archive</SelectItem>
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
                            <Text variant="label">Archive name</Text>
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

            {issue && (
              <p role="status" className="text-sm">
                {issue}
              </p>
            )}
            <DialogFooter className="mt-2">
              <Button type="button" variant="ghost" onClick={onClose} disabled={pending}>
                Cancel
              </Button>
              <Button type="button" onClick={save} disabled={!valid || pending}>
                {pending
                  ? "Saving…"
                  : initialJson
                    ? "Save changes"
                    : oauth && !ops.length
                      ? "Save and continue"
                      : "Add integration"}
              </Button>
            </DialogFooter>
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}

export function EditConnector({ configJson, usedBy }: { configJson?: string; usedBy: number }) {
  const [open, setOpen] = useState(false);
  if (!configJson) return null;
  return (
    <div>
      <Button variant="outline" onClick={() => setOpen(true)}>
        Edit integration
      </Button>
      <p className="text-sm">
        Changes can affect {usedBy} profiles. Changes to OAuth settings can require new consent.
      </p>
      {open && (
        <CustomConnectorModal
          key={configJson}
          initialJson={configJson}
          onClose={() => setOpen(false)}
        />
      )}
    </div>
  );
}
