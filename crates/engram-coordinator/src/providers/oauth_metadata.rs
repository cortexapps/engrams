//! Public authorization metadata. No stored credentials accompany these requests.
use engram_egress_proxy::{SystemResolver, UpstreamResolver};
use engram_protocol::app::{
    DiscoverMcpAuthorizationRequest as Request, DiscoverMcpAuthorizationResponse as Response,
};
use reqwest::{Client, Url};
use serde::Deserialize;
use std::time::Duration;

#[derive(Deserialize)]
struct Resource {
    resource: String,
    authorization_servers: Vec<String>,
    #[serde(default)]
    scopes_supported: Option<Vec<String>>,
}

#[derive(Deserialize)]
struct Server {
    issuer: String,
    token_endpoint: String,
    #[serde(default)]
    authorization_endpoint: String,
    #[serde(default)]
    registration_endpoint: String,
    #[serde(default)]
    revocation_endpoint: String,
    #[serde(default)]
    client_id_metadata_document_supported: bool,
    #[serde(default)]
    authorization_response_iss_parameter_supported: bool,
    #[serde(default)]
    code_challenge_methods_supported: Vec<String>,
    #[serde(default)]
    response_types_supported: Vec<String>,
    grant_types_supported: Option<Vec<String>>,
    token_endpoint_auth_methods_supported: Option<Vec<String>>,
    #[serde(default)]
    scopes_supported: Vec<String>,
}

pub(super) fn https(value: &str) -> Option<Url> {
    if value.len() > 4096 {
        return None;
    }
    let url = Url::parse(value).ok()?;
    (url.scheme() == "https"
        && url.domain().is_some()
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none()
        && (url.as_str() == value || url.origin().ascii_serialization() == value))
        .then_some(url)
}

#[cfg(test)]
mod machine_fixture;

pub(super) async fn pinned(url: &Url) -> Option<Client> {
    let host = url.domain()?;
    #[cfg(test)]
    if host == machine_fixture::HOST {
        return machine_fixture::CLIENT.try_with(Clone::clone).ok();
    }
    let addr = SystemResolver.resolve(host, 443).await.ok()?;
    engram_tls::client_builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .resolve(host, addr)
        .timeout(Duration::from_secs(5))
        .build()
        .ok()
}

async fn document<T: serde::de::DeserializeOwned>(url: Url) -> Option<T> {
    let response = pinned(&url)
        .await?
        .get(url)
        .header("accept", "application/json")
        .send()
        .await
        .ok()?;
    bounded(response).await
}

pub(super) async fn bounded<T: serde::de::DeserializeOwned>(
    response: reqwest::Response,
) -> Option<T> {
    if !response.status().is_success() {
        return None;
    }
    bounded_json(response).await
}

pub(super) async fn bounded_json<T: serde::de::DeserializeOwned>(
    mut response: reqwest::Response,
) -> Option<T> {
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if body.len() + chunk.len() > 128 * 1024 {
            return None;
        }
        body.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&body).ok()
}

fn well_known(base: &Url, kind: &str) -> Url {
    let mut url = base.clone();
    url.set_query(None);
    let path = if base.path() == "/" { "" } else { base.path() };
    url.set_path(&format!("/.well-known/{kind}{path}"));
    url
}

fn select_issuer(endpoint: &Url, resource: &Resource, approved: &str) -> Option<Url> {
    let audience = https(&resource.resource)?;
    let path = audience.path().trim_end_matches('/');
    if audience.origin() != endpoint.origin()
        || (audience.query().is_some() && audience.query() != endpoint.query())
        || !(endpoint.path() == path || endpoint.path().strip_prefix(path)?.starts_with('/'))
    {
        return None;
    }
    let issuer = match resource.authorization_servers.as_slice() {
        [one] if approved.is_empty() => one,
        many => many.iter().find(|s| s.as_str() == approved)?,
    };
    let url = https(issuer)?;
    url.query().is_none().then_some(url)
}

fn verified(resource: Resource, server: Server, approved: &str) -> Option<Response> {
    if !resource.authorization_servers.contains(&server.issuer)
        || (!approved.is_empty() && server.issuer != approved)
    {
        return None;
    }
    let mut grants = server
        .grant_types_supported
        .unwrap_or_else(|| vec!["authorization_code".into()]);
    grants.retain(|grant| match grant.as_str() {
        "authorization_code" => {
            !server.authorization_endpoint.is_empty()
                && server
                    .code_challenge_methods_supported
                    .iter()
                    .any(|s| s == "S256")
                && server.response_types_supported.iter().any(|s| s == "code")
        }
        "client_credentials" | "refresh_token" => true,
        _ => false,
    });
    if !grants.iter().any(|g| g != "refresh_token") {
        return None;
    }
    https(&server.token_endpoint)?;
    for url in [
        &server.authorization_endpoint,
        &server.registration_endpoint,
        &server.revocation_endpoint,
    ] {
        if !url.is_empty() {
            https(url)?;
        }
    }
    Some(Response {
        issuer: server.issuer,
        resource: resource.resource,
        authorization_endpoint: server.authorization_endpoint,
        token_endpoint: server.token_endpoint,
        registration_endpoint: server.registration_endpoint,
        revocation_endpoint: server.revocation_endpoint,
        supports_client_metadata: server.client_id_metadata_document_supported,
        supports_issuer_parameter: server.authorization_response_iss_parameter_supported,
        grants,
        client_auth_methods: server
            .token_endpoint_auth_methods_supported
            .unwrap_or_else(|| vec!["client_secret_basic".into()]),
        scopes: resource.scopes_supported.unwrap_or(server.scopes_supported),
    })
}

// Only use a Bearer challenge from the configured resource. Never forward
// authorization headers or cookies when following the metadata reference.
async fn challenged_document(endpoint: Url) -> Option<Resource> {
    let response = pinned(&endpoint)
        .await?
        .get(endpoint)
        .header("accept", "text/event-stream")
        .send()
        .await
        .ok()?;
    if response.status() != reqwest::StatusCode::UNAUTHORIZED {
        return None;
    }
    let challenge = response.headers().get("www-authenticate")?.to_str().ok()?;
    let (scheme, params) = challenge.split_once(' ')?;
    if !scheme.eq_ignore_ascii_case("bearer") {
        return None;
    }
    let mut metadata = None;
    for param in params.split(',') {
        let (key, quoted) = param.trim().split_once('=')?;
        let value = quoted.strip_prefix('"')?.strip_suffix('"')?;
        if value.contains(['"', '\\']) {
            return None;
        }
        if key.eq_ignore_ascii_case("resource_metadata")
            && metadata.replace(https(value)?).is_some()
        {
            return None;
        }
    }
    document(metadata?).await
}

async fn resource_document(endpoint: &Url) -> Option<Resource> {
    if let Some(doc) = document(well_known(endpoint, "oauth-protected-resource")).await {
        return Some(doc);
    }
    if endpoint.path() != "/" {
        if let Some(doc) = document(
            endpoint
                .join("/.well-known/oauth-protected-resource")
                .ok()?,
        )
        .await
        {
            return Some(doc);
        }
    }
    challenged_document(endpoint.clone()).await
}

async fn lookup(req: Request) -> Option<Response> {
    let endpoint = https(&req.endpoint)?;
    let resource = resource_document(&endpoint).await?;
    let issuer = select_issuer(&endpoint, &resource, &req.approved_issuer)?;
    let mut urls = vec![
        well_known(&issuer, "oauth-authorization-server"),
        well_known(&issuer, "openid-configuration"),
    ];
    if issuer.path() != "/" {
        let mut oidc = issuer.clone();
        oidc.set_path(&format!(
            "{}/.well-known/openid-configuration",
            issuer.path().trim_end_matches('/')
        ));
        urls.push(oidc);
    }
    for url in urls {
        if let Some(server) = document(url).await {
            let result = verified(resource, server, &req.approved_issuer)?;
            for endpoint in [
                &result.authorization_endpoint,
                &result.token_endpoint,
                &result.registration_endpoint,
                &result.revocation_endpoint,
            ] {
                if !endpoint.is_empty() {
                    pinned(&https(endpoint)?).await?;
                }
            }
            return Some(result);
        }
    }
    None
}

pub(crate) async fn discover(req: Request) -> Option<Response> {
    tokio::time::timeout(Duration::from_secs(15), lookup(req))
        .await
        .ok()
        .flatten()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn resource() -> Resource {
        Resource {
            resource: "https://service.example/mcp".into(),
            authorization_servers: vec!["https://issuer.example".into()],
            scopes_supported: None,
        }
    }

    #[test]
    fn resource_and_issuer_are_bound() {
        let endpoint = https("https://service.example/mcp?tools=read").unwrap();
        let mut doc = resource();
        assert_eq!(
            well_known(&endpoint, "oauth-protected-resource").as_str(),
            "https://service.example/.well-known/oauth-protected-resource/mcp"
        );
        assert!(select_issuer(&endpoint, &doc, "").is_some());
        assert!(select_issuer(&https("https://service.example/mcp2").unwrap(), &doc, "").is_none());
        assert!(select_issuer(&https("https://other.example/mcp").unwrap(), &doc, "").is_none());
        doc.authorization_servers
            .push("https://other.example".into());
        assert!(select_issuer(&endpoint, &doc, "").is_none());
        assert!(select_issuer(&endpoint, &doc, "https://issuer.example").is_some());
        assert!(select_issuer(&endpoint, &doc, "https://wrong.example").is_none());
    }

    proptest::proptest! {
        #[test]
        fn arbitrary_metadata_cannot_change_origin(path in ".{0,256}", value in ".{0,256}") {
            let mut doc = resource();
            doc.resource = value;
            if let Some(url) = https(&format!("https://service.example/{path}")) {
                if select_issuer(&url,&doc,"").is_some() {
                    proptest::prop_assert_eq!(url.origin(),https(&doc.resource).unwrap().origin());
                }
            }
        }
    }

    #[test]
    fn consent_requires_s256_and_exact_issuer() {
        let mut raw = serde_json::json!({"issuer":"https://issuer.example","authorization_endpoint":"https://issuer.example/connect","token_endpoint":"https://issuer.example/token","response_types_supported":["code"]});
        let check = |v| verified(resource(), serde_json::from_value(v).unwrap(), "");
        assert!(check(raw.clone()).is_none());
        raw["code_challenge_methods_supported"] = serde_json::json!(["S256"]);
        assert!(check(raw.clone()).is_some());
        raw["issuer"] = serde_json::json!("https://issuer.example/");
        assert!(check(raw).is_none());
        for bad in [
            "http://issuer.example",
            "https://user@issuer.example",
            "https://127.0.0.1",
            "https://issuer.example/#frag",
            "https://issuer.example:8443",
        ] {
            assert!(https(bad).is_none());
        }
    }
}
