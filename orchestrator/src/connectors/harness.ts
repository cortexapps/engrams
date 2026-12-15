import { isTool, type PlannedOperationGrant, remoteHost, resolveOperations } from "./mcp.ts";
import {
  type CliDummyFile,
  type Connector,
  type IntegrationGrantSelection,
  parseCapability,
  resolveSettings,
  effectiveHosts,
} from "./schema.ts";
import { connectorRegistry } from "./registry.ts";

// ---------------------------------------------------------------------------
// CLI integration plan (ADR 0058) — the per-session CLI artifact
// ---------------------------------------------------------------------------

/** The shared integrations CLI bundle (a dynamic-mount skill name) that carries
 * every `binSource: "bundled"` CLI. Enabling any bundled-CLI integration adds this
 * one bundle to the session's selected skills — one `dyn_*` slot for all CLIs. */
export const INTEGRATIONS_CLI_BUNDLE = "integrations-cli";

/** One enabled CLI provider — the input the per-session discovery skill renders. */
export interface EnabledCli {
  mcpServer?: string;
  mcpDoc?: string;
  provider: string;
  displayName: string;
  bins: string[];
  doc: string;
}

/** The per-session CLI artifact compiled from a profile's capabilities. */
export interface CliIntegrationPlan {
  /** Harmless dummy env agentd sets so each CLI's local auth gate passes — the
   * real credential is supplied host-side by the egress proxy. Merged across
   * providers (last writer wins on a key collision; authors avoid clashing). */
  dummyEnv: Record<string, string>;
  /** Stub config files agentd writes for the same purpose. */
  dummyFiles: CliDummyFile[];
  /** Real (non-secret) configuration the connectors' `settings` export to the
   * guest — e.g. `CORTEX_API_HOST=api.eu.cortex.io` — so a CLI reaches the
   * same host the policy opened. Distinct from the placeholders above. */
  settingsEnv: Record<string, string>;
  /** Enabled CLI providers, sorted by provider (the discovery-skill input). */
  enabled: EnabledCli[];
  /** Dynamic-mount bundle names this plan requires (the shared integrations CLI
   * bundle, if any bundled CLI is enabled). The orchestrator unions these into the
   * session's selected skills. */
  bundles: string[];
}

/**
 * Compile a profile's bound capabilities → the per-session {@link CliIntegrationPlan}.
 *
 * A connector's CLI is *enabled* iff the profile holds ≥1 capability the connector
 * actually grants (same gating as {@link compileIntegrationPolicy} — a granted
 * `provider:action`). For each enabled CLI we collect its dummy env/files (so the
 * tool stops gating on local auth), its bins + doc (for discovery), and flag the
 * shared bundle. Auth itself is unchanged: the proxy already injects the real
 * header (static *or* minted) for the connector's hosts.
 */
export function compileCliIntegrations(
  capabilities: string[],
  registry: Map<string, Connector> = connectorRegistry(),
  settingsByProvider: Readonly<Record<string, Readonly<Record<string, string>>>> = {},
): CliIntegrationPlan {
  const grantedProviders = new Set<string>();
  for (const capStr of capabilities) {
    const cap = parseCapability(capStr);
    if (!cap) continue;
    const connector = registry.get(cap.provider);
    if (!connector) continue;
    if (connector.operations.some((op) => op.grants.includes(cap.action))) {
      grantedProviders.add(cap.provider);
    }
  }

  return projectCli(grantedProviders, registry, settingsByProvider);
}

export function projectCli(
  grantedProviders: Iterable<string>,
  registry: Map<string, Connector>,
  settingsByProvider: Readonly<Record<string, Readonly<Record<string, string>>>>,
): CliIntegrationPlan {
  const dummyEnv: Record<string, string> = {};
  const settingsEnv: Record<string, string> = {};
  const dummyFiles: CliDummyFile[] = [];
  const enabled: EnabledCli[] = [];
  // Dedup'd mount bundles (a `dyn_*` slot each): the shared integrations bundle
  // once (any CLI enables it — it carries the discovery helper + SKILL.md), plus
  // each uploaded connector's own catalog bundle (the binary itself).
  const bundles = new Set<string>();

  for (const provider of [...grantedProviders].sort()) {
    const connector = registry.get(provider)!;
    const cli = connector.cli;
    if (!cli) continue;
    enabled.push({ provider, displayName: connector.display.name, bins: cli.bins, doc: cli.doc });
    bundles.add(INTEGRATIONS_CLI_BUNDLE);
    if (cli.binSource === "uploaded" && cli.bundle) bundles.add(cli.bundle);
    for (const [k, v] of Object.entries(cli.dummyEnv ?? {})) dummyEnv[k] = v;
    for (const f of cli.dummyFiles ?? []) dummyFiles.push(f);
    const resolved = resolveSettings(connector, settingsByProvider[provider]);
    for (const setting of connector.settings ?? []) {
      const value = resolved[setting.name];
      if (setting.env !== undefined && value !== undefined) settingsEnv[setting.env] = value;
    }
  }

  return { dummyEnv, settingsEnv, dummyFiles, enabled, bundles: [...bundles] };
}

/** Descriptors contain only public settings. Credentials stay in the egress policy. */
export function compileMcpIntegrations(
  grants: readonly IntegrationGrantSelection[],
  registry: Map<string, Connector>,
) {
  return projectMcp(resolveOperations(grants, registry));
}

export function projectMcp(plan: PlannedOperationGrant[]) {
  const groups = new Map<string, PlannedOperationGrant[]>();
  for (const item of plan) {
    if (item.surface === "cli") continue;
    const id = item.grant.connectionId;
    const group = groups.get(id);
    if (group) group.push(item);
    else groups.set(id, [item]);
  }
  const bundles = new Set<string>();
  const servers = [];
  const both = new Set<string>();
  const powers = new Map<string, string[]>();
  for (const group of groups.values()) {
    const { grant: first, connector, surface } = group[0]!;
    const { provider: name, mcp } = connector;
    if (!mcp) throw new Error("Missing MCP server");
    if (surface === "both") both.add(name);
    const published = group.filter(
      ({ operations }) => mcp.transport === "stdio" || operations.some((op) => isTool(op.match)),
    );
    if (!published.length) continue;
    powers.set(first.connectionId, [...new Set(published.map(({ grant }) => grant.operation))]);
    const allowed = new Set<string>();
    const writes = new Set<string>();
    for (const { operations } of group) {
      for (const op of operations) {
        if (!isTool(op.match)) continue;
        allowed.add(op.match.mcpTool);
        if (op.match.access !== "read") writes.add(op.match.mcpTool);
      }
    }
    const tools = {
      name,
      allowedTools: [...allowed].sort(),
      writeTools: allowed.size ? [...writes].sort() : ["*"],
    };
    const settings = resolveSettings(connector, first.settings);
    if (mcp.transport === "http") {
      const host = remoteHost(mcp, effectiveHosts(connector, settings));
      servers.push({ ...tools, transport: mcp.transport, url: `https://${host}${mcp.endpoint}` });
    } else {
      if (mcp.bundle) bundles.add(mcp.bundle);
      if (mcp.binSource === "bundled") bundles.add(INTEGRATIONS_CLI_BUNDLE);
      const env = { ...mcp.env, ...mcp.dummyEnv };
      for (const setting of connector.settings ?? []) {
        const value = settings[setting.name];
        if (setting.env && value !== undefined) env[setting.env] = value;
      }
      servers.push({
        ...tools,
        transport: mcp.transport,
        command: mcp.command,
        args: mcp.args ?? [],
        env,
      });
    }
  }
  return { servers, bundles: [...bundles], both, powers };
}
