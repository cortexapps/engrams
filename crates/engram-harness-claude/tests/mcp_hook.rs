#![cfg(target_os = "linux")]

use serde_json::{json, Value};
use std::io::Write;
use std::process::{Command, Stdio};

fn decision(config: &str, tool: &str, mode: &str) -> Value {
    let mut child = Command::new(env!("CARGO_BIN_EXE_engram-harness-claude"))
        .arg("hook-bridge")
        .env("ENGRAM_MCP_SERVERS", config)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let input = json!({"tool_name":tool, "permission_mode":mode});
    child
        .stdin
        .take()
        .unwrap()
        .write_all(input.to_string().as_bytes())
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    let value: Value = serde_json::from_slice(&output.stdout).unwrap();
    value["hookSpecificOutput"]["permissionDecision"].clone()
}

#[test]
fn mcp_hook_checks_server_tool_and_live_plan_mode() {
    let config = r#"[{"name":"docs","transport":"stdio","command":"docs","allowedTools":["get","put"],"writeTools":["put"]}]"#;
    assert_eq!(decision(config, "mcp__docs__get", "plan"), "allow");
    assert_eq!(decision(config, "mcp__docs__put", "plan"), "deny");
    assert_eq!(decision(config, "mcp__docs__put", "default"), "allow");
    assert_eq!(decision(config, "mcp__docs__other", "default"), "deny");
    assert_eq!(decision("invalid", "mcp__docs__get", "default"), "deny");
}
