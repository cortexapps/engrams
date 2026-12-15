import { ConnectError, Code } from "@connectrpc/connect";
import { connectorExtension, type ExtensionGrant } from "./extensions.ts";
import { isTool } from "./mcp.ts";
import { resolveConnections, type ResolvedConnection } from "./resolve.ts";
import { hostPatternsOverlap, matchersOverlap } from "./matchers.ts";
import {
  isGraphqlMatch,
  type Connector,
  type CredentialMintSourceJson,
  type IntegrationInjectJson,
  type IntegrationObserveJson,
  type IntegrationNetworkJson,
  type IntegrationSecretJson,
  type IntegrationGateJson,
  type IntegrationPolicyJson,
  type SessionTunnelJson,
  type SessionPolicyInputs,
  type IntegrationGrantSelection,
  resolveConnectorFederated,
} from "./schema.ts";
import { connectorRegistry } from "./registry.ts";

/**
 * Compile structured connection grants → the per-session IntegrationPolicy.
 *
 * For each capability, activate the operations whose `grants` include its
 * `action`, and for each activated operation emit:
 *   - an **inject** (Plane B) for each header the credential declares
 *     (host-gated + method/path-gated from the op's `match`); and
 *   - an **observe** if the operation declares an `asset` spec — *regardless of
 *     credential source*, since observation is orthogonal to auth (a mint
 *     provider like GitHub still surfaces assets from its responses).
 *
 * Unknown providers/actions are skipped (profile-save validation already
 * rejected them; a clamp-drop here is the defensive belt). Exact-duplicate
 * entries are deduped.
 */
export function compileIntegrationPolicy(
  grants: readonly IntegrationGrantSelection[],
  registry: Map<string, Connector> = connectorRegistry(),
  inputs?: SessionPolicyInputs,
): IntegrationPolicyJson {
  return projectPolicy(resolveConnections(grants, registry), inputs);
}

export function projectPolicy(
  plan: ResolvedConnection[],
  inputs?: SessionPolicyInputs,
): IntegrationPolicyJson {
  const gates: IntegrationGateJson[] = [];
  const injects: IntegrationInjectJson[] = [];
  const observes: IntegrationObserveJson[] = [];
  // The connection and the provider each inject belongs to, parallel to `injects`.
  const injectOwners: string[] = [];
  const injectProviders: string[] = [];
  const seenInject = new Set<string>();
  const seenObserve = new Set<string>();
  const pushInject = (
    entry: IntegrationInjectJson,
    connectionId: string,
    provider: string,
  ): void => {
    const key = JSON.stringify(entry);
    if (seenInject.has(key)) return;
    seenInject.add(key);
    injects.push(entry);
    injectOwners.push(connectionId);
    injectProviders.push(provider);
  };
  const tunnels: SessionTunnelJson[] = [];
  // Grants of a connector that compiles its own entries, by provider.
  const extensionGrants = new Map<string, ExtensionGrant[]>();
  // ADR 0057: hosts opened by a granted power (folded into the egress allow-list
  // below — you must be able to REACH a host you inject a credential onto).
  const grantedHosts = new Set<string>();
  for (const { connector, hosts: available, remote: destination, powers } of plan) {
    const target = destination?.host;
    for (const { grant, operations } of powers) {
      if (connectorExtension(connector.provider)) {
        if (!grant.connection) {
          throw new Error(`a grant on "${connector.provider}" needs its connection to compile`);
        }
        const selected: ExtensionGrant = {
          operation: grant.operation,
          resourceConstraints: grant.resourceConstraints,
          connection: grant.connection,
        };
        const bucket = extensionGrants.get(connector.provider);
        if (bucket) bucket.push(selected);
        else extensionGrants.set(connector.provider, [selected]);
        continue;
      }
      const remote = connector.mcp?.transport === "http" ? connector.mcp : undefined;

      const federated = connector.credential.source === "federated";
      // A connection whose exchange cannot be resolved gets no entry, so its
      // hosts stay unreachable.
      let federatedReady = false;
      if (federated) {
        try {
          federatedReady = resolveConnectorFederated(connector, grant.settings) !== null;
        } catch {
          federatedReady = false;
        }
      }
      for (const op of operations) {
        const tool = isTool(op.match) ? op.match.mcpTool : undefined;
        if (tool && !remote) continue;
        if (connector.mcp?.transport === "stdio" && !op.match) continue;
        const hosts =
          tool && target
            ? [target]
            : available.filter((h) => available.length === 1 || h !== target);
        const rule = tool ? { mcp_tool: tool } : {};
        if (tool && !remote?.authorization && federated && !federatedReady)
          throw new Error("MCP credential is unavailable");
        // A federated connector's hosts are reachable through its inject entries
        // only. A failed mint then leaves the host unreachable, where an
        // allow-list entry would let the request through with no credential.
        if (!federated && !tool && connector.credential.source !== "none")
          for (const h of hosts) grantedHosts.add(h);
        // ADR 0059: a GraphQL op gates `POST <graphqlEndpoint>` and is body-matched
        // by (operation, field); a REST op gates by (method, path glob). The path
        // glob is emitted whole (the proxy globs `*` over the full request path —
        // previously truncated at the first `*`, which over-matched siblings, e.g.
        // `/repos/*/pulls` collapsing to `/repos/` and firing on `/repos/o/r/git/refs`).
        let methods: string[];
        let path_globs: string[];
        let graphql_operation = "";
        let graphql_field = "";
        if (isTool(op.match)) {
          if (!remote) throw new Error("Missing MCP endpoint");
          methods = ["POST"];
          path_globs = [remote.endpoint];
        } else if (op.match && isGraphqlMatch(op.match)) {
          methods = ["POST"];
          path_globs = [connector.graphqlEndpoint ?? "/graphql"];
          graphql_operation = op.match.operation;
          graphql_field = op.match.field;
        } else {
          methods = op.match?.method ? [op.match.method.toUpperCase()] : [];
          path_globs = op.match?.path ? [op.match.path] : [];
        }

        if (tool && remote?.authorization) {
          const revision = inputs?.bindings?.get(grant.connectionId)?.revision;
          if (!revision || !destination) throw new Error("Connect this MCP account before launch");
          pushInject(
            {
              hosts,
              methods,
              path_globs,
              graphql_operation,
              graphql_field,
              ...rule,
              header_name: "Authorization",
              header_template: "Bearer {}",
              secret_ref: "",
              mint_source: {
                oauth_binding: {
                  revision,
                  provider: connector.provider,
                  endpoint: destination.url,
                },
              },
            },
            grant.connectionId,
            connector.provider,
          );
        } else {
          if (connector.credential.source === "none") {
            if (hosts.length)
              gates.push({ hosts, methods, path_globs, graphql_operation, graphql_field, ...rule });
          } else if (
            tool &&
            "injects" in connector.credential &&
            !connector.credential.injects.some(
              (inj) => !inj.hosts || inj.hosts.some((h) => hosts.includes(h)),
            )
          ) {
            throw new Error("Missing credentials for the MCP host");
          }
          // ADR 0115: a user-scoped grant on a human compile (userSubjectId set)
          // swaps the VALUE SOURCE to the launching user's sealed credential; the
          // gating and the header shape are unchanged. Programmatic sessions never
          // supply a subject, so they compile the org credential below.
          const userScoped =
            grant.credentialScope === "user" &&
            inputs?.userSubjectId !== undefined &&
            connector.userCredential !== undefined;
          const userMintSource = (): CredentialMintSourceJson => ({
            oauth_user: {
              user_id: inputs?.userSubjectId ?? "",
              connection_id: grant.connectionId,
              provider: connector.provider,
            },
          });

          if (connector.credential.source === "inject") {
            // One egress inject per declared header (most connectors have one; e.g.
            // Datadog `pup` injects DD-API-KEY AND DD-APPLICATION-KEY). An
            // oauth-facet connector's single header has no secretRef: the value is
            // the store-resolved OAuth token, carried as a brokered source so the
            // proxy's refresh rail keeps it fresh (ADR 0106 addendum).
            for (const inj of connector.credential.injects) {
              const scoped = inj.hosts ? hosts.filter((h) => inj.hosts?.includes(h)) : hosts;
              if (!scoped.length) continue;
              const entry: IntegrationInjectJson = {
                hosts: scoped,
                header_name: inj.header,
                header_template: inj.template ?? "{}",
                secret_ref: userScoped ? "" : (inj.secretRef ?? ""),
                mint_source: userScoped
                  ? userMintSource()
                  : connector.oauth
                    ? {
                        oauth_connector: {
                          connection_id: grant.connectionId,
                          provider: connector.provider,
                        },
                      }
                    : null,
                methods,
                path_globs,
                graphql_operation,
                graphql_field,
                ...rule,
              };
              pushInject(entry, grant.connectionId, connector.provider);
            }
          }

          if (connector.credential.source === "federated" && federatedReady) {
            for (const inj of connector.credential.injects) {
              const scoped = inj.hosts ? hosts.filter((h) => inj.hosts?.includes(h)) : hosts;
              if (!scoped.length) continue;
              pushInject(
                {
                  hosts: scoped,
                  header_name: inj.header,
                  header_template: inj.template ?? "{}",
                  secret_ref: "",
                  mint_source: {
                    federated: { connection_id: grant.connectionId, provider: connector.provider },
                  },
                  methods,
                  path_globs,
                  graphql_operation,
                  graphql_field,
                  ...rule,
                },
                grant.connectionId,
                connector.provider,
              );
            }
          }

          // ADR 0056 amendment: a mint connector rides the SAME egress inject plane —
          // the coordinator mints the value (scoped to caps) instead of resolving a
          // static secret, and the *integration* renders the header (scheme is the
          // provider's, not hardcoded here). So we emit only the GATING + the mint
          // marker; `header_name`/`header_template` are filled coordinator-side.
          if (connector.credential.source === "mint") {
            // ADR 0115: user mode on a mint connector renders through the facet's
            // OWN header spec (the mint engine renders the org header, so parse
            // requires `userCredential.inject` on mint connectors).
            const userInject = userScoped ? connector.userCredential?.inject : undefined;
            const entry: IntegrationInjectJson = {
              hosts,
              header_name: userInject?.header ?? "",
              header_template: userInject?.template ?? "",
              secret_ref: "",
              mint_source: userInject
                ? userMintSource()
                : {
                    connection: {
                      connection_id: grant.connectionId,
                      provider: connector.provider,
                    },
                  },
              methods,
              path_globs,
              graphql_operation,
              graphql_field,
              ...rule,
            };
            pushInject(entry, grant.connectionId, connector.provider);
          }
        }

        if (op.asset) {
          const a = op.asset;
          const statusClass = a.success?.statusClass;
          const fetchableExternal = a.fetchable?.external;
          const entry: IntegrationObserveJson = {
            ...rule,
            ...(tool ? { success_no_mcp_error: true } : {}),
            hosts,
            methods,
            path_globs,
            provider: connector.provider,
            asset_kind: a.kind,
            surface: a.surface,
            success_status_class: typeof statusClass === "string" ? statusClass : null,
            // ADR 0059: a GraphQL asset gates success on the absence of top-level
            // `errors` (the connector sets `success: { noGraphqlErrors: true }`).
            success_no_graphql_errors: a.success?.noGraphqlErrors === true,
            graphql_operation,
            graphql_field,
            // A `string[]` data value is a fallback chain — flattened to repeated
            // `[field, path]` pairs; the proxy takes the first path that resolves.
            data: Object.entries(a.data ?? {}).flatMap(([field, v]): [string, string][] =>
              (Array.isArray(v) ? v : [v]).map((path) => [field, path]),
            ),
            fetchable: typeof fetchableExternal === "string" ? fetchableExternal : null,
            url_fallback: a.urlFallback
              ? { pattern: a.urlFallback.pattern, fields: Object.entries(a.urlFallback.fields) }
              : null,
          };
          const key = JSON.stringify(entry);
          if (!seenObserve.has(key)) {
            seenObserve.add(key);
            observes.push(entry);
          }
        }
      }
    }
  }
  for (const [provider, selected] of extensionGrants) {
    connectorExtension(provider)?.compilePolicy(
      { inject: (entry, connectionId) => pushInject(entry, connectionId, provider), tunnels },
      selected,
    );
  }
  // The proxy applies every entry that matches a request. A federated entry
  // that shares a request with an entry of another connection makes the proxy
  // refuse the request (same header) or send both credentials (two headers).
  // An entry of an extension is checked against federated entries only.
  const isFederated = (entry: IntegrationInjectJson): boolean =>
    entry.mint_source !== null && "federated" in entry.mint_source;
  for (const [i, entry] of injects.entries()) {
    if (
      gates.some(
        (g) =>
          g.hosts.some((h) => entry.hosts.some((a) => hostPatternsOverlap(h, a))) &&
          matchersOverlap(g, entry),
      )
    ) {
      throw new ConnectError("Public and authenticated operations overlap", Code.InvalidArgument);
    }
    if (!isFederated(entry) && !entry.mcp_tool) continue;
    const federatedOnly = connectorExtension(injectProviders[i]!) !== undefined;
    const conflict = injects.findIndex(
      (other, j) =>
        injectOwners[j] !== injectOwners[i] &&
        (!federatedOnly || isFederated(other)) &&
        entry.hosts.some((a) => other.hosts.some((b) => hostPatternsOverlap(a, b))) &&
        matchersOverlap(entry, other),
    );
    if (conflict !== -1) {
      throw new ConnectError(
        `the integrations "${injectProviders[i]}" and "${injectProviders[conflict]}" select different credentials for the same requests to ${entry.hosts.join(", ")}`,
        Code.InvalidArgument,
      );
    }
  }
  // ADR 0057: carry the profile's network + secrets in the same policy. The
  // coordinator sources the egress policy's network + secret injection from
  // here (the secret VALUES are resolved host-side from `secret_ref`).
  const network: IntegrationNetworkJson = {
    default: inputs?.network?.default === "allow" ? "allow" : "deny",
    // ADR 0057: union the profile's hand-typed allow-list with every granted
    // connector's hosts (deduped, admin entries first). Granting a power opens
    // its host's egress — matching what the profile UI already shows as "hosts
    // opened by granted powers" (`derivedHosts`). Without this, a profile that
    // grants a capability but doesn't *also* re-type the host gets a DNS "could
    // not resolve host" at runtime despite the credential injection being wired.
    allow_hosts: [...new Set([...(inputs?.network?.allowHosts ?? []), ...grantedHosts])],
    allow_host_patterns: inputs?.network?.allowHostPatterns ?? [],
  };
  const secrets: IntegrationSecretJson[] = (inputs?.secrets ?? []).map((s) => ({
    secret_ref: s.ref,
    env_var: s.envVar,
    mode: s.mode === "literal" ? "literal" : "broker",
    allow_hosts: s.allowHosts ?? [],
    allow_host_patterns: s.allowHostPatterns ?? [],
  }));
  const mcp_injects = injects.filter((i) => i.mcp_tool);
  return {
    ...(mcp_injects.length ? { mcp_injects } : {}),
    ...(gates.length ? { gates } : {}),
    injects: injects.filter((i) => !i.mcp_tool),
    observes,
    network,
    secrets,
    guest_services: [
      ...new Set(
        [...extensionGrants.keys()].flatMap(
          (provider) => connectorExtension(provider)?.guestServices ?? [],
        ),
      ),
    ],
    tunnels,
  };
}
