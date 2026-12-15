//! Resource-bound authorization for public OAuth clients.
use super::{
    oauth::{validate_key, OAuthManager, OAuthServiceError, ValidatedOAuthBundle},
    oauth_metadata::{bounded, discover, https, pinned},
    oauth_redirect::{pkce_challenge, TokenGrant},
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use engram_core::types::{
    connector_oauth::{
        ConnectorOAuthBundle, ConnectorOAuthKind, ConnectorOAuthRefreshSpec, ResourceClient,
        TokenRequestBody,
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

fn scopes_valid(scopes: &[String]) -> bool {
    scopes.len() <= 50
        && scopes.iter().all(|s| {
            !s.is_empty()
                && s.len() <= 200
                && s.bytes().all(|b| matches!(b,0x21|0x23..=0x5b|0x5d..=0x7e))
        })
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
        if !metadata.grants.iter().any(|s| s == "authorization_code")
            || (!metadata.scopes.is_empty()
                && req.scopes.iter().any(|s| !metadata.scopes.contains(s)))
        {
            return None;
        }
        let mut url = https(&metadata.authorization_endpoint)?;
        if url.query().is_some() {
            return None;
        }
        let client_id = public_client(&req, &metadata).await?;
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
                endpoint: req.endpoint,
                client_id: client_id.clone(),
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
        let grant = self
            .resource_grant(
                &flow.token_url,
                &flow.client,
                vec![
                    ("grant_type", "authorization_code".into()),
                    ("code", req.code),
                    ("code_verifier", flow.verifier),
                    ("redirect_uri", flow.redirect_uri),
                ],
                &flow.scope,
            )
            .await
            .ok()?;
        let bundle = ConnectorOAuthBundle {
            v: engram_core::types::connector_oauth::RESOURCE_OAUTH_BUNDLE_VERSION,
            kind: ConnectorOAuthKind::Oauth2AuthorizationCode,
            access_token: grant.access_token,
            token_type: grant.token_type,
            refresh_token: grant.refresh_token,
            scope: grant.scope,
            obtained_at: self.clock.now_utc(),
            expires_at: grant.expires_at,
            refresh: Some(ConnectorOAuthRefreshSpec {
                native: Some(flow.client),
                token_url: flow.token_url,
                client_id_ref: String::new(),
                client_secret_ref: String::new(),
                assertion_key_ref: None,
                subject: None,
                scope: None,
                body: TokenRequestBody::Form,
            }),
        };
        self.publish_bundle_at(
            &key,
            ValidatedOAuthBundle {
                payload: bundle.to_json().ok()?,
                metadata: Default::default(),
                expires_at: bundle.expires_at,
            },
            None,
        )
        .await
        .ok()?;
        Some(app::CompleteMcpConsentResponse {
            revision: flow.revision,
        })
    }

    pub(super) async fn resource_grant(
        &self,
        url: &str,
        client: &ResourceClient,
        mut form: Vec<(&str, String)>,
        scope: &str,
    ) -> Result<TokenGrant, OAuthServiceError> {
        let url = https(url).ok_or(OAuthServiceError::InvalidBundle)?;
        form.push(("resource", client.resource.clone()));
        form.push(("client_id", client.client_id.clone()));
        let response = pinned(&url)
            .await
            .ok_or(OAuthServiceError::Busy)?
            .post(url)
            .form(&form)
            .send()
            .await
            .map_err(|_| OAuthServiceError::Busy)?;
        let value: Value = bounded(response).await.ok_or(OAuthServiceError::Busy)?;
        token(value, scope, self.clock.now_utc()).ok_or(OAuthServiceError::InvalidBundle)
    }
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
}
