import { useState } from "react";
import { ExternalLink, KeyRound, RefreshCw, Route, Search } from "lucide-react";

import { PageHeading } from "../page-heading";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { usePutOrgSecret } from "@/hooks/useOrgSecrets";
import {
  useModelRouters,
  useInvalidateRouter,
  useRefreshRouterModels,
  useRouterModels,
  useUpdateRouterModelPolicy,
} from "@/hooks/useModelRouters";
import type { ModelRouter, RouterModel } from "@/gen/engram/app/v1/model_router_pb";
import { EmptyState } from "@/components/empty-state";
import { SkeletonRows } from "@/components/skeleton-rows";

export function ModelRoutersPanel() {
  const { data, isLoading, error } = useModelRouters();
  const routers = data?.routers ?? [];
  return (
    <div className="space-y-6">
      <PageHeading title="Model routers" count={routers.length || undefined} />
      {error && (
        <EmptyState tone="error">Could not load model routers — {String(error)}</EmptyState>
      )}
      {isLoading ? (
        <SkeletonRows rows={3} />
      ) : (
        routers.map((router) => <RouterCard key={router.id} router={router} />)
      )}
      <p className="max-w-3xl text-xs text-muted-foreground">
        Routers supply models independently of the agent harness. A harness can use a routed model
        when both sides share a protocol.
      </p>
    </div>
  );
}

function RouterCard({ router }: { router: ModelRouter }) {
  const [search, setSearch] = useState("");
  const { data, isLoading, error } = useRouterModels(router.id, search);
  const refresh = useRefreshRouterModels(router.id, search);
  const update = useUpdateRouterModelPolicy(router.id, search);
  const invalidate = useInvalidateRouter(router.id, search);
  const models = data?.models ?? [];
  const { capabilities } = router;
  const setup =
    capabilities === undefined
      ? { case: "apiKeySecret", value: router.credentialSecret }
      : capabilities.setup;
  const keyName =
    setup.case === "apiKeySecret" && setup.value && setup.value === setup.value.trim()
      ? setup.value
      : undefined;
  const setupUrl = setup.case === "setupUrl" ? httpsUrl(setup.value) : undefined;
  const status = router.credentialConfigured
    ? "connected"
    : keyName
      ? "key required"
      : "not configured";

  return (
    <Card className="overflow-hidden">
      <CardContent className="p-0">
        <div className="border-b bg-[linear-gradient(110deg,var(--muted),transparent_72%)] p-5">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <div className="flex items-center gap-2">
                <Route className="size-4" aria-hidden="true" />
                <h2 className="text-base font-semibold">{router.label}</h2>
                <Badge variant={router.credentialConfigured ? "secondary" : "destructive"}>
                  {status}
                </Badge>
              </div>
              <p className="mt-1 text-sm text-muted-foreground">{router.description}</p>
            </div>
            <Button
              variant="outline"
              size="sm"
              disabled={refresh.isPending || !router.credentialConfigured}
              onClick={() => refresh.mutate({ routerId: router.id })}
            >
              <RefreshCw className={refresh.isPending ? "animate-spin" : ""} />
              Refresh catalog
            </Button>
          </div>

          <div className="mt-4 grid grid-cols-1 gap-3 lg:grid-cols-[minmax(0,1fr)_auto]">
            {keyName && (
              <KeyForm
                key={keyName}
                name={keyName}
                label={router.label}
                configured={router.credentialConfigured}
                invalidate={invalidate}
              />
            )}
            {setupUrl && (
              <a
                className="inline-flex items-center gap-2 text-sm underline"
                href={setupUrl}
                target="_blank"
                rel="noreferrer"
              >
                Set up {router.label}
                <ExternalLink className="size-3" />
              </a>
            )}
            {(router.protocols.length > 0 || router.egressHosts.length > 0) && (
              <div className="flex flex-wrap items-center gap-1 rounded-md border bg-background/80 px-3 py-2 text-xs">
                {router.protocols.map((protocol, index) => (
                  <span key={protocol} className="contents">
                    {index > 0 && <span className="text-muted-foreground">+</span>}
                    <Badge variant="outline" className="font-mono font-normal">
                      {protocol}
                    </Badge>
                  </span>
                ))}
                {router.protocols.length > 0 && router.egressHosts.length > 0 && (
                  <span className="mx-1 text-muted-foreground">→</span>
                )}
                <span className="wrap-anywhere font-mono">{router.egressHosts.join(", ")}</span>
              </div>
            )}
          </div>

          <div className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-xs text-muted-foreground">
            {capabilities?.operations.map((operation) => {
              const label = operationLabels.get(operation);
              return (
                label && (
                  <Badge key={operation} variant="outline">
                    {label}
                  </Badge>
                )
              );
            })}
            <span>{router.availableModelCount.toLocaleString()} available</span>
            <span>{router.enabledModelCount.toLocaleString()} enabled</span>
            <span>{router.modelCount.toLocaleString()} cached</span>
            <span>
              Last refresh:{" "}
              {router.lastSuccessfulSyncAt
                ? new Date(router.lastSuccessfulSyncAt).toLocaleString()
                : "never"}
            </span>
          </div>
          {router.lastSyncError && (
            <EmptyState tone="error" inline className="mt-2">
              Last refresh failed: {router.lastSyncError}
            </EmptyState>
          )}
          {refresh.error && (
            <EmptyState tone="error" inline className="mt-2">
              {String(refresh.error)}
            </EmptyState>
          )}
        </div>

        <div className="p-4">
          <div className="relative mb-3 max-w-lg">
            <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search model, author, or slug"
              className="pl-9"
            />
          </div>
          {error ? (
            <EmptyState tone="error" inline>
              Could not load models — {String(error)}
            </EmptyState>
          ) : isLoading ? (
            <SkeletonRows
              rows={3}
              columns={["minmax(18rem,1fr)", "10rem", "6rem", "8rem", "5rem", "9rem"]}
            />
          ) : (
            <ModelTable
              routerLabel={router.label}
              models={models}
              busy={update.isPending}
              onPolicy={(model, enabled, userEnabled) =>
                update.mutate({ routerId: router.id, modelId: model.id, enabled, userEnabled })
              }
            />
          )}
        </div>
      </CardContent>
    </Card>
  );
}

const operationLabels = new Map([
  ["session", "Sessions"],
  ["generate_text", "Text generation"],
  ["decide", "Decisions"],
]);

function httpsUrl(value: string): string | undefined {
  const url = URL.parse(value);
  if (url?.protocol === "https:" && !url.username && !url.password) return url.href;
}

function KeyForm({
  name,
  label,
  configured,
  invalidate,
}: {
  name: string;
  label: string;
  configured: boolean;
  invalidate: () => Promise<void>;
}) {
  const putSecret = usePutOrgSecret();
  const [secret, setSecret] = useState("");
  const [error, setError] = useState("");
  const saveSecret = async () => {
    setError("");
    try {
      await putSecret.mutateAsync({ name, value: secret });
      setSecret("");
      await invalidate();
    } catch (cause) {
      setError(String(cause));
    }
  };
  return (
    <div>
      <div className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-2 rounded-md border bg-background/80 p-2 sm:flex">
        <KeyRound className="ml-1 size-4 text-muted-foreground" />
        <Input
          type="password"
          disabled={putSecret.isPending}
          value={secret}
          onChange={(event) => setSecret(event.target.value)}
          placeholder={configured ? "Paste a replacement key" : `Set ${name}`}
          aria-label={configured ? `Replacement ${label} key` : `${label} key`}
          className="border-0 bg-transparent font-mono shadow-none focus-visible:ring-0"
        />
        <Button
          size="sm"
          className="col-span-2"
          disabled={!secret || putSecret.isPending}
          onClick={() => void saveSecret()}
        >
          {configured ? "Replace key" : "Save key"}
        </Button>
      </div>
      {error && (
        <EmptyState tone="error" inline className="mt-2">
          {error}
        </EmptyState>
      )}
    </div>
  );
}

function ModelTable({
  routerLabel,
  models,
  busy,
  onPolicy,
}: {
  routerLabel: string;
  models: RouterModel[];
  busy: boolean;
  onPolicy: (model: RouterModel, enabled: boolean, userEnabled: boolean) => void;
}) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Model</TableHead>
          <TableHead>Capabilities</TableHead>
          <TableHead>Context</TableHead>
          <TableHead>Price / 1M</TableHead>
          <TableHead>Enabled</TableHead>
          <TableHead>Available to users</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {models.map((model) => {
          const upstreamUrl = httpsUrl(model.upstreamUrl);
          return (
            <TableRow key={model.id} className={!model.available ? "opacity-55" : undefined}>
              <TableCell className="min-w-72 whitespace-normal">
                <div className="flex items-center gap-2">
                  <span className="font-medium">{model.name}</span>
                  {!model.available && <Badge variant="outline">unavailable</Badge>}
                </div>
                <div className="mt-0.5 flex items-center gap-2 text-xs text-muted-foreground">
                  {model.author && <span>{model.author}</span>}
                  <span className="font-mono">{model.id}</span>
                  {upstreamUrl && (
                    <a
                      href={upstreamUrl}
                      target="_blank"
                      rel="noreferrer"
                      aria-label={`Open ${model.name} on ${routerLabel}`}
                    >
                      <ExternalLink className="size-3" />
                    </a>
                  )}
                  {model.huggingFaceId && (
                    <a
                      className="underline-offset-2 hover:underline"
                      href={`https://huggingface.co/${model.huggingFaceId}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      HF
                    </a>
                  )}
                </div>
              </TableCell>
              <TableCell>
                <div className="flex max-w-64 flex-wrap gap-1">
                  {model.supportedParameters.includes("tools") && (
                    <Badge variant="secondary">tools</Badge>
                  )}
                  {model.supportsReasoning && <Badge variant="outline">reasoning</Badge>}
                  {model.inputModalities
                    .filter((item) => item !== "text")
                    .map((item) => (
                      <Badge key={item} variant="outline">
                        {item}
                      </Badge>
                    ))}
                </div>
              </TableCell>
              <TableCell>{formatContext(model.contextLength)}</TableCell>
              <TableCell className="font-mono text-xs">
                {formatPrice(model.promptPrice)} / {formatPrice(model.completionPrice)}
              </TableCell>
              <TableCell>
                <Switch
                  checked={model.enabled}
                  disabled={busy}
                  aria-label={`Enable ${model.name}`}
                  onCheckedChange={(enabled) =>
                    onPolicy(model, enabled, enabled ? model.userEnabled : false)
                  }
                />
              </TableCell>
              <TableCell>
                <Switch
                  checked={model.userEnabled}
                  disabled={busy || !model.enabled}
                  aria-label={`Make ${model.name} available to users`}
                  onCheckedChange={(userEnabled) => onPolicy(model, true, userEnabled)}
                />
              </TableCell>
            </TableRow>
          );
        })}
        {models.length === 0 && (
          <TableRow>
            <TableCell colSpan={6} className="h-28">
              <EmptyState inline>No models match this search.</EmptyState>
            </TableCell>
          </TableRow>
        )}
      </TableBody>
    </Table>
  );
}

function formatContext(value: bigint): string {
  const number = Number(value);
  return number >= 1_000_000
    ? `${(number / 1_000_000).toFixed(1)}M`
    : `${Math.round(number / 1_000)}K`;
}

function formatPrice(value?: string): string {
  if (!value) return "—";
  const perMillion = Number(value) * 1_000_000;
  return Number.isFinite(perMillion) ? `$${perMillion.toFixed(perMillion < 1 ? 2 : 1)}` : "—";
}
