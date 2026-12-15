//! Resource-bound authorization for delegated and machine clients.
use super::{
    oauth::{validate_key, OAuthManager, OAuthServiceError, ValidatedOAuthBundle},
    oauth_metadata::{bounded, discover, https, pinned},
    oauth_redirect::{pkce_challenge, TokenGrant},
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use engram_core::types::{
    connector_oauth::{
        ConnectorOAuthBundle, ConnectorOAuthKind, ConnectorOAuthRefreshSpec,
        ResourceAuthentication, ResourceClient, TokenRequestBody,
    },
    oauth::{OAuthCredentialKey, OAuthSubjectKind},
};
use engram_crypto::{CredCipher, SealedCred};
use engram_protocol::app;
use rand_core06::{OsRng, RngCore};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Serialize, Deserialize)]
struct Consent {
    state: String,
    provider: String,
    revision: String,
    verifier: String,
    issuer: String,
    require_issuer: bool,
    redirect_uri: String,
    token_url: String,
    scope: String,
    client: ResourceClient,
    expires: chrono::DateTime<chrono::Utc>,
}

#[derive(Serialize, Deserialize)]
struct Envelope {
    wrapped: Vec<u8>,
    nonce: [u8; 12],
    data: Vec<u8>,
    key: String,
}

fn approved_destination(
    approved: Option<&app::McpDestination>,
    metadata: &app::DiscoverMcpAuthorizationResponse,
) -> bool {
    approved.is_some_and(|d| {
        d.resource == metadata.resource
            && d.issuer == metadata.issuer
            && d.authorization_endpoint == metadata.authorization_endpoint
            && d.token_endpoint == metadata.token_endpoint
            && d.registration_endpoint == metadata.registration_endpoint
            && d.revocation_endpoint == metadata.revocation_endpoint
    })
}

fn scopes_valid(scopes: &[String]) -> bool {
    scopes.len() <= 50
        && scopes.iter().all(|s| {
            !s.is_empty()
                && s.len() <= 200
                && s.bytes().all(|b| matches!(b,0x21|0x23..=0x5b|0x5d..=0x7e))
        })
}

fn client_authentication(
    config: app::McpClientAuthentication,
    metadata: &app::DiscoverMcpAuthorizationResponse,
) -> Option<ResourceAuthentication> {
    if !metadata.revocation_endpoint.is_empty()
        && https(&metadata.revocation_endpoint)?.origin()
            != https(&metadata.token_endpoint)?.origin()
    {
        return None;
    }
    let secret_ref = config.secret_ref;
    let name = secret_ref.strip_prefix("mcp.")?;
    if !(1..=120).contains(&name.len())
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
        || config.token_endpoint != metadata.token_endpoint
        || !metadata.client_auth_methods.contains(&config.method)
    {
        return None;
    }
    match config.method.as_str() {
        "client_secret_basic" => Some(ResourceAuthentication::Basic { secret_ref }),
        "client_secret_post" => Some(ResourceAuthentication::Post { secret_ref }),
        "private_key_jwt" => Some(ResourceAuthentication::Assertion {
            secret_ref,
            key_id: config.key_id,
        }),
        _ => None,
    }
}

async fn public_client(
    req: &app::BeginMcpConsentRequest,
    metadata: &app::DiscoverMcpAuthorizationResponse,
) -> Option<String> {
    if !metadata.client_auth_methods.iter().any(|v| v == "none") {
        return None;
    }
    if !req.registered_client_id.is_empty() {
        return Some(req.registered_client_id.clone());
    }
    if metadata.supports_client_metadata && https(&req.client_metadata_url).is_some() {
        return Some(req.client_metadata_url.clone());
    }
    if !req.allow_registration {
        return None;
    }
    let url = https(&metadata.registration_endpoint)?;
    let response = pinned(&url)
        .await?
        .post(url)
        .json(&json!({
            "client_name":"Engrams","redirect_uris":[req.redirect_uri],
            "grant_types":["authorization_code","refresh_token"],"response_types":["code"],
            "token_endpoint_auth_method":"none"
        }))
        .send()
        .await
        .ok()?;
    let registration: Value = bounded(response).await?;
    if registration.get("client_secret").is_some()
        || registration["token_endpoint_auth_method"] != "none"
        || registration["redirect_uris"] != json!([req.redirect_uri])
    {
        return None;
    }
    Some(registration["client_id"].as_str()?.to_owned())
}

impl OAuthManager {
    pub(crate) async fn bound_token(
        &self,
        broker: Option<&super::integrations::RemoteConnectionBroker>,
        provider: &str,
        revision: &str,
        endpoint: &str,
    ) -> Result<super::oauth_refresh::ResolvedConnectorToken, OAuthServiceError> {
        let key = OAuthCredentialKey {
            subject_kind: OAuthSubjectKind::Mcp,
            subject_id: revision.to_owned(),
            provider: provider.to_owned(),
        };
        let row = self
            .meta
            .get_oauth_credential(&key)
            .await?
            .ok_or(OAuthServiceError::NotFound)?;
        let bundle = ConnectorOAuthBundle::from_json(&self.open(&row).await?)
            .map_err(|_| OAuthServiceError::InvalidBundle)?;
        let client = bundle
            .refresh
            .and_then(|spec| spec.native)
            .ok_or(OAuthServiceError::InvalidBundle)?;
        if client.endpoint != endpoint {
            return Err(OAuthServiceError::InvalidBundle);
        }
        if !broker
            .ok_or(OAuthServiceError::Busy)?
            .authorizes(&key)
            .await
        {
            return Err(OAuthServiceError::Disconnected);
        }
        self.resolve_connector_token(&key).await
    }

    pub(crate) async fn begin_mcp_consent(
        &self,
        req: app::BeginMcpConsentRequest,
    ) -> Option<app::BeginMcpConsentResponse> {
        let redirect = reqwest::Url::parse(&req.redirect_uri).ok()?;
        if !(https(&req.redirect_uri).is_some()
            || (redirect.scheme() == "http"
                && matches!(redirect.host_str(), Some("localhost" | "127.0.0.1"))))
            || redirect.query().is_some()
            || redirect.fragment().is_some()
            || !redirect.username().is_empty()
            || redirect.password().is_some()
            || req.issuer.is_empty()
            || !scopes_valid(&req.scopes)
        {
            return None;
        }
        uuid::Uuid::parse_str(&req.revision).ok()?;
        let metadata = discover(app::DiscoverMcpAuthorizationRequest {
            endpoint: req.endpoint.clone(),
            approved_issuer: req.issuer.clone(),
        })
        .await?;
        if !approved_destination(req.approved.as_ref(), &metadata)
            || !metadata.grants.iter().any(|s| s == "authorization_code")
            || (!metadata.scopes.is_empty()
                && req.scopes.iter().any(|s| !metadata.scopes.contains(s)))
        {
            return None;
        }
        let mut url = https(&metadata.authorization_endpoint)?;
        if url.query().is_some() {
            return None;
        }
        let (client_id, authentication, client_auth_method) = match req.authentication {
            Some(config) => {
                if req.allow_registration {
                    return None;
                }
                let method = config.method.clone();
                (
                    req.registered_client_id,
                    Some(client_authentication(config, &metadata)?),
                    method,
                )
            }
            None => (public_client(&req, &metadata).await?, None, "none".into()),
        };
        if client_id.trim().is_empty() || client_id.len() > 4096 {
            return None;
        }
        let mut random = [0u8; 32];
        OsRng.try_fill_bytes(&mut random).ok()?;
        let flow = Consent {
            state: self.entropy.uuid().to_string(),
            provider: req.provider,
            revision: req.revision,
            verifier: URL_SAFE_NO_PAD.encode(random),
            issuer: req.issuer,
            require_issuer: metadata.supports_issuer_parameter,
            redirect_uri: req.redirect_uri,
            token_url: metadata.token_endpoint,
            scope: req.scopes.join(" "),
            client: ResourceClient {
                authentication,
                endpoint: req.endpoint,
                client_id: client_id.clone(),
                revocation_endpoint: metadata.revocation_endpoint,
                resource: metadata.resource.clone(),
            },
            expires: self.clock.now_utc() + chrono::Duration::minutes(10),
        };
        url.query_pairs_mut()
            .append_pair("response_type", "code")
            .append_pair("client_id", &client_id)
            .append_pair("redirect_uri", &flow.redirect_uri)
            .append_pair("resource", &metadata.resource)
            .append_pair("state", &flow.state)
            .append_pair("code_challenge_method", "S256")
            .append_pair("code_challenge", &pkce_challenge(&flow.verifier));
        if !flow.scope.is_empty() {
            url.query_pairs_mut().append_pair("scope", &flow.scope);
        }
        let encrypted = CredCipher::new(self.kek.as_ref())
            .seal(&serde_json::to_vec(&flow).ok()?)
            .await
            .ok()?;
        let sealed_flow = serde_json::to_vec(&Envelope {
            wrapped: encrypted.wrapped_dek,
            nonce: encrypted.nonce,
            data: encrypted.ciphertext,
            key: encrypted.key_id,
        })
        .ok()?;
        Some(app::BeginMcpConsentResponse {
            state: flow.state,
            authorize_url: url.to_string(),
            sealed_flow,
            resource: metadata.resource,
            client_id,
            client_auth_method,
        })
    }

    pub(crate) async fn complete_mcp_consent(
        &self,
        req: app::CompleteMcpConsentRequest,
    ) -> Option<app::CompleteMcpConsentResponse> {
        if req.sealed_flow.len() > 128 * 1024 || req.code.is_empty() || req.code.len() > 8192 {
            return None;
        }
        let envelope: Envelope = serde_json::from_slice(&req.sealed_flow).ok()?;
        let bytes = CredCipher::new(self.kek.as_ref())
            .open(&SealedCred {
                wrapped_dek: envelope.wrapped,
                nonce: envelope.nonce,
                ciphertext: envelope.data,
                key_id: envelope.key,
            })
            .await
            .ok()?;
        let flow: Consent = serde_json::from_slice(&bytes).ok()?;
        if flow.state != req.state
            || self.clock.now_utc() >= flow.expires
            || ((flow.require_issuer || !req.issuer.is_empty()) && req.issuer != flow.issuer)
        {
            return None;
        }
        let key = OAuthCredentialKey {
            subject_kind: OAuthSubjectKind::Mcp,
            subject_id: flow.revision.clone(),
            provider: flow.provider,
        };
        validate_key(&key).ok()?;
        self.store_resource_grant(
            &key,
            flow.client,
            flow.token_url,
            flow.scope,
            vec![
                ("grant_type", "authorization_code".into()),
                ("code", req.code),
                ("code_verifier", flow.verifier),
                ("redirect_uri", flow.redirect_uri),
            ],
            ConnectorOAuthKind::Oauth2AuthorizationCode,
        )
        .await?;
        Some(app::CompleteMcpConsentResponse {
            revision: flow.revision,
        })
    }

    async fn store_resource_grant(
        &self,
        key: &OAuthCredentialKey,
        client: ResourceClient,
        token_url: String,
        scope: String,
        form: Vec<(&str, String)>,
        kind: ConnectorOAuthKind,
    ) -> Option<()> {
        let grant = self
            .resource_grant(&token_url, &client, form, &scope, kind)
            .await
            .ok()?;
        let bundle = ConnectorOAuthBundle {
            v: engram_core::types::connector_oauth::RESOURCE_OAUTH_BUNDLE_VERSION,
            kind,
            access_token: grant.access_token,
            token_type: grant.token_type,
            refresh_token: grant.refresh_token,
            scope: grant.scope,
            obtained_at: self.clock.now_utc(),
            expires_at: grant.expires_at,
            refresh: Some(ConnectorOAuthRefreshSpec {
                native: Some(client),
                token_url,
                client_id_ref: String::new(),
                client_secret_ref: String::new(),
                assertion_key_ref: None,
                subject: None,
                scope: (!scope.is_empty()).then_some(scope),
                body: TokenRequestBody::Form,
            }),
        };
        self.publish_bundle_at(
            key,
            ValidatedOAuthBundle {
                payload: bundle.to_json().ok()?,
                metadata: Default::default(),
                expires_at: bundle.expires_at,
            },
            None,
        )
        .await
        .ok()?;
        Some(())
    }

    pub(crate) async fn grant_mcp_client(
        &self,
        req: app::GrantMcpClientRequest,
    ) -> Option<app::GrantMcpClientResponse> {
        uuid::Uuid::parse_str(&req.revision).ok()?;
        let key = OAuthCredentialKey {
            subject_kind: OAuthSubjectKind::Mcp,
            subject_id: req.revision.clone(),
            provider: req.provider,
        };
        validate_key(&key).ok()?;
        if req.issuer.is_empty()
            || !scopes_valid(&req.scopes)
            || req.client_id.trim().is_empty()
            || req.client_id.len() > 4096
        {
            return None;
        }
        let metadata = discover(app::DiscoverMcpAuthorizationRequest {
            endpoint: req.endpoint.clone(),
            approved_issuer: req.issuer,
        })
        .await?;
        if !approved_destination(req.approved.as_ref(), &metadata)
            || metadata.resource != req.resource
            || !metadata.grants.iter().any(|v| v == "client_credentials")
            || (!metadata.scopes.is_empty()
                && req.scopes.iter().any(|s| !metadata.scopes.contains(s)))
        {
            return None;
        }
        let authentication = Some(client_authentication(
            app::McpClientAuthentication {
                method: req.method,
                secret_ref: req.secret_ref,
                key_id: req.key_id,
                token_endpoint: req.token_endpoint,
            },
            &metadata,
        )?);
        let client = ResourceClient {
            endpoint: req.endpoint,
            revocation_endpoint: metadata.revocation_endpoint,
            resource: metadata.resource,
            client_id: req.client_id,
            authentication,
        };
        let scope = req.scopes.join(" ");
        let mut form = vec![("grant_type", "client_credentials".into())];
        if !scope.is_empty() {
            form.push(("scope", scope.clone()));
        }
        self.store_resource_grant(
            &key,
            client,
            metadata.token_endpoint,
            scope,
            form,
            ConnectorOAuthKind::Oauth2ClientCredentials,
        )
        .await?;
        Some(app::GrantMcpClientResponse {
            revision: req.revision,
        })
    }

    pub(super) async fn revoke_resource(
        &self,
        row: &engram_core::types::oauth::SealedOAuthCredential,
    ) -> Result<(), OAuthServiceError> {
        let bundle = ConnectorOAuthBundle::from_json(&self.open(row).await?)
            .map_err(|_| OAuthServiceError::InvalidBundle)?;
        let Some(spec) = bundle.refresh else {
            return Ok(());
        };
        let Some(client) = spec.native else {
            return Ok(());
        };
        if client.revocation_endpoint.is_empty() {
            return Ok(());
        }
        let url = https(&client.revocation_endpoint).ok_or(OAuthServiceError::InvalidBundle)?;
        // A provisioned client secret is scoped to the reviewed token origin.
        if client.authentication.is_some()
            && Some(url.origin()) != https(&spec.token_url).map(|u| u.origin())
        {
            tracing::warn!("Cannot send confidential revocation to a different origin");
            return Ok(());
        }
        let (token, hint) = match bundle.refresh_token {
            Some(value) => (value, "refresh_token"),
            None => (bundle.access_token, "access_token"),
        };
        let response = self
            .client_request(
                url,
                &client,
                vec![("token", token), ("token_type_hint", hint.into())],
            )
            .await?;
        if !response.status().is_success() {
            return Err(OAuthServiceError::Busy);
        }
        Ok(())
    }

    async fn client_request(
        &self,
        url: reqwest::Url,
        client: &ResourceClient,
        mut form: Vec<(&str, String)>,
    ) -> Result<reqwest::Response, OAuthServiceError> {
        let mut request = pinned(&url)
            .await
            .ok_or(OAuthServiceError::Busy)?
            .post(url.clone());
        match &client.authentication {
            Some(ResourceAuthentication::Basic { secret_ref }) => {
                let secret = self.resolve_org_secret(secret_ref).await?;
                request = request.basic_auth(
                    form_component(&client.client_id),
                    Some(form_component(&secret)),
                );
            }
            Some(ResourceAuthentication::Post { secret_ref }) => {
                form.push(("client_id", client.client_id.clone()));
                form.push(("client_secret", self.resolve_org_secret(secret_ref).await?));
            }
            Some(ResourceAuthentication::Assertion { secret_ref, key_id }) => {
                use jsonwebtoken::{Algorithm, EncodingKey, Header};
                let key = self.resolve_org_secret(secret_ref).await?;
                let encoding = EncodingKey::from_rsa_pem(key.as_bytes())
                    .map_err(|_| OAuthServiceError::InvalidBundle)?;
                let mut header = Header::new(Algorithm::RS256);
                header.kid = (!key_id.is_empty()).then(|| key_id.clone());
                let now = self.clock.now_utc().timestamp();
                let claims = json!({"iss":client.client_id,"sub":client.client_id,"aud":url.as_str(),"jti":self.entropy.uuid().to_string(),"iat":now,"exp":now+60});
                let assertion = jsonwebtoken::encode(&header, &claims, &encoding)
                    .map_err(|_| OAuthServiceError::InvalidBundle)?;
                form.push(("client_id", client.client_id.clone()));
                form.push((
                    "client_assertion_type",
                    "urn:ietf:params:oauth:client-assertion-type:jwt-bearer".into(),
                ));
                form.push(("client_assertion", assertion));
            }
            None => form.push(("client_id", client.client_id.clone())),
        }
        request
            .form(&form)
            .send()
            .await
            .map_err(|_| OAuthServiceError::Busy)
    }

    pub(super) async fn resource_grant(
        &self,
        url: &str,
        client: &ResourceClient,
        mut form: Vec<(&str, String)>,
        scope: &str,
        kind: ConnectorOAuthKind,
    ) -> Result<TokenGrant, OAuthServiceError> {
        let url = https(url).ok_or(OAuthServiceError::InvalidBundle)?;
        form.push(("resource", client.resource.clone()));
        let response = self.client_request(url, client, form).await?;
        let status = response.status();
        let rejected = || {
            OAuthServiceError::Driver(super::oauth::OAuthDriverError {
                code: "token_request_rejected",
                detail: "The issuer rejected the token request".into(),
            })
        };
        if !status.is_success() && status != reqwest::StatusCode::BAD_REQUEST {
            return Err(rejected());
        }
        let value: Value = super::oauth_metadata::bounded_json(response)
            .await
            .ok_or_else(rejected)?;
        if status == reqwest::StatusCode::BAD_REQUEST && value["error"] == "invalid_grant" {
            return Err(OAuthServiceError::Driver(super::oauth::OAuthDriverError {
                code: "invalid_grant",
                detail: "Reconnect the MCP account".into(),
            }));
        }
        if !status.is_success() || value.get("error").is_some() {
            return Err(rejected());
        }
        let mut grant =
            token(value, scope, self.clock.now_utc()).ok_or(OAuthServiceError::InvalidBundle)?;
        if kind == ConnectorOAuthKind::Oauth2ClientCredentials {
            if grant.expires_at.is_none() {
                return Err(OAuthServiceError::InvalidBundle);
            }
            // Machine renewal authenticates the client again.
            grant.refresh_token = None;
        }
        Ok(grant)
    }
}

fn form_component(value: &str) -> String {
    let mut encoded = String::new();
    for byte in value.bytes() {
        match byte {
            b' ' => encoded.push('+'),
            b'*' | b'-' | b'.' | b'_' | b'0'..=b'9' | b'a'..=b'z' | b'A'..=b'Z' => {
                encoded.push(char::from(byte))
            }
            _ => encoded.push_str(&format!("%{byte:02X}")),
        }
    }
    encoded
}

fn token(json: Value, requested: &str, now: chrono::DateTime<chrono::Utc>) -> Option<TokenGrant> {
    let access = json["access_token"].as_str()?;
    if access.is_empty()
        || !access.bytes().all(|b| b.is_ascii_graphic())
        || !json["token_type"].as_str()?.eq_ignore_ascii_case("bearer")
    {
        return None;
    }
    let scope = match json.get("scope") {
        Some(value) => value.as_str()?,
        None => requested,
    };
    if !requested
        .split_ascii_whitespace()
        .all(|s| scope.split_ascii_whitespace().any(|v| v == s))
    {
        return None;
    }
    let expires_at = match json.get("expires_in") {
        Some(value) => {
            let secs = value.as_i64()?;
            if secs <= 0 {
                return None;
            }
            Some(now.checked_add_signed(chrono::Duration::try_seconds(secs)?)?)
        }
        None => None,
    };
    let refresh_token = match json.get("refresh_token") {
        Some(value) => Some(value.as_str().filter(|s| !s.is_empty())?.to_owned()),
        None => None,
    };
    Some(TokenGrant {
        access_token: access.into(),
        token_type: "bearer".into(),
        refresh_token,
        scope: Some(scope.into()),
        expires_at,
        json,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn client_authentication_requires_an_approved_destination_and_method() {
        let metadata = app::DiscoverMcpAuthorizationResponse {
            token_endpoint: "https://issuer.example/token".into(),
            client_auth_methods: vec!["client_secret_basic".into()],
            ..Default::default()
        };
        let mut config = app::McpClientAuthentication {
            method: "client_secret_basic".into(),
            secret_ref: "mcp.example".into(),
            token_endpoint: metadata.token_endpoint.clone(),
            ..Default::default()
        };
        assert!(matches!(
            client_authentication(config.clone(), &metadata),
            Some(ResourceAuthentication::Basic { .. })
        ));
        let mut metadata = metadata;
        metadata.revocation_endpoint = "https://other.example/revoke".into();
        assert!(client_authentication(config.clone(), &metadata).is_none());
        metadata.revocation_endpoint = "https://issuer.example/revoke".into();
        assert!(client_authentication(config.clone(), &metadata).is_some());
        config.method = "client_secret_post".into();
        assert!(client_authentication(config.clone(), &metadata).is_none());
        config.method = "client_secret_basic".into();
        config.token_endpoint.push_str("/other");
        assert!(client_authentication(config.clone(), &metadata).is_none());
        config.token_endpoint = metadata.token_endpoint.clone();
        config.secret_ref = "other.secret".into();
        assert!(client_authentication(config, &metadata).is_none());
    }

    #[test]
    fn basic_encodes_each_component_before_joining() {
        assert_eq!(form_component("a:b +%"), "a%3Ab+%2B%25");
    }

    #[test]
    fn token_requires_bearer_valid_expiry_and_requested_scopes() {
        let now = chrono::DateTime::UNIX_EPOCH;
        let value = json!({"access_token":"fixture","token_type":"Bearer","scope":"read","expires_in":3600});
        assert!(token(value.clone(), "read", now).is_some());
        assert!(token(value.clone(), "write", now).is_none());
        for (name, invalid) in [
            ("expires_in", json!("3600")),
            ("expires_in", json!(i64::MAX)),
            ("expires_in", json!(0)),
            ("token_type", json!("Basic")),
            ("refresh_token", json!(false)),
        ] {
            let mut bad = value.clone();
            bad[name] = invalid;
            assert!(token(bad, "read", now).is_none());
        }
    }

    #[test]
    fn consent_requires_the_reviewed_destinations() {
        let mut metadata = app::DiscoverMcpAuthorizationResponse {
            resource: "https://example.org/mcp".into(),
            issuer: "https://issuer.example.org".into(),
            token_endpoint: "https://issuer.example.org/token".into(),
            ..Default::default()
        };
        let approved = app::McpDestination {
            resource: metadata.resource.clone(),
            issuer: metadata.issuer.clone(),
            token_endpoint: metadata.token_endpoint.clone(),
            ..Default::default()
        };
        assert!(!approved_destination(None, &metadata));
        assert!(approved_destination(Some(&approved), &metadata));
        metadata.token_endpoint.push_str("/new");
        assert!(!approved_destination(Some(&approved), &metadata));
        metadata.token_endpoint.clone_from(&approved.token_endpoint);
        metadata.resource.push_str("/other");
        assert!(!approved_destination(Some(&approved), &metadata));
    }
}
