import { readdirSync, readFileSync } from "node:fs";
import { connectorExtension } from "./extensions.ts";
import { join } from "node:path";
import { type Connector, parseConnector } from "./schema.ts";

export function buildRegistry(connectors: Connector[]): Map<string, Connector> {
  const map = new Map<string, Connector>();
  for (const c of connectors) {
    if (map.has(c.provider)) throw new Error(`duplicate connector provider "${c.provider}"`);
    map.set(c.provider, c);
  }
  return map;
}

// ---------------------------------------------------------------------------
// On-disk registry (lazy; the connector JSON files are siblings of this module)
// ---------------------------------------------------------------------------

let cachedRegistry: Map<string, Connector> | null = null;

function loadFromDisk(): Map<string, Connector> {
  const dir = import.meta.dir;
  const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
  const connectors = files.map((f) => {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(join(dir, f), "utf8"));
    } catch (e) {
      throw new Error(`connector ${f}: invalid JSON — ${(e as Error).message}`);
    }
    return parseConnector(raw, f, { builtin: true });
  });
  return buildRegistry(connectors);
}

/** The built-in connector seeds (parsed + validated once, then cached). The
 * sync, file-only registry — the default for the pure fns + the test fixtures.
 * Production callers use {@link loadRegistry} so they also see admin-authored
 * connectors. */
export function connectorRegistry(): Map<string, Connector> {
  if (cachedRegistry === null) cachedRegistry = loadFromDisk();
  return cachedRegistry;
}

// ---------------------------------------------------------------------------
// Full registry = built-in seeds ∪ admin-authored (DB) connectors (ADR 0057 C1)
// ---------------------------------------------------------------------------

/** Source of custom (DB-backed) connectors. `ConnectorStore` satisfies this;
 * tests pass a fake. Kept structural so this module stays DB-agnostic. */
export interface CustomConnectorSource {
  list(): Promise<ReadonlyArray<{ provider: string; config: unknown }>>;
}

/** Each operation reads current custom definitions. Built-in seeds are immutable. */
export async function loadRegistry(source: CustomConnectorSource): Promise<Map<string, Connector>> {
  const map = new Map(connectorRegistry());
  for (const row of await source.list()) {
    if (map.has(row.provider)) {
      console.error(
        `loadRegistry: custom connector "${row.provider}" shadows a built-in seed; ignored`,
      );
      continue;
    }
    let parsed: Connector;
    try {
      parsed = parseConnector(row.config, `db:${row.provider}`);
    } catch (e) {
      console.error(
        `loadRegistry: skipping invalid custom connector "${row.provider}" — ${(e as Error).message}`,
      );
      continue;
    }
    if (parsed.provider !== row.provider) {
      console.error(
        `loadRegistry: custom connector row "${row.provider}" has config.provider "${parsed.provider}"; ignored`,
      );
      continue;
    }
    map.set(parsed.provider, parsed);
  }
  return map;
}

// ---------------------------------------------------------------------------
// The two consumers: validation + compile
// ---------------------------------------------------------------------------

/** Is `provider:action` granted by some operation of the provider's connector? */
export function grantsCapability(
  provider: string,
  action: string,
  registry: Map<string, Connector> = connectorRegistry(),
): boolean {
  const c = registry.get(provider);
  if (!c) return false;
  return (
    c.operations.some((op) => op.grants.includes(action)) ||
    connectorExtension(provider)?.operations.some((operation) => operation.action === action) ===
      true
  );
}

export * from "./schema.ts";
export * from "./catalog.ts";
export { compileIntegrationPolicy } from "./policy.ts";
export { compileSessionIntegrations } from "./plan.ts";
export {
  compileCliIntegrations,
  compileMcpIntegrations,
  INTEGRATIONS_CLI_BUNDLE,
  type EnabledCli,
  type CliIntegrationPlan,
} from "./harness.ts";
