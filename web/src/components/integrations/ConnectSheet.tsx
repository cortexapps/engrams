/**
 * ConnectSheet — the guided "connect a provider" flow (right-side Sheet).
 *
 * Three steps, Authenticate → Test → Review:
 *  - mint   → collect the mint kind's fields → SetMintCredential (seals
 *             `<kind>.<field>` org secrets).
 *  - inject → collect one secret → PutOrgSecret(secretRef).
 *  - federated → no secret; collect the settings and show the identity
 *             provider values (SetConnectorSettings only).
 * Test makes one real authenticated request (the just-entered draft) and gates
 * Continue; Review shows the powers this unlocks + the egress hosts it opens.
 */

import { McpAccount } from "./McpAccount";
import { useState } from "react";
import { toast } from "sonner";
import {
  ArrowRightIcon,
  CheckIcon,
  CircleCheckIcon,
  InfoIcon,
  Loader2Icon,
  LockIcon,
  ShieldCheckIcon,
  TriangleAlertIcon,
  ZapIcon,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/empty-state";
import { Input } from "@/components/ui/input";
import { Sheet, SheetContent } from "@/components/ui/sheet";
import { Text } from "@/components/ui/text";
import { MintFieldKind } from "@/gen/engram/app/v1/mint_pb";
import {
  useConnectors,
  useMintKinds,
  useSetConnectorSettings,
  useSetMintCredential,
  useTestConnector,
} from "@/hooks/useIntegrations";
import { usePutOrgSecret } from "@/hooks/useOrgSecrets";
import { humanizeAction, parseConnectorConfig, splitHosts } from "@/lib/connectorModel";
import { ProviderTile } from "./ProviderTile";
import { AccessTag, HostChip } from "./chips";
import { SecretField } from "./SecretField";
import { ConnectorSettingsFields, settingValue, settingsValid } from "./ConnectorSettingsFields";
import { OidcFederationSetupCard } from "./OidcFederationSetupCard";
import { GithubSetupPanel } from "./GithubSetupPanel";
import { OAuthConnectSheet } from "./OAuthConnectSheet";
import type { ConnectorView } from "./useConnectorViews";

export function ConnectSheet({
  view,
  onClose,
  onConnected,
}: {
  view: ConnectorView;
  onClose: () => void;
  onConnected: (provider: string) => void;
}) {
  const conns = useConnectors();
  const mintKinds = useMintKinds();
  const setMint = useSetMintCredential();
  const setSettings = useSetConnectorSettings();
  const putSecret = usePutOrgSecret();
  const test = useTestConnector();

  const isMint = view.credentialSource === "mint";
  const isFederated = view.credentialSource === "federated";
  const row = conns.data?.connectors.find((c) => c.provider === view.provider);
  const cfg = row ? parseConnectorConfig(row.configJson, view.provider) : undefined;
  const mintKind = isMint
    ? mintKinds.data?.mintKinds.find(
        (k) => k.provider === view.provider || k.kind === cfg?.mintKind,
      )
    : undefined;
  // A federated connector's headers carry an exchanged token, not a secret to enter.
  const injects = isFederated ? [] : (cfg?.injects ?? []);
  const federated = cfg?.federated;
  // The connector's `settings` facet (e.g. the API host). Drafts sit over the
  // stored values, which sit over the connector's defaults.
  const settings = cfg?.settings ?? [];
  const [settingDrafts, setSettingDrafts] = useState<Record<string, string>>({});
  const settingOf = (s: (typeof settings)[number]) =>
    settingValue(s, settingDrafts, row?.settings).trim();
  // An optional setting with no value is left out: the server refuses an empty value.
  const settingValues = () =>
    Object.fromEntries(
      settings.map((s) => [s.name, settingOf(s)] as const).filter(([, value]) => value !== ""),
    );
  const settingsFilled = settingsValid(settings, settingOf);
  const hostSetting = settings.find((s) => s.kind === "host");
  const hostsSetting = settings.find((s) => s.kind === "hosts");
  // The host the test will reach and the review lists: a host setting decides
  // it; a static connector reads its first declared host.
  const probeHost = hostSetting ? settingOf(hostSetting) : view.hosts[0];
  const reviewHosts = hostSetting
    ? [
        ...new Set([
          probeHost,
          ...view.hosts.filter(
            (h) =>
              !hostSetting.options.some((o) => o.value === h) &&
              h !== (row?.settings?.[hostSetting.name] ?? hostSetting.default),
          ),
        ]),
      ].filter((h) => h !== "")
    : hostsSetting
      ? [...new Set([...view.hosts, ...splitHosts(settingOf(hostsSetting))])]
      : view.hosts;

  const [step, setStep] = useState(0);
  const [values, setValues] = useState<Record<string, string>>({});
  // ADR 0058: one entry per injected header, keyed by its org-secret ref.
  const [injectSecrets, setInjectSecrets] = useState<Record<string, string>>({});
  const [testState, setTestState] = useState<"idle" | "ok" | "fail">("idle");
  const [testMessage, setTestMessage] = useState("");
  // The profile a federated connector with the "profile" subject scope mints as.
  const [testProfileId, setTestProfileId] = useState("");
  const [error, setError] = useState<string | null>(null);

  const [configureApi, setConfigureApi] = useState(false);
  if (view.mcpOauth && !configureApi) {
    return (
      <Sheet
        open
        onOpenChange={(open) => {
          if (!open) onClose();
        }}
      >
        <SheetContent side="right" className="w-full overflow-auto p-6 pt-14 sm:max-w-[580px]">
          <McpAccount name={view.name} id={view.defaultConnectionId} />
          <p className="text-sm text-muted-foreground">
            For personal access, open Settings → Credentials.
          </p>
          {view.surfaces?.includes("cli") && (
            <Button type="button" variant="outline" onClick={() => setConfigureApi(true)}>
              Configure CLI access
            </Button>
          )}
        </SheetContent>
      </Sheet>
    );
  }

  // OAuth connectors (e.g. Slack) take a dedicated "Add to {provider}" flow: the
  // credential is obtained by consent + stored server-side, not hand-entered.
  if (cfg?.oauth) {
    return (
      <OAuthConnectSheet
        view={view}
        oauth={cfg.oauth}
        onClose={onClose}
        onConnected={onConnected}
      />
    );
  }

  const credentialFilled = isFederated
    ? true
    : isMint
      ? (mintKind?.fields ?? [])
          .filter((f) => f.required)
          .every((f) => (values[f.name] ?? "").trim())
      : injects.length > 0 &&
        injects.every((i) => (injectSecrets[i.secretRef] ?? "").trim().length > 0);
  const filled = credentialFilled && settingsFilled;
  const pending = setMint.isPending || putSecret.isPending || setSettings.isPending;

  const runTest = async () => {
    setTestState("idle");
    // ADR 0058: send every entered secret keyed by its org-secret ref, so the
    // test probes ALL the connector's headers (the orchestrator maps each by ref).
    const draftValues = isFederated ? {} : isMint ? values : injectSecrets;
    try {
      const r = await test.mutateAsync({
        provider: view.provider,
        draftValues,
        draftSettings: settingValues(),
        profileId: testProfileId,
      });
      setTestState(r.ok ? "ok" : "fail");
      setTestMessage(r.message);
    } catch (e) {
      setTestState("fail");
      setTestMessage(e instanceof Error ? e.message : String(e));
    }
  };

  // A federated connector stores its settings when it leaves the first step:
  // the identity provider values on the next step come from the stored
  // settings. Its test does not gate the last step, because the identity
  // provider, or a profile that grants the connector, can come after.
  const advance = async () => {
    if (step === 0) {
      setTestState("idle"); // re-test after any cred edit
      if (isFederated && settings.length > 0) {
        setError(null);
        try {
          await setSettings.mutateAsync({ provider: view.provider, settings: settingValues() });
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e));
          return;
        }
      }
    }
    setStep(step + 1);
  };

  const finish = async () => {
    setError(null);
    try {
      // Settings first: the credential is only useful on the host they select.
      // A federated connector stored them when it left the first step.
      if (settings.length > 0 && !isFederated) {
        await setSettings.mutateAsync({ provider: view.provider, settings: settingValues() });
      }
      if (isFederated) {
        // No secret to store: the settings are the whole configuration.
      } else if (isMint) {
        if (!mintKind) throw new Error("no mint kind for this provider");
        await setMint.mutateAsync({ provider: view.provider, kind: mintKind.kind, values });
      } else {
        if (injects.length === 0) throw new Error("connector has no inject credential");
        for (const inj of injects) {
          await putSecret.mutateAsync({
            name: inj.secretRef,
            value: injectSecrets[inj.secretRef] ?? "",
          });
        }
      }
      toast.success(`${view.name} connected — ${view.capabilities.length} powers now grantable`);
      onConnected(view.provider);
    } catch (e) {
      setError(String(e));
    }
  };

  const steps = ["Authenticate", "Test", "Review"];

  return (
    <Sheet open onOpenChange={(o) => !o && onClose()}>
      <SheetContent side="right" className="flex w-full flex-col gap-0 p-0 sm:max-w-[580px]">
        <header className="flex items-center gap-3 border-b p-5">
          <ProviderTile {...view.icon} name={view.name} size={40} />
          <div className="min-w-0 flex-1">
            <div className="text-base font-semibold">Connect {view.name}</div>
            <div className="text-xs text-muted-foreground">{view.category}</div>
          </div>
        </header>

        <div className="flex gap-2 border-b px-5 py-3">
          {steps.map((s, i) => (
            <div key={s} className="flex flex-1 items-center gap-2">
              <span
                className={`inline-flex size-5 shrink-0 items-center justify-center rounded-full border font-mono text-2xs font-bold ${
                  i < step
                    ? "border-primary bg-primary text-primary-foreground"
                    : i === step
                      ? "border-primary bg-primary/20"
                      : "border-border bg-secondary"
                }`}
              >
                {i < step ? <CheckIcon className="size-3" /> : i + 1}
              </span>
              <Text variant="label" tone={i === step ? "default" : "muted"} className="text-2xs">
                {s}
              </Text>
            </div>
          ))}
        </div>

        <div className="flex-1 overflow-y-auto p-5">
          {step === 0 && (
            <div className="flex flex-col gap-4">
              {view.provider === "github" && <GithubSetupPanel view={view} />}
              <div className="flex gap-3 rounded-lg border bg-secondary p-3">
                {isMint || isFederated ? (
                  <ShieldCheckIcon className="mt-0.5 size-4 shrink-0 text-instrument-nominal" />
                ) : (
                  <LockIcon className="mt-0.5 size-4 shrink-0 text-instrument-nominal" />
                )}
                <div>
                  <div className="text-sm font-semibold">
                    {isFederated
                      ? "Federated identity — no stored secret"
                      : isMint
                        ? "Engram mints credentials per session"
                        : "Brokered credential — never in the sandbox"}
                  </div>
                  <div className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                    {isFederated
                      ? "This deployment signs a short-lived identity token, and the provider exchanges it for an access token. The egress proxy adds that token to requests; it never enters the sandbox."
                      : isMint
                        ? "Your credentials are exchanged for a short-lived, scoped token at session start — nothing is stored in the sandbox."
                        : "Stored once as an org secret, brokered into the request at the egress proxy — the value never enters the sandbox."}
                  </div>
                </div>
              </div>

              {settings.length > 0 && (
                <ConnectorSettingsFields
                  settings={settings}
                  valueOf={(s) => settingValue(s, settingDrafts, row?.settings)}
                  onChange={(name, v) => setSettingDrafts((d) => ({ ...d, [name]: v }))}
                />
              )}

              {isMint
                ? (mintKind?.fields ?? []).map((f) => (
                    <label key={f.name} className="flex flex-col gap-1.5">
                      <span className="flex items-baseline gap-2">
                        <Text variant="label">{f.label}</Text>
                        {f.required && (
                          <span className="text-2xs text-instrument-caution-ink">Required</span>
                        )}
                      </span>
                      {f.fieldKind === MintFieldKind.SEALED_SECRET ? (
                        <SecretField
                          value={values[f.name] ?? ""}
                          onChange={(v) => setValues((s) => ({ ...s, [f.name]: v }))}
                        />
                      ) : (
                        <Input
                          className="font-mono"
                          autoComplete="off"
                          spellCheck={false}
                          value={values[f.name] ?? ""}
                          onChange={(e) => setValues((s) => ({ ...s, [f.name]: e.target.value }))}
                        />
                      )}
                    </label>
                  ))
                : injects.map((inj) => (
                    <label key={inj.secretRef} className="flex flex-col gap-1.5">
                      <span className="flex items-baseline gap-2">
                        <Text variant="label">{inj.header}</Text>
                        <code className="font-mono text-2xs text-muted-foreground">
                          {inj.secretRef}
                        </code>
                      </span>
                      <SecretField
                        value={injectSecrets[inj.secretRef] ?? ""}
                        onChange={(v) => setInjectSecrets((s) => ({ ...s, [inj.secretRef]: v }))}
                        placeholder="••••••"
                      />
                    </label>
                  ))}

              <p className="flex gap-2 text-xs text-muted-foreground">
                <InfoIcon className="mt-0.5 size-3.5 shrink-0" />
                {isFederated ? (
                  "Only the settings are stored. Set up the identity provider in the next step, then test."
                ) : isMint ? (
                  "Stored as org secrets; the platform exchanges them for a short-lived token at session start."
                ) : (
                  <span>
                    Sealed in the org secret store as{" "}
                    {injects.map((inj, i) => (
                      <span key={inj.secretRef}>
                        {i > 0 ? ", " : ""}
                        <code className="font-mono">{inj.secretRef}</code>
                      </span>
                    ))}
                    .
                  </span>
                )}
              </p>
            </div>
          )}

          {step === 1 && (
            <div className="flex flex-col gap-4">
              {federated && (
                <OidcFederationSetupCard
                  connectionId={view.defaultConnectionId}
                  subjectScope={federated.subjectScope}
                  profileId={testProfileId}
                  onProfileIdChange={setTestProfileId}
                />
              )}
              <p className="text-sm leading-relaxed text-muted-foreground">
                {isFederated ? (
                  "We'll sign an identity token, exchange it at the token endpoint, and make one request with the access token — just an authenticated ping, no scopes exercised."
                ) : (
                  <>
                    We'll make one real request to <code className="font-mono">{probeHost}</code>{" "}
                    with the credential you entered — just an authenticated ping, no scopes
                    exercised.
                  </>
                )}
              </p>
              <div className="flex justify-center py-1">
                <Button onClick={runTest} disabled={test.isPending}>
                  {test.isPending ? (
                    <>
                      <Loader2Icon className="size-4 animate-spin" />
                      Testing…
                    </>
                  ) : (
                    <>
                      <ZapIcon className="size-4" />
                      {testState === "ok" ? "Test again" : "Test connection"}
                    </>
                  )}
                </Button>
              </div>
              {testState === "ok" && (
                <div className="flex gap-3 rounded-lg border border-instrument-nominal/45 bg-instrument-nominal/[0.09] p-3.5">
                  <CircleCheckIcon className="mt-0.5 size-4 shrink-0 text-instrument-nominal" />
                  <div>
                    <div className="text-sm font-semibold">Connection verified</div>
                    <div className="mt-0.5 font-mono text-xs leading-relaxed text-muted-foreground">
                      {testMessage}
                    </div>
                  </div>
                </div>
              )}
              {testState === "fail" && (
                <div className="flex gap-3 rounded-lg border border-destructive/45 bg-destructive/[0.06] p-3.5">
                  <TriangleAlertIcon className="mt-0.5 size-4 shrink-0 text-destructive" />
                  <div className="text-sm">{testMessage}</div>
                </div>
              )}
            </div>
          )}

          {step === 2 && (
            <div className="flex flex-col gap-5">
              <div className="flex flex-col gap-2">
                <h3 className="text-sm font-semibold">Powers this unlocks</h3>
                {view.capabilities.map((cap) => (
                  <div
                    key={cap.action}
                    className="flex items-center gap-2.5 rounded-md border bg-card px-3 py-1.5"
                  >
                    <span className="flex-1 text-sm">{humanizeAction(cap.action)}</span>
                    <code className="font-mono text-xs text-muted-foreground">
                      {view.provider}:{cap.action}
                    </code>
                    <AccessTag access={cap.access} />
                  </div>
                ))}
              </div>
              <div className="flex flex-col gap-2">
                <h3 className="text-sm font-semibold">Egress this can open</h3>
                <div className="flex flex-wrap gap-1.5">
                  {reviewHosts.map((h) => (
                    <HostChip key={h} host={h} derived />
                  ))}
                </div>
                <p className="text-xs text-muted-foreground">
                  Only opened for sessions whose profile grants a power above. Everything else stays
                  denied.
                </p>
              </div>
            </div>
          )}
          {error && (
            <EmptyState tone="error" inline className="mt-3">
              {error}
            </EmptyState>
          )}
        </div>

        <footer className="flex items-center justify-between gap-2 border-t p-5">
          <Button variant="ghost" onClick={step === 0 ? onClose : () => setStep(step - 1)}>
            {step === 0 ? "Cancel" : "Back"}
          </Button>
          {step < steps.length - 1 ? (
            <Button
              onClick={() => void advance()}
              disabled={
                setSettings.isPending || (step === 0 ? !filled : !isFederated && testState !== "ok")
              }
            >
              Continue
              <ArrowRightIcon className="size-3.5" />
            </Button>
          ) : (
            <Button onClick={finish} disabled={pending || !filled}>
              <CheckIcon className="size-3.5" />
              {pending ? "Connecting…" : `Add ${view.name}`}
            </Button>
          )}
        </footer>
      </SheetContent>
    </Sheet>
  );
}
