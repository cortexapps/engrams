//! Per-session header credentials: an inject entry of the session policy
//! whose `session_value` names a key of the create request's `secrets` map.
//!
//! [`take`] checks every inject entry of the policy at create, and moves
//! each named value out of the request's `secrets` into a separate
//! [`CredentialValues`] map. The create path seals that map into
//! `session_credential_values`, so the value never joins the env overrides
//! that are sealed in `session_secrets` and replayed into the guest.
//! `resolve_inject_entries` opens the sealed map to fill in each value.

use std::collections::{BTreeMap, HashMap};

use chrono::{DateTime, Utc};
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

/// Check every inject entry of the create request's policy, and take the
/// values its `session_value` entries name out of `secrets`.
///
/// Every entry: each host is a DNS host name (a leading wildcard label is
/// allowed), and a header name that the entry sets is one the proxy can
/// send. A `session_value` entry also: has no other source, goes only to
/// exact host names, names a key that `secrets` holds, has a value the
/// proxy can send, has an `expires_at` in the future if it has one, and
/// does not set the same header for a host as an earlier such entry. Only
/// a `session_value` entry may carry `expires_at`.
pub(crate) fn take(
    policy: Option<&IntegrationPolicy>,
    secrets: &mut Option<HashMap<String, String>>,
    now: DateTime<Utc>,
) -> Result<Option<CredentialValues>, ApiError> {
    let Some(policy) = policy else {
        return Ok(None);
    };
    let mut values = BTreeMap::new();
    let mut session_entries: Vec<&IntegrationInject> = Vec::new();
    for (index, inject) in policy.injects.iter().enumerate() {
        let field = format!("integration_policy.injects[{index}]");
        for host in &inject.hosts {
            HostSpec::parse_host_name(host).map_err(|e| bad(format!("{field}.hosts: {e}")))?;
        }
        // A mint source may leave the header to the integration that mints it.
        if !(inject.mint_source.is_some() && inject.header_name.is_empty()) {
            check_header_name(&inject.header_name, &field)?;
        }
        let Some(key) = &inject.session_value else {
            if inject.expires_at.is_some() {
                return Err(bad(format!(
                    "{field}.expires_at is only for an entry with `session_value`"
                )));
            }
            continue;
        };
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
            if host.contains('*') {
                return Err(bad(format!(
                    "{field}.hosts: `{host}` is a wildcard; a session_value goes only to \
                     exact host names"
                )));
            }
        }
        if let Some(expires_at) = inject.expires_at {
            if expires_at <= now {
                return Err(bad(format!("{field}.expires_at is not in the future")));
            }
        }
        if let Some(other) = session_entries.iter().position(|earlier| {
            earlier
                .header_name
                .eq_ignore_ascii_case(&inject.header_name)
                && earlier
                    .hosts
                    .iter()
                    .any(|a| inject.hosts.iter().any(|b| a.eq_ignore_ascii_case(b)))
        }) {
            return Err(bad(format!(
                "{field} sets header `{}` for a host that an earlier session_value entry \
                 ({other}) also sets it for",
                inject.header_name
            )));
        }
        session_entries.push(inject);
        // Two entries may name one key, for example one value for two hosts.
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
        check_header_value(&values[key], &field)?;
    }
    Ok((!values.is_empty()).then_some(CredentialValues(values)))
}

fn check_header_name(name: &str, field: &str) -> Result<(), ApiError> {
    use engram_egress_proxy::inject::{
        check_static_header_name, StaticHeaderError as E, MAX_STATIC_HEADER_NAME_BYTES,
    };
    check_static_header_name(name).map_err(|e| {
        bad(match e {
            E::RefusedName => format!(
                "{field}.header_name `{name}` is a pseudo-header, a connection or framing \
                 header, or a header that changes how the request is read, and cannot be set"
            ),
            _ => format!(
                "{field}.header_name must be an HTTP field name of 1 to \
                 {MAX_STATIC_HEADER_NAME_BYTES} bytes"
            ),
        })
    })
}

/// The message never shows the value.
fn check_header_value(value: &str, field: &str) -> Result<(), ApiError> {
    use engram_egress_proxy::inject::{
        check_static_header_value, StaticHeaderError as E, MAX_STATIC_HEADER_VALUE_BYTES,
        MIN_STATIC_HEADER_VALUE_BYTES,
    };
    check_static_header_value(value).map_err(|e| {
        bad(match e {
            E::ValueLength => format!(
                "the `secrets` value for {field} must have {MIN_STATIC_HEADER_VALUE_BYTES} to \
                 {MAX_STATIC_HEADER_VALUE_BYTES} bytes"
            ),
            E::ValueWhitespace => {
                format!("the `secrets` value for {field} has leading or trailing whitespace")
            }
            _ => format!(
                "the `secrets` value for {field} may contain only visible ASCII characters, \
                 space, and tab"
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

    fn inject(hosts: &[&str], name: &str) -> IntegrationInject {
        IntegrationInject {
            hosts: hosts.iter().map(|h| h.to_string()).collect(),
            header_name: name.into(),
            header_template: "{}".into(),
            secret_ref: String::new(),
            mint_source: None,
            session_value: Some("GIT_AUTH".into()),
            expires_at: None,
            methods: Vec::new(),
            path_globs: Vec::new(),
            graphql_operation: String::new(),
            graphql_field: String::new(),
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
        match take(Some(policy), &mut secrets(&[("GIT_AUTH", value)]), now()) {
            Err(ApiError::BadRequest(message)) => message,
            other => panic!("expected BadRequest, got {other:?}"),
        }
    }

    #[test]
    fn moves_the_named_value_out_of_secrets() {
        let mut map = secrets(&[("GIT_AUTH", "Basic dXNlcjp0MQ=="), ("EDITOR", "vi")]);
        let mut entry = inject(&["git.example.test"], "Authorization");
        entry.expires_at = Some(now() + chrono::Duration::hours(1));
        let values = take(Some(&policy(vec![entry])), &mut map, now())
            .unwrap()
            .unwrap();
        assert_eq!(values.get("GIT_AUTH"), Some("Basic dXNlcjp0MQ=="));
        // The value no longer reaches the env overrides; other keys stay.
        assert_eq!(map, secrets(&[("EDITOR", "vi")]));
    }

    #[test]
    fn a_policy_with_no_session_value_takes_nothing() {
        let mut map = secrets(&[("EDITOR", "vi")]);
        let mut entry = inject(&["api.example.test"], "Authorization");
        entry.session_value = None;
        entry.secret_ref = "api-token".into();
        assert_eq!(
            take(Some(&policy(vec![entry])), &mut map, now()).unwrap(),
            None
        );
        assert_eq!(map, secrets(&[("EDITOR", "vi")]));
        assert_eq!(take(None, &mut map, now()).unwrap(), None);
    }

    #[test]
    fn the_named_key_must_be_in_secrets() {
        let policy = policy(vec![inject(&["git.example.test"], "Authorization")]);
        for mut map in [None, secrets(&[("OTHER", "Bearer t1")])] {
            assert!(matches!(
                take(Some(&policy), &mut map, now()),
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
    }

    #[test]
    fn expires_at_is_for_a_session_value_and_in_the_future() {
        let mut past = inject(&["git.example.test"], "Authorization");
        past.expires_at = Some(now());
        assert!(take_err(&policy(vec![past]), "Bearer t1").contains("expires_at"));
        let mut json_expiry = inject(&["api.example.test"], "Authorization");
        json_expiry.session_value = None;
        json_expiry.secret_ref = "api-token".into();
        json_expiry.expires_at = Some(now() + chrono::Duration::hours(1));
        assert!(take_err(&policy(vec![json_expiry]), "Bearer t1").contains("only for"));
    }

    #[test]
    fn rejects_bad_values_without_echoing_them() {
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
            assert!(!message.contains(value), "{message}");
        }
    }

    #[test]
    fn rejects_two_values_for_one_header_on_one_host() {
        let mut second = inject(&["GIT.example.test"], "authorization");
        second.session_value = Some("OTHER".into());
        let mut map = secrets(&[("GIT_AUTH", "Bearer t1"), ("OTHER", "Bearer t2")]);
        assert!(matches!(
            take(
                Some(&policy(vec![inject(&["git.example.test"], "Authorization"), second])),
                &mut map,
                now()
            ),
            Err(ApiError::BadRequest(m)) if m.contains("earlier")
        ));
    }

    /// The host and header-name rules apply to every inject entry, so a bad
    /// entry is refused at create where the caller sees it.
    #[test]
    fn every_entry_is_checked() {
        let other = |hosts: &[&str], name: &str| {
            let mut entry = inject(hosts, name);
            entry.session_value = None;
            entry.secret_ref = "api-token".into();
            entry
        };
        for entry in [
            other(&["api.example.test:443"], "Authorization"),
            other(&["10.0.0.1"], "Authorization"),
            other(&["api.example.test"], "Host"),
            other(&["api.example.test"], "Bad Name"),
        ] {
            assert!(take(Some(&policy(vec![entry])), &mut None, now()).is_err());
        }
        // What connector policies use today passes: a wildcard host, an
        // underscore in a header name, and a mint entry with no header.
        let mut mint = other(&["api.github.com"], "");
        mint.secret_ref = String::new();
        mint.mint_source = Some(
            engram_core::types::integration::CredentialMintSource::Connection {
                connection_id: "github-default".into(),
                provider: "github".into(),
            },
        );
        let ok = policy(vec![
            other(&["*.atlassian.net"], "Authorization"),
            other(&["api.datadoghq.com"], "DD_API_KEY"),
            mint,
        ]);
        assert_eq!(take(Some(&ok), &mut None, now()).unwrap(), None);
    }

    #[test]
    fn debug_output_redacts_values() {
        let values = CredentialValues(BTreeMap::from([("0".to_string(), "Bearer t1".to_string())]));
        let shown = format!("{values:?}");
        assert!(!shown.contains("Bearer t1"), "{shown}");
        assert!(shown.contains("<redacted>"), "{shown}");
    }
}
