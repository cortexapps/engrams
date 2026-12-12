//! Tool manifests and built-in browser tools shared by harness adapters.

use crate::browser_view;
use engram_harness_proto::tool_result::ResultFormat;
use serde_json::Value;

pub type ToolManifest = Vec<ManifestTool>;

/// One entry of the orchestrator's `ENGRAM_TOOLS` manifest.
#[derive(Clone, Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestTool {
    pub name: String,
    pub description: String,
    pub input_schema: Value,
    pub execution: ToolExecution,
    #[serde(default)]
    pub result_format: ResultFormat,
    #[serde(default)]
    pub native_bindings: NativeBindings,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolExecution {
    Sync,
    Deferred,
}

/// The provider-native tool that stands in for a manifest tool.
#[derive(Clone, Debug, Default, serde::Deserialize)]
pub struct NativeBindings {
    pub claude: Option<String>,
    pub codex: Option<String>,
}

pub fn parse_tool_manifest(raw: &str) -> serde_json::Result<ToolManifest> {
    serde_json::from_str(raw)
}

/// The `ENGRAM_TOOLS` manifest plus the built-in browser tool. An invalid
/// manifest exposes no injected tools.
pub fn manifest_from_env() -> ToolManifest {
    let manifest = match std::env::var("ENGRAM_TOOLS") {
        Ok(raw) if !raw.trim().is_empty() => match parse_tool_manifest(&raw) {
            Ok(manifest) => manifest,
            Err(error) => {
                tracing::error!(%error, "invalid ENGRAM_TOOLS manifest; exposing no injected tools");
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
            result_format: ResultFormat::Json,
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
    fn manifests_keep_every_providers_native_binding() {
        let manifest = parse_tool_manifest(&json!([tool()]).to_string()).unwrap();
        assert_eq!(manifest[0].name, "ask");
        assert_eq!(manifest[0].execution, ToolExecution::Deferred);
        assert_eq!(
            manifest[0].native_bindings.claude.as_deref(),
            Some("AskUserQuestion")
        );
        assert_eq!(
            manifest[0].native_bindings.codex.as_deref(),
            Some("requestUserInput")
        );
    }

    #[test]
    fn result_format_defaults_to_json_and_rejects_unknown_formats() {
        let mut entry = tool();
        let parse = |entry: &Value| parse_tool_manifest(&json!([entry]).to_string());
        assert_eq!(parse(&entry).unwrap()[0].result_format, ResultFormat::Json);
        entry["resultFormat"] = json!("mcp");
        assert_eq!(parse(&entry).unwrap()[0].result_format, ResultFormat::Mcp);
        entry["resultFormat"] = json!("unknown");
        assert!(parse(&entry).is_err());
    }

    #[test]
    fn malformed_manifests_are_rejected() {
        for raw in ["not json", "{}", "[null]", "[{}]"] {
            assert!(parse_tool_manifest(raw).is_err());
        }
        for field in ["name", "description", "execution", "nativeBindings"] {
            let mut entry = tool();
            entry[field] = json!(123);
            assert!(parse_tool_manifest(&json!([entry]).to_string()).is_err());
        }
        for provider in ["claude", "codex"] {
            let mut entry = tool();
            entry["nativeBindings"][provider] = json!(123);
            assert!(parse_tool_manifest(&json!([entry]).to_string()).is_err());
        }
        let mut entry = tool();
        entry.as_object_mut().unwrap().remove("inputSchema");
        assert!(parse_tool_manifest(&json!([entry]).to_string()).is_err());
    }

    #[test]
    fn bindings_are_optional() {
        let mut entry = tool();
        entry.as_object_mut().unwrap().remove("nativeBindings");
        let manifest = parse_tool_manifest(&json!([entry]).to_string()).unwrap();
        assert!(manifest[0].native_bindings.claude.is_none());
        assert!(manifest[0].native_bindings.codex.is_none());
        let mut entry = tool();
        entry["nativeBindings"] = json!({"codex": null, "other": {"x": 1}});
        let manifest = parse_tool_manifest(&json!([entry]).to_string()).unwrap();
        assert!(manifest[0].native_bindings.claude.is_none());
        assert!(manifest[0].native_bindings.codex.is_none());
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
