---
title: MCP integrations
description: Connect remote HTTP and local stdio MCP servers to sessions and automations with proxy-enforced tool grants and native OAuth.
sidebar:
  order: 19
---

engrams supports Model Context Protocol (MCP) servers inside the same connector and profile
model as CLI and REST integrations. A connector can expose a CLI surface, an MCP surface, or
both (for example, the built-in Datadog and Linear connectors support both).

## How MCP runs in a session

The orchestrator resolves each granted connection once at launch and freezes the server
descriptors, bundles, and egress policy into the session. The harness receives only public
settings and placeholder credentials.

- **Remote HTTP MCP servers.** The host egress proxy enforces the server endpoint and the
  JSON-RPC tool policy before injecting credentials. Public servers use credential-free
  gates. Responses to `tools/list` advertise only the tools the profile grants, and direct
  `tools/call` requests pass the same check.
- **Local stdio MCP servers.** Claude Code and Codex start stdio programs directly inside the
  sandbox. Tool visibility inside the harness acts as a model guardrail, while the host
  egress proxy enforces the program's outbound HTTPS requests and injects any upstream
  credentials.

Both Claude Code and Codex support MCP tools in Build mode and in Plan mode.

## Choose a surface on a profile

In the profile editor, each connector that ships both surfaces lets you choose:

| Surface | What the session gets |
| --- | --- |
| `cli` | The connector's bundled CLI and REST or GraphQL egress rules. |
| `mcp` | The connector's MCP server configuration and MCP tool rules. |
| `both` | Both surfaces, when a provider splits capabilities across CLI and MCP (for example, Datadog Continuous Profiler tools on MCP alongside CLI commands). |

The profile editor's session policy preview shows the exact tools, hosts, and credential
sources the session will receive.

## Native HTTP MCP OAuth

A native HTTP MCP server can authenticate with OAuth 2.0 discovery, dynamic client
registration or a confidential client, and short-lived access tokens. Each account belongs to
one connection and one owner:

- **Personal accounts.** Interactive sessions launched by a person can use that person's own
  MCP account, authorized under Settings → Credentials. Unattended runs (schedules, webhooks,
  and automations) never use a personal account.
- **Organization accounts.** An administrator can authorize a dedicated user account for
  shared use (when the provider supports offline access) or configure a machine
  client-credentials grant if the issuer permits it. Both interactive and unattended runs can
  use an organization account when permitted by the profile.
- **Public endpoints.** Require no account binding. Profile tool grants and host egress rules
  still apply.

When a deployment sits behind an identity-aware proxy (such as GCP IAP), exempt the client
metadata path prefix `/api/v1/mcp/client/` on the app host so authorization servers can read
the public client document (see `deploy/helm/engram/values-iap.yaml.example`).

## Tool discovery

Administrators can run bounded tool discovery from Settings → Integrations when configuring
an MCP connector. The coordinator resolves credentials for discovery on the control plane;
the guest VM never runs discovery with integration credentials. Tool discovery populates the
available tool list, while profile grants still control which tools a session may call.

## Security and token lifetime

- **No raw tokens in the VM.** The coordinator seals OAuth verifiers and tokens under the
  deployment master key. The egress proxy injects the real bearer token outside the VM.
- **Short host leases.** Hosts renew MCP access through the coordinator, which checks the
  active account revision, connection, and owner with the orchestrator before issuing or
  renewing access. Each host lease lasts at most five minutes and never exceeds the token
  lifetime.
- **Revocation and child sessions.** Each session pins the account revision and powers it
  launched with. Child sessions verify the original account before reusing a parent launch
  snapshot. Revoking or rotating an account stops renewals within the lease window.
