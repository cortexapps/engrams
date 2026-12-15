//! Streamable HTTP request authorization and bounded JSON-RPC response inspection.
use serde::Deserialize;
use serde_json::Value;

use crate::registry::glob_match;

pub const REQUEST_LIMIT: usize = 512 * 1024;
pub const LIST_LIMIT: usize = 2 * 1024 * 1024;

#[derive(Deserialize)]
struct Envelope {
    jsonrpc: String,
    method: String,
    #[serde(default, deserialize_with = "object_params")]
    params: Params,
    id: Option<Value>,
}

fn object_params<'de, D: serde::Deserializer<'de>>(decoder: D) -> Result<Params, D::Error> {
    use serde::de::{value::MapAccessDeserializer, MapAccess, Visitor};
    struct Object;
    impl<'de> Visitor<'de> for Object {
        type Value = Params;
        fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("an MCP parameters object")
        }
        fn visit_map<A: MapAccess<'de>>(self, map: A) -> Result<Params, A::Error> {
            Params::deserialize(MapAccessDeserializer::new(map))
        }
    }
    decoder.deserialize_map(Object)
}

#[derive(Default, Deserialize)]
struct Params {
    name: Option<String>,
    arguments: Option<Value>,
}

#[derive(Debug)]
pub enum Request {
    Lifecycle,
    Resume,
    List(Value),
    Call {
        name: String,
        arguments: Option<Value>,
        id: Value,
    },
}

impl Request {
    pub fn parse_http(method: &str, body: &[u8], last_event_id: bool) -> Option<Self> {
        let request = Self::parse(method, body)?;
        Some(if method == "GET" && last_event_id {
            Self::Resume
        } else {
            request
        })
    }

    fn parse(method: &str, body: &[u8]) -> Option<Self> {
        if matches!(method, "GET" | "DELETE") && body.is_empty() {
            return Some(Self::Lifecycle);
        }
        if method != "POST"
            || body.len() > REQUEST_LIMIT
            || !body.trim_ascii_start().starts_with(b"{")
        {
            return None;
        }
        let rpc: Envelope = serde_json::from_slice(body).ok()?;
        if rpc.jsonrpc != "2.0"
            || rpc
                .id
                .as_ref()
                .is_some_and(|id| !id.is_string() && !id.is_number())
        {
            return None;
        }
        match rpc.method.as_str() {
            "initialize" | "ping" if rpc.id.is_some() => Some(Self::Lifecycle),
            "notifications/initialized" | "notifications/cancelled" if rpc.id.is_none() => {
                Some(Self::Lifecycle)
            }
            "tools/list" => Some(Self::List(rpc.id?)),
            "tools/call" => {
                let name = rpc.params.name?;
                if !valid_pattern(&name)
                    || name.contains('*')
                    || rpc
                        .params
                        .arguments
                        .as_ref()
                        .is_some_and(|a| !a.is_object())
                {
                    return None;
                }
                Some(Self::Call {
                    name,
                    arguments: rpc.params.arguments,
                    id: rpc.id?,
                })
            }
            _ => None,
        }
    }

    pub fn permits(&self, pattern: &str) -> bool {
        match self {
            Self::Call { name, .. } => glob_match(pattern, name),
            _ => true,
        }
    }
}

pub fn valid_pattern(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && !name.chars().any(|c| c.is_whitespace() || c.is_control())
}

fn update_response(
    bytes: &[u8],
    sse: bool,
    mut visit: impl FnMut(&mut Value) -> Option<bool>,
) -> Option<(Vec<u8>, bool)> {
    if !sse {
        let mut value: Value = serde_json::from_slice(bytes).ok()?;
        let found = visit(&mut value)?;
        return Some((serde_json::to_vec(&value).ok()?, found));
    }
    let text = std::str::from_utf8(bytes)
        .ok()?
        .replace("\r\n", "\n")
        .replace('\r', "\n");
    let mut out = String::new();
    let mut found = false;
    for event in text.strip_suffix("\n\n")?.split("\n\n") {
        let mut data = Vec::new();
        for line in event.lines() {
            let (key, field) = line.split_once(':').unwrap_or((line, ""));
            if key == "data" {
                data.push(field.strip_prefix(' ').unwrap_or(field));
            } else {
                out.push_str(line);
                out.push('\n');
            }
        }
        if !data.is_empty() {
            let joined = data.join("\n");
            if !joined.is_empty() {
                let mut value: Value = serde_json::from_str(&joined).ok()?;
                if visit(&mut value)? {
                    if found {
                        return None;
                    }
                    found = true;
                }
                out.push_str("data: ");
                out.push_str(&serde_json::to_string(&value).ok()?);
                out.push('\n');
            }
        }
        out.push('\n');
        if out.len() > LIST_LIMIT {
            return None;
        }
    }
    Some((out.into_bytes(), found))
}

/// A POST event stream can stay open after the matching JSON-RPC reply.
pub struct ListDecoder<'a> {
    id: &'a Value,
    patterns: &'a [&'a str],
    sse: bool,
    matched: bool,
    event: Vec<u8>,
    output: Vec<u8>,
    remaining: usize,
    cr: bool,
}

impl<'a> ListDecoder<'a> {
    pub fn new(mime: &str, id: &'a Value, patterns: &'a [&'a str]) -> Option<Self> {
        let sse = match mime.split(';').next()?.trim().to_ascii_lowercase().as_str() {
            "application/json" => false,
            "text/event-stream" => true,
            _ => return None,
        };
        Some(Self {
            id,
            patterns,
            sse,
            matched: false,
            event: vec![],
            output: vec![],
            remaining: LIST_LIMIT,
            cr: false,
        })
    }

    pub fn push(&mut self, bytes: &[u8]) -> Option<bool> {
        self.remaining = self.remaining.checked_sub(bytes.len())?;
        if !self.sse {
            self.event.extend_from_slice(bytes);
            return Some(false);
        }
        for &byte in bytes {
            let skip = self.cr && byte == b'\n';
            self.cr = byte == b'\r';
            if skip {
                continue;
            }
            self.event.push(if self.cr { b'\n' } else { byte });
            if self.event.ends_with(b"\n\n") {
                let (event, matched) = filter_event(&self.event, true, self.id, self.patterns)?;
                if self.output.len() + event.len() > LIST_LIMIT {
                    return None;
                }
                self.output.extend(event);
                self.event.clear();
                if matched {
                    self.matched = true;
                    return Some(true);
                }
            }
        }
        Some(false)
    }

    pub fn finish(self) -> Option<Vec<u8>> {
        if self.sse {
            return self.matched.then_some(self.output);
        }
        let (body, found) = filter_event(&self.event, false, self.id, self.patterns)?;
        (found && body.len() <= LIST_LIMIT).then_some(body)
    }
}

#[cfg(test)]
fn filter(bytes: &[u8], mime: &str, id: &Value, patterns: &[&str]) -> Option<Vec<u8>> {
    let mut decoder = ListDecoder::new(mime, id, patterns)?;
    decoder.push(bytes)?;
    decoder.finish()
}

fn filter_event(bytes: &[u8], sse: bool, id: &Value, patterns: &[&str]) -> Option<(Vec<u8>, bool)> {
    update_response(bytes, sse, |value| {
        if value.get("jsonrpc")? != "2.0" {
            return None;
        }
        if value.get("method").is_some() && value.get("result").is_none() {
            return Some(false);
        }
        if value.get("id")? != id {
            return None;
        }
        if value.get("error").is_some() {
            return value.get("result").is_none().then_some(true);
        }
        let tools = value.get_mut("result")?.get_mut("tools")?.as_array_mut()?;
        tools.retain(|tool| {
            tool.get("name").and_then(Value::as_str).is_some_and(|n| {
                valid_pattern(n) && !n.contains('*') && patterns.iter().any(|p| glob_match(p, n))
            })
        });
        Some(true)
    })
}

pub fn result(bytes: &[u8], id: &Value) -> Option<Value> {
    let mut result = None;
    update_response(bytes, !bytes.trim_ascii_start().starts_with(b"{"), |v| {
        if v.get("jsonrpc")? != "2.0" || v.get("error").is_some() {
            return None;
        }
        if v.get("method").is_some() {
            return Some(false);
        }
        if v.get("id")? != id {
            return None;
        }
        let body = v.get("result")?;
        if !body.is_object() || body.get("isError").is_some_and(|v| v != false) {
            return None;
        }
        result = Some(body.clone());
        Some(true)
    })?;
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    proptest::proptest! {
        #[test]
        fn arbitrary_frames_do_not_panic(bytes in proptest::collection::vec(proptest::prelude::any::<u8>(), 0..4096)) {
            let _ = Request::parse("POST", &bytes);
            let _ = result(&bytes, &json!(1));
            for mime in ["application/json", "text/event-stream"] {
                let _ = filter(&bytes, mime, &json!(1), &["get_*"]);
            }
        }

        #[test]
        fn filtered_names_obey_the_call_gate(names in proptest::collection::vec("(get_|set_)[a-z]{1,16}", 0..20)) {
            let tools: Vec<_> = names.iter().map(|name|json!({"name":name})).collect();
            let response = json!({"id":1,"jsonrpc":"2.0","result":{"tools":tools}});
            let filtered = filter(response.to_string().as_bytes(), "application/json", &json!(1), &["get_*"]).unwrap();
            let value:Value = serde_json::from_slice(&filtered).unwrap();
            let actual = value["result"]["tools"].as_array().unwrap();
            let expected: Vec<_> = tools.iter().filter(|t| t["name"].as_str().unwrap().starts_with("get_")).cloned().collect();
            proptest::prop_assert_eq!(actual,&expected);
        }
    }

    #[test]
    fn tool_gate_rejects_ambiguous_input() {
        for body in [
            r#"[]"#,
            r#"{"jsonrpc":"2.0","id":1,"method":"resources/list"}"#,
            r#"{"jsonrpc":"2.0","id":1,"method":"tools/list","method":"tools/call"}"#,
            r#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"a","name":"b"}}"#,
            r#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":""}}"#,
        ] {
            assert!(Request::parse("POST", body.as_bytes()).is_none());
        }
        let call = Request::parse(
            "POST",
            br#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_one"}}"#,
        )
        .unwrap();
        assert!(call.permits("get_*"));
        assert!(!call.permits("get"));
        assert!(matches!(
            Request::parse_http("GET", b"", true),
            Some(Request::Resume)
        ));
        assert!(matches!(
            Request::parse_http("GET", b"", false),
            Some(Request::Lifecycle)
        ));
        assert!(Request::parse("DELETE", b"").is_some());
        assert!(Request::parse("GET", b"{}").is_none());
    }
    #[test]
    fn list_preserves_cursor_and_event_id() {
        let body = r#"{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"get_a"},{"name":"delete"}],"nextCursor":"more"}}"#;
        for (mime, raw) in [
            ("application/json", body.to_string()),
            (
                "text/event-stream",
                format!("id: abc\r\ndata: {body}\r\n\r\n"),
            ),
        ] {
            let filtered =
                String::from_utf8(filter(raw.as_bytes(), mime, &json!(2), &["get_*"]).unwrap())
                    .unwrap();
            assert!(
                filtered.contains("get_a")
                    && filtered.contains("more")
                    && !filtered.contains("delete")
            );
            assert_eq!(filtered.contains("id: abc"), mime == "text/event-stream");
            assert!(filter(raw.as_bytes(), mime, &json!(1), &["get_*"]).is_none());
        }
    }
    #[test]
    fn observation_requires_a_complete_success() {
        assert!(result(
            br#"{"jsonrpc":"2.0","id":1,"result":{"isError":true}}"#,
            &json!(1)
        )
        .is_none());
        assert!(result(br#"{"jsonrpc":"2.0","id":1,"error":{}}"#, &json!(1)).is_none());
        assert_eq!(
            result(
                b"data: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}\n\n",
                &json!(1)
            ),
            Some(json!({}))
        );
    }
}
