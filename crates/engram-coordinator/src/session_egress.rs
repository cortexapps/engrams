//! The typed egress field of a session create: one session's network
//! allowlist and the HTTP header credentials the host proxy adds to its
//! requests.
//!
//! [`compose`] turns the field into the session's [`IntegrationPolicy`],
//! which holds the hosts, header names, expiries, and value keys, and a
//! separate [`HeaderValues`] map that the create path seals into
//! `session_credential_values`. The policy then takes the same persist, boot,
//! and resume path as any other session policy; `resolve_inject_entries`
//! opens the sealed map to fill in each value.

use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use engram_core::types::image::NetworkPolicy;
use engram_core::types::{IntegrationInject, IntegrationPolicy};
use engram_core::SessionId;
use engram_egress_proxy::{HostList, HostSpec};
use serde::{Deserialize, Serialize};

use crate::error::ApiError;
use crate::state::SharedState;

const MAX_ALLOW_HOSTS: usize = 64;
const MAX_CREDENTIALS: usize = 16;
const MAX_CREDENTIAL_HOSTS: usize = 16;

/// The create request's typed egress field.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SessionEgress {
    /// Host patterns (`HostSpec` syntax) the session can reach.
    pub allow_hosts: Vec<String>,
    pub credentials: Vec<HeaderCredential>,
}

/// One header the proxy adds to the session's requests to `hosts`.
#[derive(Clone, PartialEq, Eq)]
pub struct HeaderCredential {
    pub hosts: Vec<String>,
    pub header_name: String,
    pub header_value: String,
    pub expires_at: Option<DateTime<Utc>>,
}

impl std::fmt::Debug for HeaderCredential {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HeaderCredential")
            .field("hosts", &self.hosts)
            .field("header_name", &self.header_name)
            .field("header_value", &"<redacted>")
            .field("expires_at", &self.expires_at)
            .finish()
    }
}

/// The header values of one session, keyed by
/// [`IntegrationInject::session_value`]. The plaintext of a
/// `session_credential_values` row.
#[derive(Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct HeaderValues(BTreeMap<String, String>);

impl HeaderValues {
    pub fn get(&self, key: &str) -> Option<&str> {
        self.0.get(key).map(String::as_str)
    }
}

impl std::fmt::Debug for HeaderValues {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_map()
            .entries(self.0.keys().map(|key| (key, "<redacted>")))
            .finish()
    }
}

/// Apply the one-source rule and compile the typed field.
///
/// A session's policy comes from `integration_policy_json` or from the
/// typed field, never both: two sources would need a merge rule for the
/// network default and for header conflicts that neither caller asked for.
/// `integration_policy_json` may not set `session_value` or `expires_at`
/// either: only the typed field writes them.
pub(crate) fn compose(
    policy: Option<IntegrationPolicy>,
    egress: Option<&SessionEgress>,
    now: DateTime<Utc>,
) -> Result<(Option<IntegrationPolicy>, Option<HeaderValues>), ApiError> {
    if let Some(policy) = &policy {
        if egress.is_some() {
            return Err(ApiError::BadRequest(
                "set either `egress` or `integration_policy_json`, not both".into(),
            ));
        }
        if policy
            .injects
            .iter()
            .any(|i| i.session_value.is_some() || i.expires_at.is_some())
        {
            return Err(ApiError::BadRequest(
                "integration_policy_json may not set `session_value` or `expires_at`; \
                 give per-session header values in `egress`"
                    .into(),
            ));
        }
    }
    match egress {
        None => Ok((policy, None)),
        Some(egress) => {
            let (policy, values) = compile(egress, now)?;
            Ok((Some(policy), values))
        }
    }
}

fn compile(
    egress: &SessionEgress,
    now: DateTime<Utc>,
) -> Result<(IntegrationPolicy, Option<HeaderValues>), ApiError> {
    if egress.allow_hosts.len() > MAX_ALLOW_HOSTS {
        return Err(bad(format!(
            "egress.allow_hosts has {} entries; the limit is {MAX_ALLOW_HOSTS}",
            egress.allow_hosts.len()
        )));
    }
    if egress.credentials.len() > MAX_CREDENTIALS {
        return Err(bad(format!(
            "egress.credentials has {} entries; the limit is {MAX_CREDENTIALS}",
            egress.credentials.len()
        )));
    }

    let mut network = NetworkPolicy::default();
    for raw in &egress.allow_hosts {
        let spec = parse_host(raw, "egress.allow_hosts")?;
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
        .map_err(|e| bad(format!("egress.allow_hosts: {e}")))?;

    let mut injects: Vec<IntegrationInject> = Vec::with_capacity(egress.credentials.len());
    let mut values = BTreeMap::new();
    for (index, credential) in egress.credentials.iter().enumerate() {
        let field = format!("egress.credentials[{index}]");
        let hosts = credential_hosts(credential, &allowed, &field)?;
        check_header(credential, &field)?;
        if let Some(expires_at) = credential.expires_at {
            if expires_at <= now {
                return Err(bad(format!("{field}.expires_at is not in the future")));
            }
        }
        if let Some(other) = injects.iter().position(|earlier| {
            earlier
                .header_name
                .eq_ignore_ascii_case(&credential.header_name)
                && earlier.hosts.iter().any(|h| hosts.contains(h))
        }) {
            return Err(bad(format!(
                "{field} sets header `{}` for a host that egress.credentials[{other}] \
                 also sets it for",
                credential.header_name
            )));
        }
        let key = index.to_string();
        values.insert(key.clone(), credential.header_value.clone());
        injects.push(IntegrationInject {
            hosts,
            header_name: credential.header_name.clone(),
            header_template: "{}".into(),
            secret_ref: String::new(),
            mint_source: None,
            session_value: Some(key),
            expires_at: credential.expires_at,
            methods: Vec::new(),
            path_globs: Vec::new(),
            graphql_operation: String::new(),
            graphql_field: String::new(),
        });
    }

    let policy = IntegrationPolicy {
        injects,
        network,
        ..Default::default()
    };
    let values = (!values.is_empty()).then_some(HeaderValues(values));
    Ok((policy, values))
}

/// The credential's normalized hosts. Each is an exact host name covered by
/// the session's allowlist. A wildcard is refused: the guest picks the TLS
/// server name, so a value sent to `*.example.test` would also go to any
/// name under it that someone else controls.
fn credential_hosts(
    credential: &HeaderCredential,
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
                "{field}.hosts: `{host}` is not covered by egress.allow_hosts"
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
fn check_header(credential: &HeaderCredential, field: &str) -> Result<(), ApiError> {
    use engram_egress_proxy::inject::{
        check_static_header, StaticHeaderError as E, MAX_STATIC_HEADER_NAME_BYTES,
        MAX_STATIC_HEADER_VALUE_BYTES, MIN_STATIC_HEADER_VALUE_BYTES,
    };
    let name = &credential.header_name;
    check_static_header(name, &credential.header_value).map_err(|e| {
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
                "{field}.header_value must have {MIN_STATIC_HEADER_VALUE_BYTES} to \
                 {MAX_STATIC_HEADER_VALUE_BYTES} bytes"
            ),
            E::ValueBytes => format!(
                "{field}.header_value may contain only visible ASCII characters, space, and tab"
            ),
            E::ValueWhitespace => {
                format!("{field}.header_value has leading or trailing whitespace")
            }
        })
    })
}

fn bad(message: String) -> ApiError {
    ApiError::BadRequest(message)
}

/// Seal the session's header values for `session_credential_values`.
pub(crate) async fn seal(
    state: &SharedState,
    session_id: SessionId,
    values: &HeaderValues,
) -> Result<engram_core::types::registry::SessionSecrets, ApiError> {
    crate::api::sessions::seal_session_json(state, session_id, values, "session credential values")
        .await
}

/// Open the session's sealed header values, or `None` when it has none.
pub(crate) async fn load(
    state: &SharedState,
    session_id: SessionId,
) -> Result<Option<HeaderValues>, ApiError> {
    match state
        .services
        .meta
        .get_session_credential_values(session_id)
        .await?
    {
        Some(row) => Ok(Some(
            crate::api::sessions::open_session_json(state, row, "session credential values")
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

    fn credential(hosts: &[&str], name: &str, value: &str) -> HeaderCredential {
        HeaderCredential {
            hosts: hosts.iter().map(|h| h.to_string()).collect(),
            header_name: name.into(),
            header_value: value.into(),
            expires_at: None,
        }
    }

    fn egress(allow: &[&str], credentials: Vec<HeaderCredential>) -> SessionEgress {
        SessionEgress {
            allow_hosts: allow.iter().map(|h| h.to_string()).collect(),
            credentials,
        }
    }

    fn compile_err(egress: &SessionEgress) -> String {
        match compose(None, Some(egress), now()) {
            Err(ApiError::BadRequest(message)) => message,
            other => panic!("expected BadRequest, got {other:?}"),
        }
    }

    #[test]
    fn compiles_network_and_a_session_value_inject() {
        let expires = now() + chrono::Duration::hours(1);
        let mut git = credential(&["Git.Example.Test"], "Authorization", "Basic dXNlcjp0MQ==");
        git.expires_at = Some(expires);
        let (policy, values) = compose(
            None,
            Some(&egress(&["git.example.test", "*.Example.Test"], vec![git])),
            now(),
        )
        .unwrap();
        let policy = policy.unwrap();
        assert_eq!(policy.network.allow_hosts, vec!["git.example.test"]);
        assert_eq!(policy.network.allow_host_patterns, vec!["*.example.test"]);
        assert_eq!(
            policy.network.default,
            engram_core::types::image::NetworkDefault::Deny
        );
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
                methods: Vec::new(),
                path_globs: Vec::new(),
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
    fn allowlist_only_has_no_values() {
        let (policy, values) =
            compose(None, Some(&egress(&["pkg.example.test"], vec![])), now()).unwrap();
        assert!(values.is_none());
        assert!(policy.unwrap().injects.is_empty());
    }

    #[test]
    fn egress_and_a_json_policy_are_mutually_exclusive() {
        let err = compose(
            Some(IntegrationPolicy::default()),
            Some(&egress(&["git.example.test"], vec![])),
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
                Some(&egress(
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
        let message = compile_err(&egress(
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
            let message = compile_err(&egress(&[bad_host], vec![]));
            assert!(
                message.contains("egress.allow_hosts"),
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
            compile_err(&egress(
                &["git.example.test"],
                vec![credential(&["git.example.test"], name, "Bearer t1")],
            ));
        }
        compile_err(&egress(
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
            "t1-short".get(..7).unwrap().into(),
            "Bearer t1\r\nX-Injected: 1".into(),
            "Bearer t1\nX".into(),
            "Bearer \0t1".into(),
            "Bearer \x7ft1".into(),
            "Bearer t1-lönger".into(),
            " Bearer t1".into(),
            "Bearer t1 ".into(),
            "x".repeat(engram_egress_proxy::inject::MAX_STATIC_HEADER_VALUE_BYTES + 1),
        ] {
            let message = compile_err(&egress(
                &["git.example.test"],
                vec![credential(&["git.example.test"], "Authorization", &value)],
            ));
            if !value.is_empty() {
                assert!(!message.contains(&value), "{message}");
            }
        }
        // A tab is allowed.
        assert!(compose(
            None,
            Some(&egress(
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
        for expires_at in [now(), now() - chrono::Duration::seconds(1)] {
            let mut c = credential(&["git.example.test"], "Authorization", "Bearer t1");
            c.expires_at = Some(expires_at);
            let message = compile_err(&egress(&["git.example.test"], vec![c]));
            assert!(message.contains("expires_at"), "{message}");
        }
    }

    #[test]
    fn rejects_two_values_for_one_header_on_one_host() {
        let message = compile_err(&egress(
            &["git.example.test"],
            vec![
                credential(&["git.example.test"], "Authorization", "Bearer t1"),
                credential(&["GIT.example.test"], "authorization", "Bearer t2"),
            ],
        ));
        assert!(message.contains("egress.credentials[0]"), "{message}");
        // Disjoint hosts and different headers for one host are fine.
        assert!(compose(
            None,
            Some(&egress(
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
            Some(&egress(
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
        compile_err(&egress(&refs, vec![]));

        let credentials = (0..=MAX_CREDENTIALS)
            .map(|i| credential(&["git.example.test"], &format!("X-H{i}"), "value-01"))
            .collect();
        compile_err(&egress(&["git.example.test"], credentials));

        let many: Vec<String> = (0..=MAX_CREDENTIAL_HOSTS)
            .map(|i| format!("h{i}.example.test"))
            .collect();
        let many_refs: Vec<&str> = many.iter().map(String::as_str).collect();
        compile_err(&egress(
            &["*.example.test"],
            vec![credential(&many_refs, "Authorization", "Bearer t1")],
        ));
        compile_err(&egress(
            &["git.example.test"],
            vec![credential(&[], "Authorization", "Bearer t1")],
        ));
    }

    #[test]
    fn debug_output_redacts_values() {
        let c = credential(&["git.example.test"], "Authorization", "Bearer t1");
        let values = HeaderValues(BTreeMap::from([("0".to_string(), "Bearer t1".to_string())]));
        let shown = format!("{c:?} {values:?}");
        assert!(!shown.contains("Bearer t1"), "{shown}");
        assert!(shown.contains("<redacted>"), "{shown}");
    }
}
