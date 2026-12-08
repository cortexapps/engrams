---
title: Federated connectors
description: Connect an API that trusts an OpenID Connect identity token, so that engrams stores no secret for it.
sidebar:
  order: 17
---

A federated connector gets its access token from an identity provider, not from a stored
secret. When a session needs the token, engrams signs a short-lived identity token for the
connection. The provider's token endpoint checks the signature against the public keys of
your deployment and returns an access token. The egress proxy adds that access token to the
requests the session makes. engrams stores no client secret, no key, and no password for the
connector.

Use a federated connector for a provider that accepts workload identity federation, such as
Microsoft Entra ID, Okta, Auth0, Keycloak, a cloud security token service, or HashiCorp
Vault.

## Requirements

- `ORCHESTRATOR_PUBLIC_URL` must be a public HTTPS origin. The identity provider reads the
  discovery document and the public keys from it. Until it is set, a federated connector
  shows as available, not connected.
- `ENGRAM_DEPLOYMENT_ID` names this deployment in the `engrams_organization` claim. It
  defaults to the public hostname. If the provider checks this claim, do not change the value
  after you set up the provider.
- The provider's token endpoint must be a public HTTPS URL.

## The issuer

Every deployment is an OpenID Connect issuer at this URL:

```text
https://<your-deployment>/api/v1/oidc
```

The discovery document is at `/api/v1/oidc/.well-known/openid-configuration` and the public
keys are at `/api/v1/oidc/jwks`. Both are public and read-only. The provider must be able to
read them over the internet, so they must not be behind a sign-in page.

Each identity token is signed with RS256, is valid for 300 seconds, and has a unique `jti`.
engrams rotates the signing key every 90 days and keeps the old key published for a further
7 days, so a token signed just before a rotation stays valid. To rotate at once, call
`POST /api/v1/admin/integrations/oidc/rotate`.

## Exchange types

A connector sets one of two standard exchanges in `credential.federated.exchange`.

**`client_assertion`** is the OAuth 2.0 client credentials grant with a JWT client
assertion (RFC 7523). engrams sends the identity token as the `client_assertion`, with the
connector's `clientId` and its `scopes`. Use it for Microsoft Entra ID, Okta, Auth0, and
Keycloak. `clientId` is required.

**`token_exchange`** is OAuth 2.0 token exchange (RFC 8693). engrams sends the identity token
as the `subject_token`, with the `audience`, the `scopes`, and the `requestedTokenType`
(default `urn:ietf:params:oauth:token-type:access_token`). Use it for a cloud security token
service, Vault, or another token exchange service.

## Subject scopes

The `sub` claim of the identity token comes from `credential.federated.subjectScope`. The
provider matches its trust rule on this value, so the scope decides which sessions the
provider can tell apart.

| Scope | `sub` | Use it when |
| --- | --- | --- |
| `connection` (default) | `connection:<connection id>` | One identity for the whole integration. Every session that the integration is granted to gets the same access. |
| `profile` | `profile:<profile id>:connection:<connection id>` | Each profile needs its own access. Add one trust rule in the provider for each profile, and give each one different permissions. |
| `session` | `<session id>` | The provider matches on other claims, or you need a different subject for each session. The provider needs a rule that accepts any subject, such as a claims-matching expression. |

The `profile` subject is at most 92 characters, so it fits a provider limit of 120
characters, such as the one in Entra ID. It includes the connection id, so two connectors
that share an audience never get the same subject.

Calls that engrams makes outside a session use the `connection` scope only.

## Claims

Every identity token has these claims:

| Claim | Value |
| --- | --- |
| `iss` | `https://<your-deployment>/api/v1/oidc` |
| `sub` | The subject from the connector's subject scope. |
| `aud` | The connector's `audience`. |
| `engrams_organization` | The deployment id. |
| `engrams_connection` | The connection id. |
| `engrams_provider` | The connector's provider slug. |
| `engrams_user` | The user who started the session, or `automation`. |
| `engrams_session` | The session id. Only on tokens for a session. |
| `engrams_profile` | The profile id. Only when the session or the test has a profile. |
| `engrams_profile_snapshot` | A hash of the profile as it was when the session started. Only on tokens for a session. |

A provider that can match on more than `iss`, `sub`, and `aud` can use these claims in its
trust rule. The discovery document lists all of them in `claims_supported`.

## Example: Microsoft Graph through Entra ID

This connector calls Microsoft Graph as an Entra ID application. It uses the
`client_assertion` exchange and the `connection` scope.

```json
{
  "provider": "entra_graph",
  "protocol": "http",
  "display": { "name": "Microsoft Graph (federated)", "category": "Identity" },
  "hosts": ["graph.microsoft.com"],
  "credential": {
    "source": "federated",
    "federated": {
      "exchange": "client_assertion",
      "tokenUrl": "https://login.microsoftonline.com/{settings.tenant_id}/oauth2/v2.0/token",
      "audience": "api://AzureADTokenExchange",
      "clientId": "{settings.client_id}",
      "scopes": ["https://graph.microsoft.com/.default"],
      "subjectScope": "connection"
    },
    "injects": [{ "header": "Authorization", "template": "Bearer {}" }]
  },
  "settings": [
    {
      "name": "tenant_id",
      "label": "Entra tenant ID",
      "kind": "string",
      "pattern": "^[0-9a-fA-F-]{36}$",
      "required": true
    },
    {
      "name": "client_id",
      "label": "Application (client) ID",
      "kind": "string",
      "pattern": "^[0-9a-fA-F-]{36}$",
      "required": true
    }
  ],
  "operations": [
    { "grants": ["users:read"], "match": { "method": "GET", "path": "/v1.0/users*" } }
  ],
  "test": { "path": "/v1.0/organization" }
}
```

`{settings.tenant_id}` and `{settings.client_id}` are placeholders. engrams puts the values
of those settings into `tokenUrl`, `clientId`, and `audience` when it signs and exchanges a
token. A single-tenant connector can also use literal values and declare no settings.

The connector stores no secret, so its `injects` entry has no `secretRef`. The `test.path`
is the request that **Test** makes with the access token.

### 1. Register the application in Entra ID

1. In the Microsoft Entra admin center, open **App registrations** and create an
   application. Record the **Application (client) ID** and the **Directory (tenant) ID**.
2. Under **API permissions**, add the Microsoft Graph application permission
   `User.Read.All` and grant admin consent.

### 2. Add the connector

1. Open **Settings → Integrations**, select **Add a custom connector**, and open the
   **Import JSON** tab.
2. Paste the JSON above and select **Import connector**. engrams validates the connector. If
   it refuses it, the dialog shows the reason.
3. On the connector's page, enter the tenant id and the application id under **Instance**,
   and save.

The connector's page now shows **Identity provider setup**: the issuer, the JWKS URI, the
audience, and the subject, each with a copy control.

### 3. Add the federated credential in Entra ID

1. In the application, open **Certificates & secrets → Federated credentials** and select
   **Add credential**.
2. For the scenario, select **Other issuer**.
3. Enter the values from **Identity provider setup**:
   - **Issuer**: `https://<your-deployment>/api/v1/oidc`
   - **Subject identifier**: `connection:<connection id>`, as the page shows it
   - **Audience**: `api://AzureADTokenExchange`
4. Give the credential a name and save it.

Entra ID matches the issuer, the subject, and the audience exactly. A trailing slash or a
different case in the issuer makes the exchange fail.

### 4. Test and grant

1. On the connector's page, select **Test**. engrams signs an identity token, exchanges it at
   the token endpoint, and sends one request to `test.path`. The result shows the provider's
   answer.
2. For a connector with the `profile` scope, select a profile under **Identity provider
   setup** before you test. The profile must grant the connector. The page then shows the
   subject for that profile.
3. Open a profile and grant the connector's operations. Sessions that use the profile get an
   access token for `graph.microsoft.com`.

## Settings

A connector can declare settings that an administrator sets on its page. Each setting has a
`name`, a `label`, and a `kind`:

- `string`: free text. `pattern` is an optional regular expression that the value must
  match.
- `hosts`: a list of exact hostnames. engrams stores them joined by commas. A connector with
  a `hosts` setting can declare `"hosts": []` and get its hosts from the setting.
- `host`: one API host, from a list of `options` or typed when `custom` is set.

A setting is required when it has no `default`, unless it sets `required` to `false`.

## Security notes

- The token endpoint must use `https://`, with no user name or password in the URL. engrams
  refuses an endpoint whose address is private, loopback, link-local, or a cloud metadata
  address. It does not follow redirects, and it limits the time and the size of the response.
- The orchestrator calls the token endpoint. A session never gets the identity token, and
  engrams never adds the token endpoint's host to a session's allow-list. A connector cannot
  inject its header on the token endpoint's host. A session with open egress can reach that
  host, but it has no identity token to exchange.
- The access token goes only to the connector's hosts, and only for requests that match an
  operation the profile grants. If an exchange fails when a session starts, the session gets
  no access token for the connector's hosts. The connector does not add those hosts to the
  session's allow-list, so a profile that denies egress by default keeps them closed.
- engrams never logs identity tokens, access tokens, or the token endpoint's response body.
  An exchange error shows the HTTP status and the OAuth error code only.
- A session keeps the connection settings it started with. A change to the connector or its
  settings applies to new sessions. To stop a running session at once, remove the federated
  credential in the provider or end the session.
