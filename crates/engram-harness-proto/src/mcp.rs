//! Secret-free external MCP servers supplied by the session compiler.
use serde::Deserialize;
use std::collections::{BTreeMap, HashSet};

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Server {
    pub name: String,
    #[serde(default)]
    pub allowed_tools: Vec<String>,
    pub write_tools: Vec<String>,
    #[serde(flatten)]
    pub transport: Transport,
}

#[derive(Deserialize, Debug)]
#[serde(tag = "transport", rename_all = "lowercase", deny_unknown_fields)]
pub enum Transport {
    Http {
        url: String,
    },
    Stdio {
        command: String,
        #[serde(default)]
        args: Vec<String>,
        #[serde(default)]
        env: BTreeMap<String, String>,
    },
}

pub fn from_env() -> Result<Vec<Server>, String> {
    match std::env::var("ENGRAM_MCP_SERVERS") {
        Ok(raw) => parse(&raw),
        Err(std::env::VarError::NotPresent) => Ok(vec![]),
        Err(_) => Err("MCP configuration must be UTF-8".into()),
    }
}

fn parse(raw: &str) -> Result<Vec<Server>, String> {
    let servers: Vec<Server> =
        serde_json::from_str(raw).map_err(|_| "Invalid MCP server configuration")?;
    let mut names = HashSet::new();
    for server in &servers {
        let name = &server.name;
        if name == "engrams"
            || name.contains("__")
            || name.ends_with('_')
            || name.is_empty()
            || !name
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'-'))
            || !names.insert(name)
            || server
                .allowed_tools
                .iter()
                .chain(&server.write_tools)
                .any(|t| {
                    t.is_empty()
                        || t.len() > 128
                        || t.chars().any(|c| c.is_whitespace() || c.is_control())
                })
        {
            return Err("Invalid MCP server name or tool selection".into());
        }
        match &server.transport {
            Transport::Http { url } => {
                let (host, _) = url
                    .strip_prefix("https://")
                    .and_then(|s| s.split_once('/'))
                    .ok_or("Invalid MCP endpoint")?;
                if host.is_empty()
                    || !host
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'))
                    || url.contains(['#', '\\'])
                    || url.chars().any(|c| c.is_whitespace() || c.is_control())
                {
                    return Err("Invalid MCP endpoint".into());
                }
            }
            Transport::Stdio { command, args, env } => {
                if command.is_empty()
                    || command.chars().any(|c| c.is_whitespace() || c.is_control())
                    || args.iter().chain(env.values()).any(|s| s.contains('\0'))
                    || env.keys().any(|key| {
                        key.is_empty()
                            || !key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
                            || [
                                "ENGRAM_",
                                "CLAUDE_",
                                "CODEX_",
                                "ANTHROPIC_",
                                "OPENAI_",
                                "AWS_BEDROCK_",
                            ]
                            .iter()
                            .any(|prefix| key.starts_with(prefix))
                    })
                {
                    return Err("Invalid MCP command or environment".into());
                }
            }
        }
    }
    Ok(servers)
}

fn matches(pattern: &str, name: &str) -> bool {
    let mut pieces = pattern.split('*');
    let Some(mut rest) = name.strip_prefix(pieces.next().unwrap_or_default()) else {
        return false;
    };
    let mut parts = pieces.peekable();
    while let Some(piece) = parts.next() {
        if parts.peek().is_none() {
            return rest.ends_with(piece);
        }
        let Some((_, tail)) = rest.split_once(piece) else {
            return false;
        };
        rest = tail;
    }
    rest.is_empty()
}

impl Server {
    pub fn is_write(&self, tool: &str) -> bool {
        self.write_tools
            .iter()
            .any(|pattern| matches(pattern, tool))
    }
}

pub fn permits(servers: &[Server], qualified: &str, plan: bool) -> bool {
    let Some((name, tool)) = qualified
        .strip_prefix("mcp__")
        .and_then(|s| s.split_once("__"))
    else {
        return false;
    };
    servers.iter().any(|s| {
        s.name == name
            && !tool.is_empty()
            && (s.allowed_tools.is_empty() || s.allowed_tools.iter().any(|p| matches(p, tool)))
            && !(plan && s.is_write(tool))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reject_ambiguous_server_name() {
        assert!(parse(
            r#"[{"name":"docs_","transport":"stdio","command":"docs","writeTools":[]}]"#
        )
        .is_err());
    }

    #[test]
    fn server_scope_and_plan_mode() {
        let servers=parse(r#"[{"name":"remote","transport":"http","url":"https://example.test/mcp","allowedTools":["get_*","put_*"],"writeTools":["put_*"]},{"name":"local","transport":"stdio","command":"docs","writeTools":["*"]}]"#).unwrap();
        assert!(permits(&servers, "mcp__remote__get_doc", true));
        assert!(permits(&servers, "mcp__remote__put_doc", false));
        assert!(!permits(&servers, "mcp__remote__put_doc", true));
        assert!(!permits(&servers, "mcp__remote__delete", false));
        assert!(!permits(&servers, "mcp__local__get_doc", true));
        assert!(!permits(&servers, "mcp__missing__get_doc", false));
    }
    #[test]
    fn invalid_servers_are_rejected() {
        let s = r#"{"name":"docs","transport":"stdio","command":"docs","writeTools":[]}"#;
        assert!(parse(&format!("[{s},{s}]")).is_err());
        assert!(parse(&format!("[{}]", s.replace("docs", "engrams"))).is_err());
        assert!(parse(r#"[{"name":"docs","transport":"http","url":"https://secret@example.test/mcp","writeTools":[]}]"#).is_err());
        assert!(parse(r#"[{"name":"docs","transport":"stdio","command":"docs","env":{"ENGRAM_TOOLS":"x"},"writeTools":[]}]"#).is_err());
    }
}
