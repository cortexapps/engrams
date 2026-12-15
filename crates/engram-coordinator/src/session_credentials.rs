//! Per-session header credentials: an inject entry of the session policy
//! whose `session_value` names a key of the create request's `secrets` map.
//!
//! [`take`] checks each such entry at create, and moves each named value out
//! of the request's `secrets` into a separate [`CredentialValues`] map. The
//! create path seals that map into `session_credential_values`, so the value
//! never joins the env overrides that are sealed in `session_secrets` and
//! replayed into the guest. `resolve_inject_entries` opens the sealed map to
//! fill in each value.

use std::collections::{BTreeMap, HashMap};

use engram_core::types::integration::CredentialMintSource;
use engram_core::types::{IntegrationInject, IntegrationPolicy};
use engram_core::SessionId;
use engram_egress_proxy::HostSpec;
use serde::{Deserialize, Serialize};

use crate::error::ApiError;
use crate::state::SharedState;

/// The header values of one session, keyed by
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

/// Check the `session_value` entries of the create request's policy, and
/// take the values they name out of `secrets`.
///
/// A `session_value` entry has no other source, uses the `{}` template,
/// goes only to exact DNS host names, has a header name and a value the
/// proxy can send, names a key that `secrets` holds, and sets no header that
/// another inject entry also sets for one of its hosts (the proxy would
/// refuse every such request). Other entries are not checked here.
pub(crate) fn take(
    policy: Option<&IntegrationPolicy>,
    secrets: &mut Option<HashMap<String, String>>,
) -> Result<Option<CredentialValues>, ApiError> {
    let Some(policy) = policy else {
        return Ok(None);
    };
    let mut values = BTreeMap::new();
    let label = |index: usize| match index.checked_sub(policy.injects.len()) {
        Some(i) => format!("mcp_injects[{i}]"),
        None => format!("injects[{index}]"),
    };
    for (index, inject) in policy.all_injects().enumerate() {
        let Some(key) = &inject.session_value else {
            continue;
        };
        let field = format!("integration_policy.{}", label(index));
        if inject.mint_source.is_some() || !inject.secret_ref.is_empty() {
            return Err(bad(format!(
                "{field} has `session_value` and another source; set exactly one"
            )));
        }
        if inject.header_template != "{}" {
            return Err(bad(format!(
                "{field}.header_template must be `{{}}`: the value in `secrets` is the \
                 whole header value"
            )));
        }
        for host in &inject.hosts {
            match HostSpec::parse_host_name(host) {
                Ok(HostSpec::Exact(_)) => {}
                Ok(HostSpec::Wildcard { .. }) => {
                    return Err(bad(format!(
                        "{field}.hosts: `{host}` is a wildcard; a session_value goes only \
                         to exact host names"
                    )))
                }
                Err(e) => return Err(bad(format!("{field}.hosts: {e}"))),
            }
        }
        engram_egress_proxy::inject::check_static_header_name(&inject.header_name)
            .map_err(|e| bad(format!("{field}: {e}")))?;
        if let Some(other) = policy.all_injects().enumerate().position(|(i, other)| {
            i != index
                && sets_same_header(inject, other)
                && (inject.mcp_tool.is_empty()
                    || other.mcp_tool.is_empty()
                    || other.session_value != inject.session_value)
        }) {
            return Err(bad(format!(
                "{field} sets header `{}` for a host that {} also sets it \
                 for; the proxy would refuse every such request",
                inject.header_name,
                label(other)
            )));
        }
        // Two entries may name one key, for example one value for two hosts
        // with different headers.
        if !values.contains_key(key) {
            let value = secrets
                .as_mut()
                .and_then(|map| map.remove(key))
                .ok_or_else(|| {
                    bad(format!(
                        "{field}.session_value names `{key}`, which `secrets` does not hold"
                    ))
                })?;
            values.insert(key.clone(), value);
        }
        // The message never shows the value.
        engram_egress_proxy::inject::check_static_header_value(&values[key])
            .map_err(|e| bad(format!("the `secrets` value for {field}: {e}")))?;
    }
    Ok((!values.is_empty()).then_some(CredentialValues(values)))
}

/// Would `other` set `entry`'s header on one of `entry`'s (exact) hosts? A
/// connection mint renders its own header name when it mints, so it counts
/// as setting every header.
pub(crate) fn sets_same_header(entry: &IntegrationInject, other: &IntegrationInject) -> bool {
    let header_known = !matches!(
        other.mint_source,
        Some(CredentialMintSource::Connection { .. })
    );
    if header_known && !other.header_name.eq_ignore_ascii_case(&entry.header_name) {
        return false;
    }
    other.hosts.iter().any(|pattern| {
        HostSpec::parse(pattern).is_ok_and(|spec| entry.hosts.iter().any(|h| spec.matches(h)))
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
    crate::session_secrets::seal_session_json(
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
            crate::session_secrets::open_session_json(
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

    fn inject(hosts: &[&str], name: &str) -> IntegrationInject {
        IntegrationInject {
            mcp_tool: String::new(),
            hosts: hosts.iter().map(|h| h.to_string()).collect(),
            header_name: name.into(),
            header_template: "{}".into(),
            secret_ref: String::new(),
            mint_source: None,
            session_value: Some("GIT_AUTH".into()),
            methods: Vec::new(),
            path_globs: Vec::new(),
            graphql_operation: String::new(),
            graphql_field: String::new(),
        }
    }

    /// An entry with a `secret_ref` source, as connector policies have.
    fn secret_ref_entry(hosts: &[&str], name: &str) -> IntegrationInject {
        IntegrationInject {
            session_value: None,
            secret_ref: "api-token".into(),
            ..inject(hosts, name)
        }
    }

    fn policy(injects: Vec<IntegrationInject>) -> IntegrationPolicy {
        IntegrationPolicy {
            injects,
            ..Default::default()
        }
    }

    fn secrets(pairs: &[(&str, &str)]) -> Option<HashMap<String, String>> {
        Some(
            pairs
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect(),
        )
    }

    fn take_err(policy: &IntegrationPolicy, value: &str) -> String {
        match take(Some(policy), &mut secrets(&[("GIT_AUTH", value)])) {
            Err(ApiError::BadRequest(message)) => message,
            other => panic!("expected BadRequest, got {other:?}"),
        }
    }

    #[test]
    fn mcp_session_value_is_sealed_once_for_multiple_tools() {
        let mut policy = policy(vec![]);
        for tool in ["list", "read"] {
            let mut rule = inject(&["mcp.example.test"], "Authorization");
            rule.mcp_tool = tool.into();
            rule.path_globs = vec!["/mcp".into()];
            policy.mcp_injects.push(rule);
        }
        let mut map = secrets(&[("GIT_AUTH", "Bearer fixture")]);
        let values = take(Some(&policy), &mut map).unwrap().unwrap();
        assert_eq!(values.get("GIT_AUTH"), Some("Bearer fixture"));
        assert!(!map.unwrap_or_default().contains_key("GIT_AUTH"));
        policy.mcp_injects[1].session_value = Some("OTHER".into());
        assert!(take_err(&policy, "fixture").contains("mcp_injects[0] sets header"));
    }

    #[test]
    fn moves_the_named_value_out_of_secrets() {
        let mut map = secrets(&[("GIT_AUTH", "Basic dXNlcjp0MQ=="), ("EDITOR", "vi")]);
        let values = take(
            Some(&policy(vec![inject(
                &["git.example.test"],
                "Authorization",
            )])),
            &mut map,
        )
        .unwrap()
        .unwrap();
        assert_eq!(values.get("GIT_AUTH"), Some("Basic dXNlcjp0MQ=="));
        // The value no longer reaches the env overrides; other keys stay.
        assert_eq!(map, secrets(&[("EDITOR", "vi")]));
    }

    /// Entries without `session_value` are left exactly as they are: no
    /// check runs on them, and `secrets` is untouched.
    #[test]
    fn other_entries_are_not_checked_and_take_nothing() {
        let mut map = secrets(&[("EDITOR", "vi")]);
        let unusual = policy(vec![
            secret_ref_entry(&["10.0.0.1"], "Authorization"),
            secret_ref_entry(&["api.example.test:8443"], "Host"),
        ]);
        assert_eq!(take(Some(&unusual), &mut map).unwrap(), None);
        assert_eq!(map, secrets(&[("EDITOR", "vi")]));
        assert_eq!(take(None, &mut map).unwrap(), None);
    }

    #[test]
    fn the_named_key_must_be_in_secrets() {
        let policy = policy(vec![inject(&["git.example.test"], "Authorization")]);
        for mut map in [None, secrets(&[("OTHER", "Bearer t1")])] {
            assert!(matches!(
                take(Some(&policy), &mut map),
                Err(ApiError::BadRequest(m)) if m.contains("does not hold")
            ));
        }
    }

    #[test]
    fn a_session_value_has_no_other_source_and_the_plain_template() {
        let mut with_ref = inject(&["git.example.test"], "Authorization");
        with_ref.secret_ref = "git-token".into();
        assert!(take_err(&policy(vec![with_ref]), "Bearer t1").contains("exactly one"));
        let mut templated = inject(&["git.example.test"], "Authorization");
        templated.header_template = "Bearer {}".into();
        assert!(take_err(&policy(vec![templated]), "Bearer t1").contains("header_template"));
    }

    /// The guest picks the TLS server name, so a wildcard would send the value
    /// to any name under it.
    #[test]
    fn a_session_value_goes_only_to_exact_host_names() {
        let message = take_err(
            &policy(vec![inject(&["*.example.test"], "Authorization")]),
            "Bearer t1",
        );
        assert!(message.contains("wildcard"), "{message}");
        for host in ["git.example.test:443", "10.0.0.1", "git.example.test."] {
            let message = take_err(&policy(vec![inject(&[host], "Authorization")]), "Bearer t1");
            assert!(message.contains("not a DNS host name"), "{host}: {message}");
        }
    }

    #[test]
    fn rejects_bad_header_names_and_values_without_echoing_values() {
        for name in ["Host", "Bad Name", ":authority"] {
            let message = take_err(
                &policy(vec![inject(&["git.example.test"], name)]),
                "Bearer t1",
            );
            assert!(message.contains("header name"), "{name}: {message}");
        }
        for value in [
            "t1-shor",
            "Bearer t1\r\nX-Injected: 1",
            "Bearer \0t1",
            "Bearer t1-lönger",
            " Bearer t1",
        ] {
            let message = take_err(
                &policy(vec![inject(&["git.example.test"], "Authorization")]),
                value,
            );
            assert!(message.contains("header value"), "{message}");
            assert!(!message.contains(value), "{message}");
        }
    }

    /// The proxy refuses a request that two entries give different values
    /// for one header, so such a policy is refused at create, where the
    /// caller sees why.
    #[test]
    fn refuses_a_header_that_another_entry_also_sets_for_the_host() {
        let session = inject(&["git.example.test"], "Authorization");
        let conflicts = [
            // Another session value.
            IntegrationInject {
                session_value: Some("OTHER".into()),
                ..inject(&["GIT.example.test"], "authorization")
            },
            // A secret_ref entry, through a wildcard.
            secret_ref_entry(&["*.example.test"], "Authorization"),
            // A connection mint, whose header the mint renders: any header.
            IntegrationInject {
                secret_ref: String::new(),
                mint_source: Some(CredentialMintSource::Connection {
                    connection_id: "github-default".into(),
                    provider: "github".into(),
                }),
                ..secret_ref_entry(&["git.example.test"], "")
            },
            // An OAuth entry names its header.
            IntegrationInject {
                secret_ref: String::new(),
                mint_source: Some(CredentialMintSource::OauthConnector {
                    connection_id: "gitlab-default".into(),
                    provider: "gitlab".into(),
                }),
                ..secret_ref_entry(&["git.example.test"], "Authorization")
            },
        ];
        for other in conflicts {
            let mut map = secrets(&[("GIT_AUTH", "Bearer t1"), ("OTHER", "Bearer t2")]);
            assert!(
                matches!(
                    take(Some(&policy(vec![session.clone(), other.clone()])), &mut map),
                    Err(ApiError::BadRequest(m)) if m.contains("also sets it")
                ),
                "{other:?}"
            );
        }
        // Another header, or another host, is fine.
        let mut map = secrets(&[("GIT_AUTH", "Bearer t1")]);
        let fine = policy(vec![
            session,
            secret_ref_entry(&["git.example.test"], "X-Api-Key"),
            secret_ref_entry(&["api.example.test"], "Authorization"),
        ]);
        assert!(take(Some(&fine), &mut map).unwrap().is_some());
    }

    #[test]
    fn debug_output_redacts_values() {
        let values = CredentialValues(BTreeMap::from([("0".to_string(), "Bearer t1".to_string())]));
        let shown = format!("{values:?}");
        assert!(!shown.contains("Bearer t1"), "{shown}");
        assert!(shown.contains("<redacted>"), "{shown}");
    }
}
