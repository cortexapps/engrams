/** The example federated connector the orchestrator ships as
 * `connectors/examples/entra-graph.json`. Tests parse and render it. */
export const ENTRA_GRAPH_CONNECTOR = {
  provider: "entra_graph",
  protocol: "http",
  display: { name: "Microsoft Graph (federated)", category: "Identity" },
  hosts: ["graph.microsoft.com"],
  credential: {
    source: "federated",
    federated: {
      exchange: "client_assertion",
      tokenUrl: "https://login.microsoftonline.com/{settings.tenant_id}/oauth2/v2.0/token",
      audience: "api://AzureADTokenExchange",
      clientId: "{settings.client_id}",
      scopes: ["https://graph.microsoft.com/.default"],
      subjectScope: "connection",
    },
    injects: [{ header: "Authorization", template: "Bearer {}" }],
  },
  settings: [
    {
      name: "tenant_id",
      label: "Entra Tenant ID",
      kind: "string",
      pattern: "^[0-9a-fA-F-]{36}$",
      required: true,
    },
    {
      name: "client_id",
      label: "Application (Client) ID",
      kind: "string",
      pattern: "^[0-9a-fA-F-]{36}$",
      required: true,
    },
  ],
  operations: [{ grants: ["users:read"], match: { method: "GET", path: "/v1.0/users*" } }],
  test: { path: "/v1.0/organization" },
};
