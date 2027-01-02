---
title: Egress and secret brokering
description: Every VM's traffic goes through a proxy on its host; credentials are injected there, so an agent can call an API without ever holding the key.
sidebar:
  order: 5
---

An agent in a session can reach the network only through a proxy on the host that runs its
VM. The proxy decides, per session, which hosts are reachable, and for the services you have
connected it inserts the credential into each request on its way out. The VM never holds a
key it could leak, log, or commit.

## How traffic leaves a VM

There is no proxy setting inside the VM and nothing for an agent to bypass. The host
redirects every VM's TLS on port 443 and its DNS to the proxy, and drops everything else:
other ports, other VMs, and the private address ranges. A session's policy is registered
with the proxy before its agent starts, so no request can slip out ahead of it.

On the Apple Virtualization backend, which runs sessions on a Mac for development, the host
cannot filter a VM's traffic. The VM's init adds the redirect inside the VM with `iptables`
instead, so the image must contain it. A VM that cannot add the redirect stops at boot, and
its session does not start; it never runs with open egress. A root process in the VM can
remove the redirect, so this is not isolation. Production isolation is Firecracker.

For a DNS query outside the allow-list the proxy answers as if the name did not exist. For a
TLS connection to a host that is not allowed, it closes the connection without sending a
byte, so a blocked call never looks like a success to the agent; `curl` reports an empty
reply. Responses from allowed hosts pass through unchanged, so an upstream 401 is a 401.

The proxy is a node-local daemon that outlives the host agent, so a host roll or an upgrade
does not cut a session's open streams to a model API.

## What a session may reach

The policy comes from the profile. New profiles deny by default, and most of what a session
needs is opened for it:

- The **harness** declares the hosts it must reach, the model API and its telemetry, and
  they are merged in.
- Every **integration the profile grants** opens that service's hosts.
- Anything else goes under **Add extra hosts** in the profile editor's Network section:
  exact hostnames, or patterns with one leading wildcard label such as
  `*.githubusercontent.com`.

The profile editor shows the result beside the form, and the task composer shows the same
receipt before a person launches. A block in an automation can narrow a session further, to
a deny-by-default network with no profile secrets, which is how the pull request reviewer
runs.

![The profile editor, with the session policy panel listing powers, reachable hosts, and credentials](../../../../assets/screenshots/profile-editor.png)

Three things are refused regardless of the allow-list:

- **Private and reserved IP addresses.** The proxy refuses to connect to any allow-listed
  hostname whose DNS name resolves to a loopback, private (RFC 1918, CGNAT), link-local,
  metadata, or other reserved address. No setting turns this off.
- **Google credential-exchange endpoints.** They are blocked even under a broad
  `*.googleapis.com` pattern, because a service account key that reached them could mint
  tokens the policy never granted.
- **DNS-over-HTTPS resolvers.** If you allow a DNS-over-HTTPS resolver, VMs can resolve any
  name through it, so do not allow-list one.

## TLS

The proxy sees the hostname at the start of each TLS connection and takes one of two paths.
An allowed host with nothing to broker is passed through as an opaque byte stream: the proxy
never decrypts it. A host with a brokered credential is terminated at the proxy with a
certificate minted for that hostname and signed by a certificate authority every session
image trusts. The authority is the same across the whole deployment, so a session that
migrates to another host keeps trusting the proxy there; the deployment guides cover where
its key lives on each cloud.

## Brokered credentials

A **connector** describes a service: the hosts it lives on, the header that carries its
credential, and the operations an agent may perform — as HTTP method and path patterns,
GraphQL operations, or MCP tools. engrams ships 31 built-in connectors and you can add your
own. Connectors can expose a CLI surface, an MCP surface, or both; see
[MCP integrations](../../guides/mcp-integrations/) for remote HTTP and local stdio MCP
servers, native OAuth, and per-tool allow-listing.

When a profile grants a connector, the credential stays sealed in the org secret store. At
session start the coordinator unseals it and hands it to the host's proxy along with the
policy. Each matching request is rewritten on the way out: the proxy strips any header of
the same name the agent supplied and inserts the real one. A request to a connector's host
whose shape matches none of its operations is refused with HTTP `403` and a JSON body naming
the rejected request. Inside the VM, a connector's CLI runs with a placeholder token that
the proxy replaces; the agent is told not to log in.

**Git authentication** goes through the same proxy. For a session with GitHub access, the
proxy intercepts `github.com` and injects the session's GitHub credential (an App
installation token, user OAuth or personal token, connector OAuth token, federated token, or
static secret); the guest holds no git credential and no credential helper. Any git
credential the guest sends is overwritten, responses from `github.com` are not compressed,
and clients that use their own certificate store (such as a JVM) must trust the session CA.
If a session's profile grants no `github` capability or its GitHub credential cannot be
minted, every request to `github.com` returns HTTP `503` (including public clones).

A **profile secret** works one of two ways. Literal puts the value in the session's
environment. Broker puts a placeholder there and substitutes the value at the proxy, only on
the hosts that secret is allowed to reach; a placeholder that appears in a request to any
other host drops the connection. API callers can also pass a one-session header credential
through `session_value` in `integration_policy_json`: the coordinator seals the value for
that session only, keeps it out of the guest environment, and has the proxy inject it as the
configured header.

Credentials that expire, such as OAuth tokens and the GitHub App's installation tokens, are
refreshed by the proxy itself before they go stale.

### Whose credential

A profile grant can name the organization's connection or the launching person's own. With
the second, a session started by a person who has connected their Slack, GitHub, Linear,
Sentry, or Cortex account runs those integrations as them, and a session by someone who has not gets
those integrations switched off, never the org credential. Sessions started by a schedule or
a webhook always use the organization's. A disconnected personal account stops working in
live sessions within a day.

## What you can see

The host logs every brokered request: the session, the host, the method, the path without
its query string, and whether it was allowed, never the credential or the body. Side
effects on connected services surface in the session's transcript as integration events, so
a pull request or a Slack message an agent created is visible where the conversation is.

## Capture VMs

The VM that runs an image's warm hook gets a policy of its own, set with the hook: no
network by default, an allow-list, or open egress for a development image where no agent
runs. It never gets brokered credentials; the warm capture env is its only secret-bearing
input.

## Custom connectors

Settings → Integrations → Add a custom connector takes a provider slug, a category and an
icon, the hosts it opens, one or more credential headers with their templates and the org
secret each one reads, the operations as method and path patterns or GraphQL operations, and
optionally a CLI binary to stage into sessions that grant it. The token is sealed as an org
secret and injected at the proxy like the built-ins. A custom connector cannot replace a
built-in one.

A connector gets its credential from one of three sources: an org secret or an OAuth token
the proxy injects, a token engrams mints from sealed fields (the built-in GitHub App, for
example), or a federated token. A federated connector stores no secret. engrams signs a
short-lived identity token, the provider's token endpoint exchanges it for an access token,
and the proxy injects that token. The **Import JSON** tab of the same dialog adds a
federated connector; see [Federated connectors](../../guides/federated-connectors/).
