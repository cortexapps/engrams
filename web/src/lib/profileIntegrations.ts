export interface ProfileIntegrationGrantLike {
  connectionId: string;
  operation: string;
  mcp?: { upstreamName: string };
  resourceConstraints: readonly string[];
}

export interface ConnectorViewLike {
  provider: string;
  defaultConnectionId: string;
  /** A named connector: an administrator creates its connections. */
  connectionModel?: "named";
  capabilities: readonly { action: string }[];
}

/**
 * Project profile grants into the flat `provider:action[@resource]` capability
 * format the policy preview consumes.
 *
 * A singleton connector matches on the grant's `connectionId` == its
 * `defaultConnectionId`. A named connector has one ID per connection, which
 * the member catalog does not list, so a grant that matches no default
 * connection goes to the named connector that offers its operation.
 */
export function defaultCapabilitiesForGrants(
  grants: readonly ProfileIntegrationGrantLike[],
  connections: readonly ConnectorViewLike[],
): string[] {
  const providerByConnection = new Map(
    connections
      .filter((connection) => connection.defaultConnectionId !== "")
      .map((connection) => [connection.defaultConnectionId, connection.provider]),
  );
  const namedProviders = connections
    .filter((connection) => connection.connectionModel === "named")
    .map((connection) => ({
      provider: connection.provider,
      actions: new Set(connection.capabilities.map((capability) => capability.action)),
    }));
  const capabilities = grants.flatMap((grant) => {
    // A managed tool never grants the sandbox a native connector or direct egress.
    if (grant.mcp) return [];
    const provider =
      providerByConnection.get(grant.connectionId) ??
      namedProviders.find((named) => named.actions.has(grant.operation))?.provider;
    if (!provider) return [];
    return grant.resourceConstraints.length === 0
      ? [`${provider}:${grant.operation}`]
      : grant.resourceConstraints.map((resource) => `${provider}:${grant.operation}@${resource}`);
  });
  // Two named connections can grant the same operation; the preview counts
  // each capability once.
  return [...new Set(capabilities)];
}
