//! The typed session policy of a session create: the session's network
//! access and the credentials the host proxy adds to its requests.
//!
//! [`compose`] turns the typed policy into the session's
//! [`IntegrationPolicy`], which holds the hosts, header names, request
//! matches, expiries, and value keys, and a separate [`CredentialValues`]
//! map that the create path seals into `session_credential_values`. The
//! policy then takes the same persist, boot, and resume path as any other
//! session policy; `resolve_inject_entries` opens the sealed map to fill in
//! each value.

use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use engram_core::types::image::{NetworkDefault, NetworkPolicy};
use engram_core::types::{IntegrationInject, IntegrationPolicy};
use engram_core::SessionId;
use engram_egress_proxy::{HostList, HostSpec};
use serde::{Deserialize, Serialize};

use crate::error::ApiError;
use crate::state::SharedState;

const MAX_ALLOW_HOSTS: usize = 64;
const MAX_CREDENTIALS: usize = 16;
const MAX_CREDENTIAL_HOSTS: usize = 16;

/// The create request's typed policy.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SessionPolicy {
    pub network: TypedNetwork,
    pub credentials: Vec<Credential>,
}

/// The typed policy's network access.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TypedNetwork {
    pub default: NetworkDefault,
    /// Host patterns (`HostSpec` syntax) the session can reach.
    pub allow_hosts: Vec<String>,
}

/// One credential the proxy adds, as a header, to the session's requests to
/// `hosts`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Credential {
    pub hosts: Vec<String>,
    pub header_name: String,
    /// `None` = every request to `hosts`.
    pub request_match: Option<RequestMatch>,
    pub source: CredentialSource,
}

/// The requests a credential covers, in the proxy's `RequestPolicy` terms.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct RequestMatch {
    pub methods: Vec<String>,
    pub path_globs: Vec<String>,
}

/// Where a credential's value comes from.
#[derive(Clone, PartialEq, Eq)]
pub enum CredentialSource {
    StaticHeader {
        value: String,
        expires_at: Option<DateTime<Utc>>,
    },
}

impl std::fmt::Debug for CredentialSource {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::StaticHeader { expires_at, .. } => f
                .debug_struct("StaticHeader")
                .field("value", &"<redacted>")
                .field("expires_at", expires_at)
                .finish(),
        }
    }
}

/// The credential values of one session, keyed by
/// [`IntegrationInject::session_value`]. The plaintext of a
/// `session_credential_values` row.
#[derive(Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct CredentialValues(BTreeMap<String, String>);

impl CredentialValues {
    pub fn get(&self, key: &str) -> Option<&str> {
        self.0.get(key).map(String::as_str)
    }
}

impl std::fmt::Debug for CredentialValues {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_map()
            .entries(self.0.keys().map(|key| (key, "<redacted>")))
            .finish()
    }
}

/// Apply the one-source rule and compile the typed policy.
///
/// A session's policy comes from `integration_policy_json` or from the
/// typed policy, never both: two sources would need a merge rule for the
/// network default and for header conflicts that neither caller asked for.
/// `integration_policy_json` may not set `session_value` or `expires_at`
/// either: only the typed policy writes them.
pub(crate) fn compose(
    policy: Option<IntegrationPolicy>,
    typed: Option<&SessionPolicy>,
    now: DateTime<Utc>,
) -> Result<(Option<IntegrationPolicy>, Option<CredentialValues>), ApiError> {
    if let Some(policy) = &policy {
        if typed.is_some() {
            return Err(ApiError::BadRequest(
                "set either `policy` or `integration_policy_json`, not both".into(),
            ));
        }
        if policy
            .injects
            .iter()
            .any(|i| i.session_value.is_some() || i.expires_at.is_some())
        {
            return Err(ApiError::BadRequest(
                "integration_policy_json may not set `session_value` or `expires_at`; \
                 give per-session credentials in `policy`"
                    .into(),
            ));
        }
    }
    match typed {
        None => Ok((policy, None)),
        Some(typed) => {
            let (policy, values) = compile(typed, now)?;
            Ok((Some(policy), values))
        }
    }
}

fn compile(
    typed: &SessionPolicy,
    now: DateTime<Utc>,
) -> Result<(IntegrationPolicy, Option<CredentialValues>), ApiError> {
    if typed.network.default == NetworkDefault::Allow {
        // The session egress path registers every session with an
        // allowlist; nothing turns a session policy's `allow` default into
        // open egress. Accepting it would leave the caller with less access
        // than it asked for and no error.
        return Err(bad(
            "policy.network.default ALLOW is not supported yet; list the hosts in \
             policy.network.allow_hosts"
                .into(),
        ));
    }
    if typed.network.allow_hosts.len() > MAX_ALLOW_HOSTS {
        return Err(bad(format!(
            "policy.network.allow_hosts has {} entries; the limit is {MAX_ALLOW_HOSTS}",
            typed.network.allow_hosts.len()
        )));
    }
    if typed.credentials.len() > MAX_CREDENTIALS {
        return Err(bad(format!(
            "policy.credentials has {} entries; the limit is {MAX_CREDENTIALS}",
            typed.credentials.len()
        )));
    }

    let mut network = NetworkPolicy::default();
    for raw in &typed.network.allow_hosts {
        let spec = parse_host(raw, "policy.network.allow_hosts")?;
        let (list, normalized) = match &spec {
            HostSpec::Exact(host) => (&mut network.allow_hosts, host.clone()),
            HostSpec::Wildcard { suffix } => {
                (&mut network.allow_host_patterns, format!("*{suffix}"))
            }
        };
        if !list.contains(&normalized) {
            list.push(normalized);
        }
    }
    let allowed = HostList::from_manifest(&network.allow_hosts, &network.allow_host_patterns)
        .map_err(|e| bad(format!("policy.network.allow_hosts: {e}")))?;

    let mut injects: Vec<IntegrationInject> = Vec::with_capacity(typed.credentials.len());
    let mut values = BTreeMap::new();
    for (index, credential) in typed.credentials.iter().enumerate() {
        let field = format!("policy.credentials[{index}]");
        let hosts = credential_hosts(credential, &allowed, &field)?;
        let CredentialSource::StaticHeader { value, expires_at } = &credential.source;
        check_header(&credential.header_name, value, &field)?;
        if let Some(expires_at) = expires_at {
            if *expires_at <= now {
                return Err(bad(format!(
                    "{field}.static_header.expires_at is not in the future"
                )));
            }
        }
        let request_match = credential.request_match.clone().unwrap_or_default();
        check_request_match(&request_match, &field)?;
        if let Some(other) = injects.iter().position(|earlier| {
            earlier
                .header_name
                .eq_ignore_ascii_case(&credential.header_name)
                && earlier.hosts.iter().any(|h| hosts.contains(h))
        }) {
            return Err(bad(format!(
                "{field} sets header `{}` for a host that policy.credentials[{other}] \
                 also sets it for",
                credential.header_name
            )));
        }
        let key = index.to_string();
        values.insert(key.clone(), value.clone());
        injects.push(IntegrationInject {
            hosts,
            header_name: credential.header_name.clone(),
            header_template: "{}".into(),
            secret_ref: String::new(),
            mint_source: None,
            session_value: Some(key),
            expires_at: *expires_at,
            methods: request_match.methods,
            path_globs: request_match.path_globs,
            graphql_operation: String::new(),
            graphql_field: String::new(),
        });
    }

    let policy = IntegrationPolicy {
        injects,
        network,
        ..Default::default()
    };
    let values = (!values.is_empty()).then_some(CredentialValues(values));
    Ok((policy, values))
}

/// The credential's normalized hosts. Each is an exact host name covered by
/// the session's allowlist. A wildcard is refused: the guest picks the TLS
/// server name, so a value sent to `*.example.test` would also go to any
/// name under it that someone else controls.
fn credential_hosts(
    credential: &Credential,
    allowed: &HostList,
    field: &str,
) -> Result<Vec<String>, ApiError> {
    if credential.hosts.is_empty() || credential.hosts.len() > MAX_CREDENTIAL_HOSTS {
        return Err(bad(format!(
            "{field}.hosts must have 1 to {MAX_CREDENTIAL_HOSTS} entries"
        )));
    }
    let mut hosts = Vec::with_capacity(credential.hosts.len());
    for raw in &credential.hosts {
        let host = match parse_host(raw, &format!("{field}.hosts"))? {
            HostSpec::Exact(host) => host,
            HostSpec::Wildcard { .. } => {
                return Err(bad(format!(
                    "{field}.hosts: `{raw}` is a wildcard; a credential goes only to exact \
                     host names"
                )))
            }
        };
        if !allowed.matches(&host) {
            return Err(bad(format!(
                "{field}.hosts: `{host}` is not covered by policy.network.allow_hosts"
            )));
        }
        if !hosts.contains(&host) {
            hosts.push(host);
        }
    }
    Ok(hosts)
}

fn parse_host(raw: &str, field: &str) -> Result<HostSpec, ApiError> {
    HostSpec::parse_host_name(raw).map_err(|e| bad(format!("{field}: {e}")))
}

/// The proxy's rule for a static header. The message never shows the value.
fn check_header(name: &str, value: &str, field: &str) -> Result<(), ApiError> {
    use engram_egress_proxy::inject::{
        check_static_header, StaticHeaderError as E, MAX_STATIC_HEADER_NAME_BYTES,
        MAX_STATIC_HEADER_VALUE_BYTES, MIN_STATIC_HEADER_VALUE_BYTES,
    };
    check_static_header(name, value).map_err(|e| {
        bad(match e {
            E::Name => format!(
                "{field}.header_name must be an HTTP field name of 1 to \
                 {MAX_STATIC_HEADER_NAME_BYTES} bytes"
            ),
            E::RefusedName => format!(
                "{field}.header_name `{name}` is a pseudo-header, a connection or framing \
                 header, or a header that changes how the request is read, and cannot be set"
            ),
            E::ValueLength => format!(
                "{field}.static_header.value must have {MIN_STATIC_HEADER_VALUE_BYTES} to \
                 {MAX_STATIC_HEADER_VALUE_BYTES} bytes"
            ),
            E::ValueBytes => format!(
                "{field}.static_header.value may contain only visible ASCII characters, \
                 space, and tab"
            ),
            E::ValueWhitespace => {
                format!("{field}.static_header.value has leading or trailing whitespace")
            }
        })
    })
}

/// The proxy's rule for a request match.
fn check_request_match(request_match: &RequestMatch, field: &str) -> Result<(), ApiError> {
    use engram_egress_proxy::inject::{
        check_request_match, RequestMatchError as E, MAX_MATCH_METHODS, MAX_MATCH_PATH_GLOBS,
        MAX_MATCH_PATH_GLOB_BYTES,
    };
    check_request_match(&request_match.methods, &request_match.path_globs).map_err(|e| {
        bad(match e {
            E::Count => format!(
                "{field}.match may have at most {MAX_MATCH_METHODS} methods and \
                 {MAX_MATCH_PATH_GLOBS} path_globs"
            ),
            E::Method => format!("{field}.match.methods has an entry that is not an HTTP method"),
            E::PathGlob => format!(
                "{field}.match.path_globs: each pattern is visible ASCII of at most \
                 {MAX_MATCH_PATH_GLOB_BYTES} bytes and, after an optional `segment:` or \
                 `segment-path:` prefix, starts with `/`"
            ),
        })
    })
}

fn bad(message: String) -> ApiError {
    ApiError::BadRequest(message)
}

/// The associated data that binds a sealed row to its session: a row copied
/// to another session's id does not open.
fn sealed_row_binding(session_id: SessionId) -> Vec<u8> {
    let mut aad = b"session_credential_values:".to_vec();
    aad.extend_from_slice(session_id.as_uuid().as_bytes());
    aad
}

/// Seal the session's credential values for `session_credential_values`.
pub(crate) async fn seal(
    state: &SharedState,
    session_id: SessionId,
    values: &CredentialValues,
) -> Result<engram_core::types::registry::SessionSecrets, ApiError> {
    crate::api::sessions::seal_session_json(
        state,
        session_id,
        values,
        &sealed_row_binding(session_id),
        "session credential values",
    )
    .await
}

/// Open the session's sealed credential values, or `None` when it has none.
pub(crate) async fn load(
    state: &SharedState,
    session_id: SessionId,
) -> Result<Option<CredentialValues>, ApiError> {
    match state
        .services
        .meta
        .get_session_credential_values(session_id)
        .await?
    {
        Some(row) => Ok(Some(
            crate::api::sessions::open_session_json(
                state,
                row,
                &sealed_row_binding(session_id),
                "session credential values",
            )
            .await?,
        )),
        None => Ok(None),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn now() -> DateTime<Utc> {
        DateTime::parse_from_rfc3339("2026-01-01T00:00:00Z")
            .unwrap()
            .with_timezone(&Utc)
    }

    fn credential(hosts: &[&str], name: &str, value: &str) -> Credential {
        Credential {
            hosts: hosts.iter().map(|h| h.to_string()).collect(),
            header_name: name.into(),
            request_match: None,
            source: CredentialSource::StaticHeader {
                value: value.into(),
                expires_at: None,
            },
        }
    }

    fn typed(allow: &[&str], credentials: Vec<Credential>) -> SessionPolicy {
        SessionPolicy {
            network: TypedNetwork {
                default: NetworkDefault::Deny,
                allow_hosts: allow.iter().map(|h| h.to_string()).collect(),
            },
            credentials,
        }
    }

    fn compile_err(typed: &SessionPolicy) -> String {
        match compose(None, Some(typed), now()) {
            Err(ApiError::BadRequest(message)) => message,
            other => panic!("expected BadRequest, got {other:?}"),
        }
    }

    fn with_expiry(mut c: Credential, at: DateTime<Utc>) -> Credential {
        let CredentialSource::StaticHeader { expires_at, .. } = &mut c.source;
        *expires_at = Some(at);
        c
    }

    #[test]
    fn compiles_network_and_a_session_value_inject() {
        let expires = now() + chrono::Duration::hours(1);
        let mut git = with_expiry(
            credential(&["Git.Example.Test"], "Authorization", "Basic dXNlcjp0MQ=="),
            expires,
        );
        git.request_match = Some(RequestMatch {
            methods: vec!["GET".into(), "POST".into()],
            path_globs: vec!["/o/r.git/*".into()],
        });
        let (policy, values) = compose(
            None,
            Some(&typed(&["git.example.test", "*.Example.Test"], vec![git])),
            now(),
        )
        .unwrap();
        let policy = policy.unwrap();
        assert_eq!(policy.network.allow_hosts, vec!["git.example.test"]);
        assert_eq!(policy.network.allow_host_patterns, vec!["*.example.test"]);
        assert_eq!(policy.network.default, NetworkDefault::Deny);
        assert_eq!(
            policy.injects,
            vec![IntegrationInject {
                hosts: vec!["git.example.test".into()],
                header_name: "Authorization".into(),
                header_template: "{}".into(),
                secret_ref: String::new(),
                mint_source: None,
                session_value: Some("0".into()),
                expires_at: Some(expires),
                methods: vec!["GET".into(), "POST".into()],
                path_globs: vec!["/o/r.git/*".into()],
                graphql_operation: String::new(),
                graphql_field: String::new(),
            }]
        );
        assert_eq!(values.unwrap().get("0"), Some("Basic dXNlcjp0MQ=="));
        // The persisted policy carries the key, never the value.
        let json = serde_json::to_string(&policy).unwrap();
        assert!(!json.contains("dXNlcjp0MQ=="), "{json}");
    }

    #[test]
    fn no_match_covers_every_request() {
        let (policy, _) = compose(
            None,
            Some(&typed(
                &["git.example.test"],
                vec![credential(
                    &["git.example.test"],
                    "Authorization",
                    "Bearer t1",
                )],
            )),
            now(),
        )
        .unwrap();
        let inject = &policy.unwrap().injects[0];
        assert!(inject.methods.is_empty() && inject.path_globs.is_empty());
    }

    #[test]
    fn rejects_a_bad_request_match() {
        for request_match in [
            RequestMatch {
                methods: vec!["GET POST".into()],
                path_globs: vec![],
            },
            RequestMatch {
                methods: vec![],
                path_globs: vec!["repos/*".into()],
            },
        ] {
            let mut c = credential(&["git.example.test"], "Authorization", "Bearer t1");
            c.request_match = Some(request_match);
            let message = compile_err(&typed(&["git.example.test"], vec![c]));
            assert!(message.contains(".match."), "{message}");
        }
    }

    #[test]
    fn an_allow_default_is_refused_until_sessions_honor_it() {
        let mut policy = typed(&[], vec![]);
        policy.network.default = NetworkDefault::Allow;
        assert!(compile_err(&policy).contains("ALLOW"));
    }

    #[test]
    fn allowlist_only_has_no_values() {
        let (policy, values) =
            compose(None, Some(&typed(&["pkg.example.test"], vec![])), now()).unwrap();
        assert!(values.is_none());
        assert!(policy.unwrap().injects.is_empty());
    }

    #[test]
    fn the_typed_policy_and_a_json_policy_are_mutually_exclusive() {
        let err = compose(
            Some(IntegrationPolicy::default()),
            Some(&typed(&["git.example.test"], vec![])),
            now(),
        )
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(m) if m.contains("not both")));
    }

    #[test]
    fn a_json_policy_cannot_set_a_session_value_or_an_expiry() {
        let inject = |session_value: Option<&str>, expires_at| IntegrationInject {
            hosts: vec!["git.example.test".into()],
            header_name: "Authorization".into(),
            header_template: "{}".into(),
            secret_ref: if session_value.is_some() {
                String::new()
            } else {
                "git-token".into()
            },
            mint_source: None,
            session_value: session_value.map(Into::into),
            expires_at,
            methods: Vec::new(),
            path_globs: Vec::new(),
            graphql_operation: String::new(),
            graphql_field: String::new(),
        };
        for inject in [
            inject(Some("0"), None),
            inject(None, Some(now() + chrono::Duration::hours(1))),
        ] {
            let policy = IntegrationPolicy {
                injects: vec![inject],
                ..Default::default()
            };
            assert!(matches!(
                compose(Some(policy), None, now()),
                Err(ApiError::BadRequest(m)) if m.contains("session_value") && m.contains("expires_at")
            ));
        }
    }

    #[test]
    fn a_json_policy_alone_passes_through() {
        let policy = IntegrationPolicy::default();
        assert_eq!(
            compose(Some(policy.clone()), None, now()).unwrap(),
            (Some(policy), None)
        );
        assert_eq!(compose(None, None, now()).unwrap(), (None, None));
    }

    #[test]
    fn credential_hosts_must_be_covered_by_the_allowlist() {
        let ok = |allow: &[&str], host: &str| {
            compose(
                None,
                Some(&typed(
                    allow,
                    vec![credential(&[host], "Authorization", "Bearer t1")],
                )),
                now(),
            )
            .is_ok()
        };
        assert!(ok(&["git.example.test"], "git.example.test"));
        assert!(ok(&["*.example.test"], "git.example.test"));
        assert!(!ok(&["git.example.test"], "api.example.test"));
        assert!(!ok(&["*.example.test"], "a.b.example.test"));
        assert!(!ok(&[], "git.example.test"));
    }

    /// The guest picks the TLS server name, so a wildcard would send the value
    /// to any name under it.
    #[test]
    fn credential_hosts_are_exact_names() {
        let message = compile_err(&typed(
            &["*.example.test"],
            vec![credential(
                &["*.example.test"],
                "Authorization",
                "Bearer t1",
            )],
        ));
        assert!(message.contains("wildcard"), "{message}");
    }

    #[test]
    fn rejects_bad_host_patterns() {
        for bad_host in [
            "",
            "*",
            "git.*",
            "*git.example.test",
            "*.*.example.test",
            "git.example.test.",
            "git.example.test:443",
            "git.example.test/path",
            "10.0.0.1",
            "[::1]",
            "bücher.example.test",
        ] {
            let message = compile_err(&typed(&[bad_host], vec![]));
            assert!(
                message.contains("policy.network.allow_hosts"),
                "{bad_host}: {message}"
            );
        }
    }

    #[test]
    fn rejects_bad_header_names() {
        for name in [
            "",
            "Bad Name",
            "X:Colon",
            "Host",
            "connection",
            "Transfer-Encoding",
            "Content-Length",
            "Proxy-Authorization",
            "Upgrade",
            "Expect",
            "HTTP2-Settings",
            "Accept-Encoding",
            "X-HTTP-Method-Override",
            ":authority",
        ] {
            compile_err(&typed(
                &["git.example.test"],
                vec![credential(&["git.example.test"], name, "Bearer t1")],
            ));
        }
        compile_err(&typed(
            &["git.example.test"],
            vec![credential(
                &["git.example.test"],
                &"x".repeat(engram_egress_proxy::inject::MAX_STATIC_HEADER_NAME_BYTES + 1),
                "Bearer t1",
            )],
        ));
    }

    #[test]
    fn rejects_bad_header_values_without_echoing_them() {
        for value in [
            String::new(),
            "t1-shor".into(),
            "Bearer t1\r\nX-Injected: 1".into(),
            "Bearer t1\nX".into(),
            "Bearer \0t1".into(),
            "Bearer \x7ft1".into(),
            "Bearer t1-lönger".into(),
            " Bearer t1".into(),
            "Bearer t1 ".into(),
            "x".repeat(engram_egress_proxy::inject::MAX_STATIC_HEADER_VALUE_BYTES + 1),
        ] {
            let message = compile_err(&typed(
                &["git.example.test"],
                vec![credential(&["git.example.test"], "Authorization", &value)],
            ));
            if !value.is_empty() {
                assert!(!message.contains(&value), "{message}");
            }
        }
        // A tab inside the value is allowed.
        assert!(compose(
            None,
            Some(&typed(
                &["git.example.test"],
                vec![credential(
                    &["git.example.test"],
                    "Authorization",
                    "Bearer\tt1"
                )],
            )),
            now(),
        )
        .is_ok());
    }

    #[test]
    fn rejects_an_expiry_that_is_not_in_the_future() {
        for at in [now(), now() - chrono::Duration::seconds(1)] {
            let c = with_expiry(
                credential(&["git.example.test"], "Authorization", "Bearer t1"),
                at,
            );
            let message = compile_err(&typed(&["git.example.test"], vec![c]));
            assert!(message.contains("expires_at"), "{message}");
        }
    }

    #[test]
    fn rejects_two_values_for_one_header_on_one_host() {
        let message = compile_err(&typed(
            &["git.example.test"],
            vec![
                credential(&["git.example.test"], "Authorization", "Bearer t1"),
                credential(&["GIT.example.test"], "authorization", "Bearer t2"),
            ],
        ));
        assert!(message.contains("policy.credentials[0]"), "{message}");
        // Disjoint hosts and different headers for one host are fine.
        assert!(compose(
            None,
            Some(&typed(
                &["*.example.test"],
                vec![
                    credential(&["a.example.test"], "Authorization", "Bearer t1"),
                    credential(&["b.example.test"], "Authorization", "Bearer t2"),
                ],
            )),
            now(),
        )
        .is_ok());
        assert!(compose(
            None,
            Some(&typed(
                &["git.example.test"],
                vec![
                    credential(&["git.example.test"], "Authorization", "Bearer t1"),
                    credential(&["git.example.test"], "X-Api-Key", "key-0001"),
                ],
            )),
            now(),
        )
        .is_ok());
    }

    #[test]
    fn rejects_counts_over_the_limits() {
        let hosts: Vec<String> = (0..=MAX_ALLOW_HOSTS)
            .map(|i| format!("h{i}.example.test"))
            .collect();
        let refs: Vec<&str> = hosts.iter().map(String::as_str).collect();
        compile_err(&typed(&refs, vec![]));

        let credentials = (0..=MAX_CREDENTIALS)
            .map(|i| credential(&["git.example.test"], &format!("X-H{i}"), "value-01"))
            .collect();
        compile_err(&typed(&["git.example.test"], credentials));

        let many: Vec<String> = (0..=MAX_CREDENTIAL_HOSTS)
            .map(|i| format!("h{i}.example.test"))
            .collect();
        let many_refs: Vec<&str> = many.iter().map(String::as_str).collect();
        compile_err(&typed(
            &["*.example.test"],
            vec![credential(&many_refs, "Authorization", "Bearer t1")],
        ));
        compile_err(&typed(
            &["git.example.test"],
            vec![credential(&[], "Authorization", "Bearer t1")],
        ));
    }

    #[test]
    fn debug_output_redacts_values() {
        let c = credential(&["git.example.test"], "Authorization", "Bearer t1");
        let values = CredentialValues(BTreeMap::from([("0".to_string(), "Bearer t1".to_string())]));
        let shown = format!("{c:?} {values:?}");
        assert!(!shown.contains("Bearer t1"), "{shown}");
        assert!(shown.contains("<redacted>"), "{shown}");
    }
}
