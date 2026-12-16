//! Admin tool discovery uses one pinned public destination and one credential resolution.
use super::{apply_credential, SharedState};
use base64::Engine;
use engram_egress_proxy::{SystemResolver, UpstreamResolver};
use engram_protocol::app;
use reqwest::{
    header::{HeaderValue, ACCEPT, CONTENT_TYPE},
    Client,
};
use serde_json::{json, Value};
use std::{collections::HashSet, time::Duration};

const MAX_BYTES: usize = 2 * 1024 * 1024;

pub(crate) async fn discover(
    state: &SharedState,
    req: app::IntegrationOpServiceDiscoverMcpToolsRequest,
) -> Result<app::DiscoverMcpToolsResponse, tonic::Code> {
    if !crate::admission::mcp_enabled() {
        return Err(tonic::Code::Unimplemented);
    }
    tokio::time::timeout(Duration::from_secs(20), async {
        let (http, base, needles) = prepare(state, req)
            .await
            .ok_or(tonic::Code::InvalidArgument)?;
        list_tools(http, base, needles).await
    })
    .await
    .unwrap_or(Err(tonic::Code::DeadlineExceeded))
}

struct Discovery {
    http: Client,
    base: reqwest::Request,
    session: Option<HeaderValue>,
    version: Option<String>,
    remaining: usize,
}

impl Discovery {
    async fn send(&mut self, body: Value) -> Result<Value, tonic::Code> {
        let mut request = self.base.try_clone().ok_or(tonic::Code::InvalidArgument)?;
        *request.body_mut() = Some(body.to_string().into());
        let headers = request.headers_mut();
        if let Some(session) = &self.session {
            headers.insert("mcp-session-id", session.clone());
        }
        if let Some(version) = &self.version {
            headers.insert(
                "mcp-protocol-version",
                version.parse().map_err(|_| tonic::Code::DataLoss)?,
            );
        }
        let response = self
            .http
            .execute(request)
            .await
            .map_err(|_| tonic::Code::Unavailable)?;
        if matches!(response.status().as_u16(), 401 | 403) {
            return Err(tonic::Code::PermissionDenied);
        }
        if !response.status().is_success() {
            return Err(tonic::Code::FailedPrecondition);
        }
        self.decode_response(response, &body)
            .await
            .ok_or(tonic::Code::DataLoss)
    }

    async fn decode_response(
        &mut self,
        mut response: reqwest::Response,
        body: &Value,
    ) -> Option<Value> {
        if body.get("id").is_none() {
            return (response.status().as_u16() == 202).then_some(Value::Null);
        }
        if self.version.is_none() {
            self.session = response.headers().get("mcp-session-id").cloned();
        }
        let mime = response
            .headers()
            .get(CONTENT_TYPE)?
            .to_str()
            .ok()?
            .split(';')
            .next()?
            .trim()
            .to_ascii_lowercase();
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.ok()? {
            self.remaining = self.remaining.checked_sub(chunk.len())?;
            if mime == "text/event-stream" {
                for &byte in chunk.iter() {
                    bytes.push(byte);
                    if bytes.ends_with(b"\n\n") || bytes.ends_with(b"\r\n\r\n") {
                        if let Some(result) = decode(&bytes, &mime, &body["id"]) {
                            return Some(result);
                        }
                        bytes.clear();
                    }
                }
            } else {
                bytes.extend_from_slice(&chunk);
            }
        }
        decode(&bytes, &mime, &body["id"])
    }
}

fn decode(bytes: &[u8], mime: &str, id: &Value) -> Option<Value> {
    if !matches!(mime, "application/json" | "text/event-stream")
        || (mime == "application/json") != bytes.trim_ascii_start().starts_with(b"{")
    {
        return None;
    }
    engram_egress_proxy::mcp::result(bytes, id)
}

async fn prepare(
    state: &SharedState,
    req: app::IntegrationOpServiceDiscoverMcpToolsRequest,
) -> Option<(Client, reqwest::Request, Vec<String>)> {
    let host = &req.host;
    let path = &req.endpoint;
    if host.is_empty()
        || !host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.'))
        || !path.starts_with('/')
        || path.starts_with("//")
        || path.contains(['#', '\\', '*'])
    {
        return None;
    }
    let url = reqwest::Url::parse(&format!("https://{host}{path}")).ok()?;
    if url.domain() != Some(host.as_str()) || url.as_str() != format!("https://{host}{path}") {
        return None;
    }
    let address = SystemResolver.resolve(host, 443).await.ok()?;
    let http = engram_tls::client_builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .resolve(host, address)
        .build()
        .ok()?;
    let mut builder = http
        .post(url)
        .header(ACCEPT, "application/json, text/event-stream")
        .header(CONTENT_TYPE, "application/json");
    let spec = req.credential?;
    if !matches!(
        spec.source.as_str(),
        "inject" | "mint" | "none" | "oauth_binding"
    ) || spec.injects.iter().any(|i| {
        matches!(
            i.header.to_ascii_lowercase().as_str(),
            "host"
                | "connection"
                | "content-length"
                | "transfer-encoding"
                | "accept"
                | "content-type"
                | "mcp-session-id"
                | "mcp-protocol-version"
        )
    }) {
        return None;
    }
    if spec.source == "oauth_binding" {
        let token = state
            .providers
            .oauth
            .bound_token(
                state.providers.integrations.remote(),
                &req.provider,
                &req.binding_revision,
                &format!("https://{host}{path}"),
            )
            .await
            .ok()?;
        if token
            .expires_at
            .is_some_and(|at| at <= state.services.clock.now_utc())
        {
            return None;
        }
        builder = builder.bearer_auth(token.secret);
    } else if spec.source != "none" {
        builder = apply_credential(state, &req.provider, &spec, builder)
            .await
            .ok()?;
    }
    let base = builder.build().ok()?;
    let protected: Vec<_> = base
        .headers()
        .iter()
        .filter(|(k, _)| **k != ACCEPT && **k != CONTENT_TYPE)
        .map(|(_, v)| v.to_str().ok())
        .collect::<Option<Vec<_>>>()?;
    let mut needles = Vec::new();
    for value in protected {
        needles.push(value.to_owned());
        if let Some((_, token)) = value.split_once(' ') {
            needles.push(token.to_owned());
        }
        if let Some(encoded) = value.strip_prefix("Basic ") {
            let decoded = String::from_utf8(
                base64::engine::general_purpose::STANDARD
                    .decode(encoded)
                    .ok()?,
            )
            .ok()?;
            needles.push(decoded.split_once(':')?.1.to_owned());
        }
        for inject in &spec.injects {
            if let Some((left, right)) = inject.template.split_once("{}") {
                if let Some(secret) = value.strip_prefix(left).and_then(|s| s.strip_suffix(right)) {
                    needles.push(secret.to_owned());
                }
            }
        }
    }
    Some((http, base, needles))
}

pub(in crate::providers) async fn list_tools(
    http: Client,
    base: reqwest::Request,
    needles: Vec<String>,
) -> Result<app::DiscoverMcpToolsResponse, tonic::Code> {
    let mut client = Discovery {
        http,
        base,
        remaining: MAX_BYTES,
        version: None,
        session: None,
    };
    let init=client.send(json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"engrams","version":"1"}}})).await?;
    let version = init["protocolVersion"]
        .as_str()
        .ok_or(tonic::Code::DataLoss)?;
    if !matches!(version, "2025-11-25" | "2025-06-18" | "2025-03-26") {
        return Err(tonic::Code::DataLoss);
    }
    client.version = Some(version.to_owned());
    client
        .send(json!({"jsonrpc":"2.0","method":"notifications/initialized"}))
        .await?;
    let mut params = json!({});
    let mut tools = vec![];
    let mut seen = HashSet::new();
    for id in 2..=17 {
        let page = client
            .send(json!({"jsonrpc":"2.0","id":id,"method":"tools/list","params":params}))
            .await?;
        for tool in page["tools"].as_array().ok_or(tonic::Code::DataLoss)? {
            let name = tool["name"].as_str().ok_or(tonic::Code::DataLoss)?;
            let description = tool["description"].as_str().unwrap_or("");
            if !engram_egress_proxy::mcp::valid_pattern(name)
                || name.contains('*')
                || !seen.insert(name.to_owned())
                || tools.len() >= 1024
                || description.len() > 8192
                || needles
                    .iter()
                    .any(|n| !n.is_empty() && (name.contains(n) || description.contains(n)))
            {
                return Err(tonic::Code::DataLoss);
            }
            tools.push(app::DiscoveredMcpTool {
                input_schema_json: inspect_schema(&tool["inputSchema"], &needles)?,
                name: name.into(),
                description: description.into(),
                read_only_hint: tool["annotations"]["readOnlyHint"] == true,
            });
        }
        match page.get("nextCursor") {
            None => return Ok(app::DiscoverMcpToolsResponse { tools }),
            Some(cursor) => {
                params = json!({"cursor":cursor.as_str().ok_or(tonic::Code::DataLoss)?})
            }
        }
    }
    Err(tonic::Code::ResourceExhausted)
}

// Inspect decoded keys and strings before JSON escaping can obscure credential matches.
fn inspect_schema(schema: &Value, needles: &[String]) -> Result<String, tonic::Code> {
    fn reflects(value: &Value, secret: &str) -> bool {
        match value {
            Value::String(s) => s.contains(secret),
            Value::Object(map) => map
                .iter()
                .any(|(k, v)| k.contains(secret) || reflects(v, secret)),
            Value::Array(items) => items.iter().any(|v| reflects(v, secret)),
            _ => false,
        }
    }
    if !schema.is_object() {
        return Ok(String::new());
    }
    let json = schema.to_string();
    if json.len() > 64 * 1024 {
        return Ok(String::new());
    }
    if needles
        .iter()
        .any(|n| !n.is_empty() && (json.contains(n) || reflects(schema, n)))
    {
        return Err(tonic::Code::DataLoss);
    }
    Ok(json)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn schema_inspection_bounds_size_and_rejects_reflected_credentials() {
        let secret = r"private\value";
        let needles = vec![secret.to_owned()];
        for schema in [
            json!({"properties":{(secret):{}}}),
            json!({"enum":[secret]}),
        ] {
            assert!(inspect_schema(&schema, &needles).is_err());
        }
        assert_eq!(
            inspect_schema(&json!({"description":"x".repeat(65536)}), &needles).unwrap(),
            ""
        );
    }

    #[test]
    fn discovery_requires_the_expected_envelope_and_encoding() {
        let id = json!(2);
        let body = r#"{"jsonrpc":"2.0","id":2,"result":{"tools":[]}}"#;
        let event = format!("data: {body}\r\n\r\n");
        for (bytes, mime) in [
            (body.as_bytes(), "application/json"),
            (event.as_bytes(), "text/event-stream"),
        ] {
            assert_eq!(decode(bytes, mime, &id), Some(json!({"tools":[]})));
            assert!(decode(bytes, mime, &json!(1)).is_none());
            assert!(decode(bytes, "text/plain", &id).is_none());
        }
        assert!(decode(body.as_bytes(), "text/event-stream", &id).is_none());
        assert!(decode(event.as_bytes(), "application/json", &id).is_none());
    }
}
