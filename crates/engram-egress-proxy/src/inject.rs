//! ADR 0056: Plane-B credential injection + request-shape gating.
//!
//! For an `Intercept` decision carrying inject entries, the proxy parses
//! the HTTP/1.1 request line, the caller enforces each applicable entry's
//! [`crate::registry::RequestPolicy`] (method + path glob), and on a
//! match this module adds the entry's auth header — carrying the host-side
//! secret the guest never sees. (A request to an inject-gated host whose
//! shape matches no entry is rejected by the caller.)

use crate::registry::InjectEntry;
use engram_core::types::integration::CredentialPurpose;

/// The longest header name [`check_static_header_name`] accepts.
const MAX_STATIC_HEADER_NAME_BYTES: usize = 128;
/// The shortest static value. A short value would make the proxy's response
/// redaction rewrite ordinary text.
const MIN_STATIC_HEADER_VALUE_BYTES: usize = 8;
const MAX_STATIC_HEADER_VALUE_BYTES: usize = 8192;

/// Header names an injected credential cannot set: connection-level and
/// framing headers, `Host` (bound to the TLS server name), headers that
/// change how the proxy reads the exchange, and method overrides.
const REFUSED_HEADER_NAMES: &[&str] = &[
    "accept-encoding",
    "connection",
    "content-length",
    "expect",
    "host",
    "http2-settings",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "proxy-connection",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    "x-http-method",
    "x-http-method-override",
    "x-method-override",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StaticHeaderError {
    /// Not an HTTP field name, or longer than the limit.
    Name,
    /// A pseudo-header or a name on the refused list.
    RefusedName,
    /// Shorter or longer than the limits.
    ValueLength,
    /// A byte other than visible ASCII, space, or tab.
    ValueBytes,
    /// Leading or trailing space or tab.
    ValueWhitespace,
}

/// The message names the rule, never the value.
impl std::fmt::Display for StaticHeaderError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Name => write!(
                f,
                "the header name must be an HTTP field name of 1 to \
                 {MAX_STATIC_HEADER_NAME_BYTES} bytes"
            ),
            Self::RefusedName => write!(
                f,
                "the header name is a pseudo-header, a connection or framing header, or \
                 a header that changes how the request is read, and cannot be set"
            ),
            Self::ValueLength => write!(
                f,
                "the header value must have {MIN_STATIC_HEADER_VALUE_BYTES} to \
                 {MAX_STATIC_HEADER_VALUE_BYTES} bytes"
            ),
            Self::ValueBytes => write!(
                f,
                "the header value may contain only visible ASCII characters, space, and tab"
            ),
            Self::ValueWhitespace => {
                write!(f, "the header value has leading or trailing whitespace")
            }
        }
    }
}

impl std::error::Error for StaticHeaderError {}

/// The rule for the header name of an inject entry. The coordinator applies
/// it to every entry at create; `http` parses the name the same way the
/// proxy's HTTP/2 path does.
pub fn check_static_header_name(name: &str) -> Result<(), StaticHeaderError> {
    if name.starts_with(':')
        || REFUSED_HEADER_NAMES
            .iter()
            .any(|r| name.eq_ignore_ascii_case(r))
    {
        return Err(StaticHeaderError::RefusedName);
    }
    if name.is_empty()
        || name.len() > MAX_STATIC_HEADER_NAME_BYTES
        || http::HeaderName::from_bytes(name.as_bytes()).is_err()
    {
        return Err(StaticHeaderError::Name);
    }
    Ok(())
}

/// The rule for a header value an API caller gives with a create request.
pub fn check_static_header_value(value: &str) -> Result<(), StaticHeaderError> {
    if !(MIN_STATIC_HEADER_VALUE_BYTES..=MAX_STATIC_HEADER_VALUE_BYTES).contains(&value.len()) {
        return Err(StaticHeaderError::ValueLength);
    }
    if !value.is_ascii() || http::HeaderValue::from_str(value).is_err() {
        return Err(StaticHeaderError::ValueBytes);
    }
    if value != value.trim_matches([' ', '\t']) {
        return Err(StaticHeaderError::ValueWhitespace);
    }
    Ok(())
}

#[derive(Debug, PartialEq, Eq)]
pub enum InjectHeaderError {
    /// Multiple policy entries covered one request but resolved the same header
    /// name to different credentials. Sending either value would make policy
    /// ordering security-sensitive, so fail closed without exposing either value.
    ConflictingValues { header_name: String },
}

impl std::fmt::Display for InjectHeaderError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::ConflictingValues { header_name } => {
                write!(f, "conflicting injected values for header `{header_name}`")
            }
        }
    }
}

impl std::error::Error for InjectHeaderError {}

/// Parse `METHOD SP request-target SP HTTP/x` from the buffered request
/// prefix → `(method, path)`. `None` when the prefix has no complete
/// request line (shouldn't happen — `intercept::run` buffers to the header
/// terminator before calling this).
pub fn request_line(prefix: &[u8]) -> Option<(String, String)> {
    let end = prefix.windows(2).position(|w| w == b"\r\n")?;
    let line = std::str::from_utf8(prefix.get(..end)?).ok()?;
    let mut parts = line.split(' ');
    let method = parts.next()?;
    let path = parts.next()?;
    if method.is_empty() || path.is_empty() {
        return None;
    }
    Some((method.to_string(), path.to_string()))
}

/// Add each entry's `header_name: <rendered template>` line after the request
/// line. HTTP/1.1: headers follow the request line, so
/// inserting right after the first CRLF is always valid and leaves
/// `Content-Length` / the body untouched. Entries are assumed already
/// gated by the caller (their `RequestPolicy` allowed this request).
///
/// ADR 0056 P3 (overwrite semantics): any existing request header whose name
/// matches one we're about to inject is **stripped first**, so the brokered
/// credential always wins — no duplicate `Authorization`, and a guest-supplied
/// header can't shadow the injected one. This matters now that a mint provider's
/// token rides this plane (P1) and the guest may issue authenticated API calls
/// itself (e.g. `gh` / curl with its own header).
pub fn inject_headers(
    prefix: Vec<u8>,
    entries: &[&InjectEntry],
) -> Result<Vec<u8>, InjectHeaderError> {
    if entries.is_empty() {
        return Ok(prefix);
    }
    let Some(end) = prefix.windows(2).position(|w| w == b"\r\n") else {
        return Ok(prefix); // no request line (defensive) — leave unchanged
    };
    // GraphQL set coverage can match one policy entry per top-level field. Those
    // entries commonly carry the same Authorization credential. Coalesce equal
    // rendered values so a multi-field query still emits exactly one HTTP header;
    // reject conflicting values instead of letting entry order choose a token.
    let rendered = rendered_headers(entries)?;
    let insert_at = end + 2; // just past the CRLF terminating the request line
                             // Drop any existing header line whose name we're about to inject. The request
                             // line is untouched, so `insert_at` is stable across the strip.
    let prefix = strip_named_headers(&prefix, insert_at, entries);
    let mut out = Vec::with_capacity(prefix.len() + 96 * rendered.len());
    out.extend_from_slice(&prefix[..insert_at]);
    for (name, value) in rendered {
        out.extend_from_slice(name.as_bytes());
        out.extend_from_slice(b": ");
        out.extend_from_slice(value.as_bytes());
        out.extend_from_slice(b"\r\n");
    }
    out.extend_from_slice(&prefix[insert_at..]);
    Ok(out)
}

/// The entries that apply to one request: a git host entry (the git purpose,
/// derived from the session's API credential) yields to another matched entry
/// that sets the same header. The other entry is the session's own, more
/// specific choice, and two values would refuse the request.
pub fn without_yielding_git_entries(matched: Vec<&InjectEntry>) -> Vec<&InjectEntry> {
    let git = CredentialPurpose::git();
    let own_headers: Vec<&str> = matched
        .iter()
        .filter(|entry| entry.purpose != git)
        .map(|entry| entry.header_name.as_str())
        .collect();
    matched
        .into_iter()
        .filter(|entry| {
            entry.purpose != git
                || !own_headers
                    .iter()
                    .any(|name| name.eq_ignore_ascii_case(&entry.header_name))
        })
        .collect()
}

/// Render and coalesce the host-side headers for one authorized request. Both
/// HTTP adapters use this function so conflict handling cannot drift by
/// protocol.
pub fn rendered_headers(
    entries: &[&InjectEntry],
) -> Result<Vec<(String, String)>, InjectHeaderError> {
    let mut rendered: Vec<(&InjectEntry, String)> = Vec::with_capacity(entries.len());
    for entry in entries {
        let value = entry.rendered_value();
        if let Some((existing_entry, existing_value)) = rendered.iter().find(|(existing, _)| {
            existing
                .header_name
                .eq_ignore_ascii_case(&entry.header_name)
        }) {
            // A provider can mint one equivalent short-lived credential per
            // policy entry. Values need not be byte-identical, but the same
            // provider + rendering template represents one credential class
            // for this session. Static or cross-provider conflicts stay fatal.
            let equivalent_mint = entry.mint_source.is_some()
                && entry.mint_source == existing_entry.mint_source
                && entry.header_template == existing_entry.header_template;
            if existing_value != &value && !equivalent_mint {
                return Err(InjectHeaderError::ConflictingValues {
                    header_name: entry.header_name.clone(),
                });
            }
            continue;
        }
        rendered.push((entry, value));
    }
    Ok(rendered
        .into_iter()
        .map(|(entry, value)| (entry.header_name.clone(), value))
        .collect())
}

/// Rebuild the request with any header line whose name (case-insensitively)
/// matches an inject entry removed. Walks the header block line-by-line from
/// `insert_at` and copies the empty line + body verbatim. Defensive on a
/// malformed/partial prefix: copies the remainder unchanged.
fn strip_named_headers(prefix: &[u8], insert_at: usize, entries: &[&InjectEntry]) -> Vec<u8> {
    let mut out = Vec::with_capacity(prefix.len());
    out.extend_from_slice(&prefix[..insert_at]);
    let mut i = insert_at;
    loop {
        let Some(rel) = prefix[i..].windows(2).position(|w| w == b"\r\n") else {
            out.extend_from_slice(&prefix[i..]); // no CRLF left — copy verbatim
            break;
        };
        let line_end = i + rel; // index of the `\r`
        let line = &prefix[i..line_end];
        if line.is_empty() {
            // Empty line = end of headers; copy it and the body verbatim.
            out.extend_from_slice(&prefix[i..]);
            break;
        }
        let name = match line.iter().position(|&b| b == b':') {
            Some(c) => &line[..c],
            None => line, // headerless line (shouldn't happen) — keep it
        };
        let drop = entries
            .iter()
            .any(|e| e.header_name.as_bytes().eq_ignore_ascii_case(name));
        if !drop {
            out.extend_from_slice(&prefix[i..line_end + 2]); // keep, incl. CRLF
        }
        i = line_end + 2;
    }
    out
}

#[cfg(test)]
mod tests {
    #[test]
    fn static_header_rule() {
        use super::{
            check_static_header_name as name_rule, check_static_header_value as value_rule,
            StaticHeaderError as E,
        };
        let check = |name: &str, value: &str| name_rule(name).and_then(|()| value_rule(value));
        assert_eq!(check("Authorization", "Bearer t1-long"), Ok(()));
        assert_eq!(check("X-Api-Key", "k1\tk2-long"), Ok(()));
        assert_eq!(name_rule("DD_API_KEY"), Ok(()));
        for (name, want) in [
            ("", E::Name),
            ("Bad Name", E::Name),
            ("X:Colon", E::Name),
            ("Ünicode", E::Name),
            (":authority", E::RefusedName),
            ("Host", E::RefusedName),
            ("connection", E::RefusedName),
            ("Expect", E::RefusedName),
            ("HTTP2-Settings", E::RefusedName),
            ("Accept-Encoding", E::RefusedName),
            ("X-HTTP-Method-Override", E::RefusedName),
            ("X-Method-Override", E::RefusedName),
            ("Transfer-Encoding", E::RefusedName),
        ] {
            assert_eq!(check(name, "Bearer t1-long"), Err(want), "{name}");
        }
        assert_eq!(check(&"x".repeat(129), "Bearer t1-long"), Err(E::Name));
        for (value, want) in [
            ("", E::ValueLength),
            ("short", E::ValueLength),
            ("Bearer t1\r\nX-Injected: 1", E::ValueBytes),
            ("Bearer \0t1-long", E::ValueBytes),
            ("Bearer \x7ft1-long", E::ValueBytes),
            ("Bearer t1-lönger", E::ValueBytes),
            (" Bearer t1-long", E::ValueWhitespace),
            ("Bearer t1-long\t", E::ValueWhitespace),
        ] {
            assert_eq!(check("Authorization", value), Err(want), "{value:?}");
        }
        assert_eq!(
            check("Authorization", &"x".repeat(8193)),
            Err(E::ValueLength)
        );
    }

    use super::*;
    use crate::policy::HostList;
    use crate::registry::RequestPolicy;

    fn entry(header: &str, template: &str, secret: &str) -> InjectEntry {
        InjectEntry {
            header_name: header.into(),
            header_template: template.into(),
            allow: HostList::from_manifest(&["api.datadoghq.com".into()], &[]).unwrap(),
            policy: RequestPolicy::default(),
            mint_source: None,
            purpose: Default::default(),
            cred: crate::registry::RefreshableCred::new(secret.into(), None),
        }
    }

    /// A git host entry yields to the session's own entry for the same
    /// header on a request both match, so the request carries one value.
    #[test]
    fn a_git_entry_yields_to_an_own_entry_for_the_same_header() {
        let git = InjectEntry {
            purpose: CredentialPurpose::git(),
            ..entry("Authorization", "Basic {basic:x-access-token}", "ghs_t")
        };
        let own = entry("authorization", "{}", "Bearer own");
        let other = entry("X-Trace", "{}", "t");
        let names = |kept: Vec<&InjectEntry>| -> Vec<String> {
            kept.iter().map(|e| e.header_template.clone()).collect()
        };
        assert_eq!(
            names(without_yielding_git_entries(vec![&git, &own])),
            ["{}"]
        );
        assert_eq!(
            names(without_yielding_git_entries(vec![&git, &other])),
            ["Basic {basic:x-access-token}", "{}"]
        );
        assert_eq!(
            rendered_headers(&without_yielding_git_entries(vec![&git, &own])).unwrap(),
            [("authorization".to_string(), "Bearer own".to_string())]
        );
    }

    #[test]
    fn parses_request_line() {
        let p = b"GET /api/v2/logs/events?x=1 HTTP/1.1\r\nHost: x\r\n\r\n";
        assert_eq!(
            request_line(p),
            Some(("GET".into(), "/api/v2/logs/events?x=1".into()))
        );
    }

    #[test]
    fn request_line_none_without_crlf() {
        assert_eq!(request_line(b"GET /x HTTP/1.1"), None);
    }

    #[test]
    fn injects_header_after_request_line_preserving_body() {
        let req =
            b"POST /q HTTP/1.1\r\nHost: api.datadoghq.com\r\nContent-Length: 2\r\n\r\n{}".to_vec();
        let e = entry("DD-API-KEY", "{}", "dd-secret");
        let out = inject_headers(req, &[&e]).unwrap();
        let s = std::str::from_utf8(&out).unwrap();
        // Header lands right after the request line, before Host.
        assert!(s.starts_with("POST /q HTTP/1.1\r\nDD-API-KEY: dd-secret\r\nHost:"));
        // Body + Content-Length untouched.
        assert!(s.ends_with("\r\n\r\n{}"));
    }

    #[test]
    fn overwrites_an_existing_same_name_header() {
        // ADR 0056 P3: a guest-supplied (lowercase) Authorization is stripped;
        // the brokered one wins — exactly one Authorization, no duplicate.
        let req = b"GET /repos/x HTTP/1.1\r\nHost: api.github.com\r\n\
                    authorization: Bearer guest\r\nAccept: */*\r\n\r\n"
            .to_vec();
        let e = entry("Authorization", "Bearer {}", "brokered");
        let out = inject_headers(req, &[&e]).unwrap();
        let s = std::str::from_utf8(&out).unwrap();
        assert_eq!(s.to_ascii_lowercase().matches("authorization:").count(), 1);
        assert!(s.contains("Authorization: Bearer brokered"));
        assert!(!s.contains("Bearer guest"));
        // Untouched headers survive.
        assert!(s.contains("Host: api.github.com"));
        assert!(s.contains("Accept: */*"));
    }

    #[test]
    fn template_substitutes_brace_placeholder() {
        let req = b"GET /x HTTP/1.1\r\n\r\n".to_vec();
        let e = entry("Authorization", "Bearer {}", "tok123");
        let out = inject_headers(req, &[&e]).unwrap();
        assert!(std::str::from_utf8(&out)
            .unwrap()
            .contains("Authorization: Bearer tok123\r\n"));
    }

    /// git smart-HTTP accepts only the Basic form of an installation token.
    #[test]
    fn renders_basic_from_the_raw_secret_and_replaces_the_guest_header() {
        let req = b"GET /octo/repo.git/info/refs?service=git-upload-pack HTTP/1.1\r\n\
                    Host: github.com\r\nAuthorization: Basic Z3Vlc3Q6Z3Vlc3Q=\r\n\r\n"
            .to_vec();
        let e = InjectEntry {
            purpose: CredentialPurpose::git(),
            ..entry(
                "Authorization",
                "Basic {basic:x-access-token}",
                "ghs_example",
            )
        };
        let out = inject_headers(req, &[&e]).unwrap();
        let s = std::str::from_utf8(&out).unwrap();
        assert_eq!(s.to_ascii_lowercase().matches("authorization:").count(), 1);
        assert!(s.contains("Authorization: Basic eC1hY2Nlc3MtdG9rZW46Z2hzX2V4YW1wbGU=\r\n"));
        assert!(!s.contains("Z3Vlc3Q6Z3Vlc3Q="));
    }

    #[test]
    fn coalesces_identical_case_insensitive_headers() {
        let req = b"POST /graphql HTTP/1.1\r\nHost: api.github.com\r\n\r\n".to_vec();
        let first = entry("Authorization", "Bearer {}", "brokered");
        let second = entry("authorization", "Bearer {}", "brokered");
        let out = inject_headers(req, &[&first, &second]).unwrap();
        let text = std::str::from_utf8(&out).unwrap().to_ascii_lowercase();
        assert_eq!(text.matches("authorization:").count(), 1);
    }

    #[test]
    fn rejects_conflicting_case_insensitive_headers() {
        let req = b"POST /graphql HTTP/1.1\r\nHost: api.github.com\r\n\r\n".to_vec();
        let first = entry("Authorization", "Bearer {}", "first");
        let second = entry("authorization", "Bearer {}", "second");
        assert_eq!(
            inject_headers(req, &[&first, &second]),
            Err(InjectHeaderError::ConflictingValues {
                header_name: "authorization".into(),
            })
        );
    }

    #[test]
    fn coalesces_equivalent_minted_credentials_with_distinct_values() {
        let req = b"POST /graphql HTTP/1.1\r\nHost: api.github.com\r\n\r\n".to_vec();
        let mut first = entry("Authorization", "Bearer {}", "first-mint");
        first.mint_source = Some(
            engram_core::types::integration::CredentialMintSource::Connection {
                connection_id: "github-default".into(),
                provider: "github".into(),
            },
        );
        let mut second = entry("authorization", "Bearer {}", "second-mint");
        second.mint_source = first.mint_source.clone();

        let out = inject_headers(req, &[&first, &second]).unwrap();
        let text = std::str::from_utf8(&out).unwrap();
        assert_eq!(
            text.to_ascii_lowercase().matches("authorization:").count(),
            1
        );
        assert!(text.contains("Authorization: Bearer first-mint"));
        assert!(!text.contains("second-mint"));
    }

    #[test]
    fn request_policy_allows_method_and_path() {
        // A trailing `*` lets the glob swallow the query string + sub-paths —
        // the shape the orchestrator emits for read ops (e.g. datadog logs).
        let p = RequestPolicy {
            mcp_tool: None,
            methods: vec!["GET".into()],
            path_globs: vec!["/api/v2/logs*".into()],
            graphql: None,
        };
        assert!(p.allows("GET", "/api/v2/logs/events"));
        assert!(p.allows("GET", "/api/v2/logs/events?query=x")); // query swallowed by `*`
        assert!(p.allows("get", "/api/v2/logs/events")); // case-insensitive method
        assert!(!p.allows("POST", "/api/v2/logs/events")); // method not allowed
        assert!(!p.allows("GET", "/api/v2/metrics")); // path doesn't match

        // The granularity fix: a write op pinned to `/repos/*/pulls` must match
        // the create-PR call but NOT a sibling `/repos/o/r/git/refs` (the coarse
        // `/repos/` prefix used to over-match both — injecting the token and
        // emitting a junk asset on branch creation).
        let pulls = RequestPolicy {
            mcp_tool: None,
            methods: vec!["POST".into()],
            path_globs: vec!["/repos/*/pulls".into()],
            graphql: None,
        };
        assert!(pulls.allows("POST", "/repos/octo/repo/pulls"));
        assert!(!pulls.allows("POST", "/repos/octo/repo/git/refs"));
        assert!(!pulls.allows("POST", "/repos/octo/repo/pulls/1/merge")); // deeper, no trailing `*`

        // Empty policy = any method / any path.
        let any = RequestPolicy::default();
        assert!(any.allows("DELETE", "/anything"));
    }
}
