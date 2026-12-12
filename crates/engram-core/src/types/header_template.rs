//! The inject header template: how a host-side credential becomes the value of
//! the header the egress proxy adds. The egress proxy (the header and its
//! response redaction) and the coordinator's integration ops render through
//! [`render`]; the orchestrator's `renderInjectHeaders` substitutes `{}` only.
//!
//! Placeholders:
//! - `{}`: the secret, unchanged (`"Bearer {}"`, `"{}"`).
//! - `{basic:USER}`, only for the git purpose: the HTTP Basic credential
//!   `base64("USER:secret")` (RFC 7617), so `"Basic {basic:x-access-token}"`
//!   renders git's form of a GitHub token from the raw token. Only the
//!   coordinator's git host entry has the git purpose, so a connector's own
//!   template never gets this form.
//!
//! Any other text is literal.

use crate::types::integration::CredentialPurpose;

const BASIC_OPEN: &str = "{basic:";

/// The template that renders `secret` as the Basic credential of `user`.
pub fn basic_template(user: &str) -> String {
    format!("Basic {BASIC_OPEN}{user}}}")
}

/// Render `template` around `secret` for `purpose`.
pub fn render(template: &str, secret: &str, purpose: &CredentialPurpose) -> String {
    let basic = *purpose == CredentialPurpose::git();
    let mut out = String::with_capacity(template.len() + secret.len() * 2);
    let mut rest = template;
    while let Some(start) = rest.find('{') {
        out.push_str(&rest[..start]);
        let tail = &rest[start..];
        if let Some(after) = tail.strip_prefix("{}") {
            out.push_str(secret);
            rest = after;
        } else if let Some((user, after)) = basic.then(|| basic_placeholder(tail)).flatten() {
            out.push_str(&basic_credential(user, secret));
            rest = after;
        } else {
            out.push('{');
            rest = &tail[1..];
        }
    }
    out.push_str(rest);
    out
}

/// Every form of `secret` that a header rendered from `template` for
/// `purpose` carries: the secret itself and each encoded form. Response
/// redaction removes all of them, because an upstream can reflect any of them.
pub fn secret_forms(template: &str, secret: &str, purpose: &CredentialPurpose) -> Vec<String> {
    if secret.is_empty() {
        return Vec::new();
    }
    let mut forms = vec![secret.to_string()];
    let mut rest = if *purpose == CredentialPurpose::git() {
        template
    } else {
        ""
    };
    while let Some(start) = rest.find(BASIC_OPEN) {
        match basic_placeholder(&rest[start..]) {
            Some((user, after)) => {
                forms.push(basic_credential(user, secret));
                rest = after;
            }
            None => rest = &rest[start + BASIC_OPEN.len()..],
        }
    }
    forms.sort_unstable();
    forms.dedup();
    forms
}

/// `{basic:USER}` at the start of `text`: the user and the text after it. The
/// user is not empty and holds no `:` (RFC 7617) and no brace.
fn basic_placeholder(text: &str) -> Option<(&str, &str)> {
    let body = text.strip_prefix(BASIC_OPEN)?;
    let end = body.find('}')?;
    let user = &body[..end];
    (!user.is_empty() && !user.contains([':', '{'])).then(|| (user, &body[end + 1..]))
}

fn basic_credential(user: &str, secret: &str) -> String {
    crate::traits::integration::base64_std(format!("{user}:{secret}").as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    const TOKEN: &str = "ghs_example";

    fn api() -> CredentialPurpose {
        CredentialPurpose::api()
    }
    fn git() -> CredentialPurpose {
        CredentialPurpose::git()
    }
    /// `base64("x-access-token:ghs_example")`.
    const BASIC: &str = "eC1hY2Nlc3MtdG9rZW46Z2hzX2V4YW1wbGU=";

    #[test]
    fn renders_the_raw_placeholder() {
        for purpose in [api(), git()] {
            assert_eq!(render("Bearer {}", TOKEN, &purpose), "Bearer ghs_example");
            assert_eq!(render("{}", TOKEN, &purpose), TOKEN);
            assert_eq!(render("", TOKEN, &purpose), "");
        }
    }

    #[test]
    fn renders_the_basic_placeholder() {
        assert_eq!(
            basic_template("x-access-token"),
            "Basic {basic:x-access-token}"
        );
        assert_eq!(
            render(&basic_template("x-access-token"), TOKEN, &git()),
            format!("Basic {BASIC}")
        );
    }

    /// A connector's own template (the API purpose) keeps `{basic:...}` as
    /// literal text.
    #[test]
    fn only_the_git_purpose_renders_the_basic_placeholder() {
        let template = basic_template("x-access-token");
        assert_eq!(render(&template, TOKEN, &api()), template);
        assert_eq!(
            secret_forms(&template, TOKEN, &api()),
            vec![TOKEN.to_string()]
        );
    }

    #[test]
    fn leaves_other_braces_literal() {
        assert_eq!(render("{basic:}", TOKEN, &git()), "{basic:}");
        assert_eq!(render("{basic:a:b}", TOKEN, &git()), "{basic:a:b}");
        assert_eq!(render("{basic:open", TOKEN, &git()), "{basic:open");
        assert_eq!(render("{x} {}", TOKEN, &git()), "{x} ghs_example");
    }

    #[test]
    fn a_secret_is_not_read_as_a_template() {
        assert_eq!(render("{}", "{basic:u}", &git()), "{basic:u}");
    }

    #[test]
    fn secret_forms_cover_every_rendered_form() {
        assert_eq!(
            secret_forms("Bearer {}", TOKEN, &git()),
            vec![TOKEN.to_string()]
        );
        let forms = secret_forms(&basic_template("x-access-token"), TOKEN, &git());
        assert_eq!(forms.len(), 2);
        assert!(forms.contains(&TOKEN.to_string()));
        assert!(forms.contains(&BASIC.to_string()));
        assert!(secret_forms("{}", "", &git()).is_empty());
    }
}
