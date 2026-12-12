//! Session labels: operator metadata as a validated string-to-string map.
//!
//! A caller sets labels at create (for example `team=a`, `job=j1`) and
//! lists sessions by them. Labels are immutable after create and have no
//! effect on placement. The same rules validate a create request's labels
//! and a list request's selector.

use std::collections::BTreeMap;
use std::fmt;

/// The most labels one session (or one selector) can carry.
pub const MAX_LABELS: usize = 32;
/// The longest label key, in bytes.
pub const MAX_LABEL_KEY_BYTES: usize = 63;
/// The longest label value, in bytes.
pub const MAX_LABEL_VALUE_BYTES: usize = 255;
/// How many characters of a rejected key an error repeats.
const KEY_PREFIX_CHARS: usize = 16;

/// A label map that obeys the limits above. Keys are non-empty and use only
/// `a-z`, `0-9`, `-`, `_`, `.` and `/`. Values have no control characters:
/// Postgres `jsonb` rejects the NUL character, and logs print values
/// verbatim.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SessionLabels(BTreeMap<String, String>);

/// Why a label map is not valid. A variant for a rejected key carries only
/// the key's length and first characters, so an error stays small whatever
/// the caller sent. A value error names its key, which has passed the key
/// rules by then.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LabelError {
    TooMany { count: usize },
    EmptyKey,
    KeyTooLong { prefix: String, len: usize },
    KeyCharset { prefix: String },
    ValueTooLong { key: String, len: usize },
    ValueControlChar { key: String },
}

impl fmt::Display for LabelError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::TooMany { count } => {
                write!(f, "{count} labels given; the maximum is {MAX_LABELS}")
            }
            Self::EmptyKey => write!(f, "a label key must not be empty"),
            Self::KeyTooLong { prefix, len } => write!(
                f,
                "label key starting {prefix:?} is {len} bytes; the maximum is \
                 {MAX_LABEL_KEY_BYTES}"
            ),
            Self::KeyCharset { prefix } => write!(
                f,
                "label key starting {prefix:?} may use only a-z, 0-9, '-', '_', '.' and '/'"
            ),
            Self::ValueTooLong { key, len } => write!(
                f,
                "the value of label {key:?} is {len} bytes; the maximum is \
                 {MAX_LABEL_VALUE_BYTES}"
            ),
            Self::ValueControlChar { key } => {
                write!(f, "the value of label {key:?} contains a control character")
            }
        }
    }
}

impl std::error::Error for LabelError {}

fn key_prefix(key: &str) -> String {
    key.chars().take(KEY_PREFIX_CHARS).collect()
}

impl SessionLabels {
    pub fn as_map(&self) -> &BTreeMap<String, String> {
        &self.0
    }

    /// True when `labels` holds every key=value pair of this selector. An
    /// empty selector matches every label map.
    pub fn matches(&self, labels: &BTreeMap<String, String>) -> bool {
        self.0.iter().all(|(k, v)| labels.get(k) == Some(v))
    }
}

impl TryFrom<BTreeMap<String, String>> for SessionLabels {
    type Error = LabelError;

    fn try_from(map: BTreeMap<String, String>) -> Result<Self, Self::Error> {
        if map.len() > MAX_LABELS {
            return Err(LabelError::TooMany { count: map.len() });
        }
        for (key, value) in &map {
            if key.is_empty() {
                return Err(LabelError::EmptyKey);
            }
            if key.len() > MAX_LABEL_KEY_BYTES {
                return Err(LabelError::KeyTooLong {
                    prefix: key_prefix(key),
                    len: key.len(),
                });
            }
            if !key
                .bytes()
                .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'/'))
            {
                return Err(LabelError::KeyCharset {
                    prefix: key_prefix(key),
                });
            }
            if value.len() > MAX_LABEL_VALUE_BYTES {
                return Err(LabelError::ValueTooLong {
                    key: key.clone(),
                    len: value.len(),
                });
            }
            if value.chars().any(char::is_control) {
                return Err(LabelError::ValueControlChar { key: key.clone() });
            }
        }
        Ok(Self(map))
    }
}

impl From<SessionLabels> for BTreeMap<String, String> {
    fn from(labels: SessionLabels) -> Self {
        labels.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(pairs: &[(&str, &str)]) -> Result<SessionLabels, LabelError> {
        SessionLabels::try_from(
            pairs
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect::<BTreeMap<_, _>>(),
        )
    }

    #[test]
    fn accepts_valid_labels() {
        let labels = parse(&[("team", "a"), ("ci.example/job_id-2", "j1"), ("pr", "")]).unwrap();
        assert_eq!(labels.as_map().len(), 3);
    }

    #[test]
    fn rejects_each_rule() {
        let many: Vec<(String, String)> = (0..=MAX_LABELS)
            .map(|i| (format!("k{i}"), "v".into()))
            .collect();
        assert_eq!(
            SessionLabels::try_from(many.into_iter().collect::<BTreeMap<_, _>>()),
            Err(LabelError::TooMany {
                count: MAX_LABELS + 1
            })
        );
        assert_eq!(parse(&[("", "v")]), Err(LabelError::EmptyKey));
        let long_key = "k".repeat(MAX_LABEL_KEY_BYTES + 1);
        assert!(matches!(
            parse(&[(&long_key, "v")]),
            Err(LabelError::KeyTooLong { .. })
        ));
        for bad in ["Team", "te am", "team=", "tëam"] {
            assert!(
                matches!(parse(&[(bad, "v")]), Err(LabelError::KeyCharset { .. })),
                "{bad:?}"
            );
        }
        let long_value = "v".repeat(MAX_LABEL_VALUE_BYTES + 1);
        assert_eq!(
            parse(&[("team", &long_value)]),
            Err(LabelError::ValueTooLong {
                key: "team".into(),
                len: MAX_LABEL_VALUE_BYTES + 1
            })
        );
        for bad in ["a\0b", "a\nb"] {
            assert!(matches!(
                parse(&[("team", bad)]),
                Err(LabelError::ValueControlChar { .. })
            ));
        }
    }

    #[test]
    fn errors_do_not_echo_a_long_key() {
        let huge = "k".repeat(1 << 20);
        let err = parse(&[(&huge, "v")]).unwrap_err();
        assert_eq!(
            err,
            LabelError::KeyTooLong {
                prefix: "k".repeat(KEY_PREFIX_CHARS),
                len: 1 << 20
            }
        );
        assert!(err.to_string().len() < 128, "{err}");

        // A bad character inside an allowed length: only the prefix returns.
        let bad = format!("{}{}", "K".repeat(MAX_LABEL_KEY_BYTES - 1), "x");
        let err = parse(&[(&bad, "v")]).unwrap_err();
        assert_eq!(
            err,
            LabelError::KeyCharset {
                prefix: "K".repeat(KEY_PREFIX_CHARS)
            }
        );
    }

    #[test]
    fn limits_are_inclusive() {
        let key = "k".repeat(MAX_LABEL_KEY_BYTES);
        let value = "v".repeat(MAX_LABEL_VALUE_BYTES);
        assert!(parse(&[(&key, &value)]).is_ok());
        let max: BTreeMap<String, String> = (0..MAX_LABELS)
            .map(|i| (format!("k{i}"), "v".into()))
            .collect();
        assert!(SessionLabels::try_from(max).is_ok());
    }

    #[test]
    fn selector_matches_subset() {
        let session = parse(&[("team", "a"), ("job", "j1")]).unwrap();
        let session = session.as_map();
        assert!(SessionLabels::default().matches(session));
        assert!(parse(&[("team", "a")]).unwrap().matches(session));
        assert!(parse(&[("team", "a"), ("job", "j1")])
            .unwrap()
            .matches(session));
        assert!(!parse(&[("team", "b")]).unwrap().matches(session));
        assert!(!parse(&[("team", "a"), ("pr", "1")])
            .unwrap()
            .matches(session));
    }
}
