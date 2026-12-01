//! Tool manifests and built-in browser tools shared by harness adapters.

use crate::browser_view;
use serde_json::Value;

pub type ToolManifest = Vec<ManifestTool>;

#[derive(Clone, Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestTool<B = NativeBindings> {
    pub name: String,
    pub description: String,
    pub input_schema: Value,
    pub execution: ToolExecution,
    #[serde(default)]
    pub native_bindings: B,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolExecution {
    Sync,
    Deferred,
}

#[derive(Clone, Debug, Default, serde::Deserialize)]
pub struct NativeBindings {
    pub claude: Option<String>,
    pub codex: Option<String>,
}

#[derive(Default, serde::Deserialize)]
struct ClaudeBindings {
    claude: Option<String>,
}

#[derive(Clone, Copy, Debug)]
pub enum ToolProvider {
    Claude,
    Codex,
}

pub fn parse_tool_manifest(provider: ToolProvider, raw: &str) -> Result<ToolManifest, String> {
    match provider {
        ToolProvider::Claude => {
            let tools: Vec<ManifestTool<ClaudeBindings>> =
                serde_json::from_str(raw).map_err(|error| error.to_string())?;
            Ok(tools
                .into_iter()
                .map(|tool| ManifestTool {
                    name: tool.name,
                    description: tool.description,
                    input_schema: tool.input_schema,
                    execution: tool.execution,
                    native_bindings: NativeBindings {
                        claude: tool.native_bindings.claude,
                        codex: None,
                    },
                })
                .collect())
        }
        ToolProvider::Codex => parse_codex_manifest(raw),
    }
}

fn parse_codex_manifest(raw: &str) -> Result<ToolManifest, String> {
    let value: Value = serde_json::from_str(raw).map_err(|error| error.to_string())?;
    let entries = value
        .as_array()
        .ok_or("ENGRAM_TOOLS must be a JSON array")?;
    entries
        .iter()
        .map(|entry| {
            let object = entry
                .as_object()
                .ok_or("ENGRAM_TOOLS entries must be objects")?;
            let required_string = |field: &str| {
                object
                    .get(field)
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                    .ok_or_else(|| format!("ENGRAM_TOOLS entry missing string {field}"))
            };
            let execution = match required_string("execution")?.as_str() {
                "sync" => ToolExecution::Sync,
                "deferred" => ToolExecution::Deferred,
                other => return Err(format!("invalid ENGRAM_TOOLS execution {other}")),
            };
            let codex_native_binding = match object.get("nativeBindings") {
                None => None,
                Some(Value::Object(bindings)) => match bindings.get("codex") {
                    None | Some(Value::Null) => None,
                    Some(Value::String(binding)) => Some(binding.clone()),
                    Some(_) => {
                        return Err("ENGRAM_TOOLS nativeBindings.codex must be a string".to_string())
                    }
                },
                Some(_) => return Err("ENGRAM_TOOLS nativeBindings must be an object".to_string()),
            };
            Ok(ManifestTool {
                name: required_string("name")?,
                description: required_string("description")?,
                input_schema: object
                    .get("inputSchema")
                    .cloned()
                    .ok_or("ENGRAM_TOOLS entry missing inputSchema")?,
                execution,
                native_bindings: NativeBindings {
                    codex: codex_native_binding,
                    ..Default::default()
                },
            })
        })
        .collect()
}

pub fn manifest_from_env(provider: ToolProvider) -> ToolManifest {
    let manifest = match std::env::var("ENGRAM_TOOLS") {
        Ok(raw) if !raw.trim().is_empty() => match parse_tool_manifest(provider, &raw) {
            Ok(manifest) => manifest,
            Err(error) => {
                match provider {
                    ToolProvider::Claude => {
                        tracing::error!(%error, "invalid ENGRAM_TOOLS manifest; exposing no injected tools")
                    }
                    ToolProvider::Codex => {
                        tracing::error!(%error, "invalid ENGRAM_TOOLS manifest; exposing no dynamic tools")
                    }
                }
                Vec::new()
            }
        },
        _ => Vec::new(),
    };
    with_browser_view(manifest, browser_view::enabled())
}

pub fn with_browser_view(mut manifest: ToolManifest, enabled: bool) -> ToolManifest {
    if enabled
        && !manifest
            .iter()
            .any(|tool| tool.name == browser_view::TOOL_NAME)
    {
        manifest.push(ManifestTool {
            name: browser_view::TOOL_NAME.into(),
            description: browser_view::TOOL_DESCRIPTION.into(),
            input_schema: browser_view::input_schema(),
            execution: ToolExecution::Sync,
            native_bindings: NativeBindings::default(),
        });
    }
    manifest
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn tool() -> Value {
        json!({"name":"ask", "description":"Ask a question", "inputSchema":{},
        "execution":"deferred", "nativeBindings":{
            "claude":"AskUserQuestion", "codex":"requestUserInput"
        }})
    }

    #[test]
    fn manifests_keep_each_providers_native_binding() {
        for provider in [ToolProvider::Claude, ToolProvider::Codex] {
            let manifest = parse_tool_manifest(provider, &json!([tool()]).to_string()).unwrap();
            assert_eq!(manifest[0].name, "ask");
            assert_eq!(manifest[0].execution, ToolExecution::Deferred);
            match provider {
                ToolProvider::Claude => assert_eq!(
                    manifest[0].native_bindings.claude.as_deref(),
                    Some("AskUserQuestion")
                ),
                ToolProvider::Codex => assert_eq!(
                    manifest[0].native_bindings.codex.as_deref(),
                    Some("requestUserInput")
                ),
            }
        }
    }

    #[test]
    fn only_the_selected_providers_binding_is_validated() {
        for (provider, other, selected) in [
            (ToolProvider::Claude, "codex", "claude"),
            (ToolProvider::Codex, "claude", "codex"),
        ] {
            let mut entry = tool();
            entry["nativeBindings"][other] = json!(123);
            assert!(parse_tool_manifest(provider, &json!([entry.clone()]).to_string()).is_ok());
            entry["nativeBindings"][selected] = json!(123);
            assert!(parse_tool_manifest(provider, &json!([entry]).to_string()).is_err());
        }
    }

    #[test]
    fn malformed_manifests_are_rejected() {
        for provider in [ToolProvider::Claude, ToolProvider::Codex] {
            for raw in ["not json", "{}", "[null]", "[{}]"] {
                assert!(parse_tool_manifest(provider, raw).is_err());
            }
            for field in ["name", "description", "execution", "nativeBindings"] {
                let mut entry = tool();
                entry[field] = json!(123);
                assert!(parse_tool_manifest(provider, &json!([entry]).to_string()).is_err());
            }
        }
        let error = parse_tool_manifest(ToolProvider::Codex, "{}").unwrap_err();
        assert_eq!(error, "ENGRAM_TOOLS must be a JSON array");
    }

    #[test]
    fn optional_bindings_and_schema_keep_provider_decode_rules() {
        let mut entry = tool();
        entry.as_object_mut().unwrap().remove("nativeBindings");
        for provider in [ToolProvider::Claude, ToolProvider::Codex] {
            let manifest =
                parse_tool_manifest(provider, &json!([entry.clone()]).to_string()).unwrap();
            assert!(manifest[0].native_bindings.claude.is_none());
            assert!(manifest[0].native_bindings.codex.is_none());
        }
        entry.as_object_mut().unwrap().remove("inputSchema");
        let raw = json!([entry]).to_string();
        assert!(parse_tool_manifest(ToolProvider::Claude, &raw).is_err());
        assert_eq!(
            parse_tool_manifest(ToolProvider::Codex, &raw).unwrap_err(),
            "ENGRAM_TOOLS entry missing inputSchema"
        );
    }

    #[test]
    fn browser_tool_is_optional_and_never_replaces_an_existing_entry() {
        assert!(with_browser_view(Vec::new(), false).is_empty());
        let mut manifest = with_browser_view(Vec::new(), true);
        assert_eq!(manifest.len(), 1);
        assert_eq!(manifest[0].name, browser_view::TOOL_NAME);
        assert_eq!(manifest[0].input_schema, browser_view::input_schema());
        manifest[0].description = "Custom browser tool".into();
        let manifest = with_browser_view(manifest, true);
        assert_eq!(manifest.len(), 1);
        assert_eq!(manifest[0].description, "Custom browser tool");
        assert_eq!(with_browser_view(manifest, false).len(), 1);
    }
}
