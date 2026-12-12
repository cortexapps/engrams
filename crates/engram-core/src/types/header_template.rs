//! The inject header template: how a host-side credential becomes the value of
//! the header the egress proxy adds. Every reader renders through [`render`],
//! so the proxy, its response redaction, and the coordinator's connection test
//! cannot disagree about a form.
//!
//! Placeholders:
//! - `{}`: the secret, unchanged (`"Bearer {}"`, `"{}"`).
//! - `{basic:USER}`: the HTTP Basic credential `base64("USER:secret")`
//!   (RFC 7617), so `"Basic {basic:x-access-token}"` renders git's form of a
//!   GitHub App installation token from the raw token.
//!
//! Any other text is literal.

const BASIC_OPEN: &str = "{basic:";

/// The template that renders `secret` as the Basic credential of `user`.
pub fn basic_template(user: &str) -> String {
    format!("Basic {BASIC_OPEN}{user}}}")
}

/// Render `template` around `secret`.
pub fn render(template: &str, secret: &str) -> String {
    let mut out = String::with_capacity(template.len() + secret.len() * 2);
    let mut rest = template;
    while let Some(start) = rest.find('{') {
        out.push_str(&rest[..start]);
        let tail = &rest[start..];
        if let Some(after) = tail.strip_prefix("{}") {
            out.push_str(secret);
            rest = after;
        } else if let Some((user, after)) = basic_placeholder(tail) {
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

/// Every form of `secret` that a header rendered from `template` carries: the
/// secret itself and each encoded form. Response redaction removes all of
/// them, because an upstream can reflect any of them.
pub fn secret_forms(template: &str, secret: &str) -> Vec<String> {
    if secret.is_empty() {
        return Vec::new();
    }
    let mut forms = vec![secret.to_string()];
    let mut rest = template;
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
    /// `base64("x-access-token:ghs_example")`.
    const BASIC: &str = "eC1hY2Nlc3MtdG9rZW46Z2hzX2V4YW1wbGU=";

    #[test]
    fn renders_the_raw_placeholder() {
        assert_eq!(render("Bearer {}", TOKEN), "Bearer ghs_example");
        assert_eq!(render("{}", TOKEN), TOKEN);
        assert_eq!(render("", TOKEN), "");
    }

    #[test]
    fn renders_the_basic_placeholder() {
        assert_eq!(
            basic_template("x-access-token"),
            "Basic {basic:x-access-token}"
        );
        assert_eq!(
            render(&basic_template("x-access-token"), TOKEN),
            format!("Basic {BASIC}")
        );
    }

    #[test]
    fn leaves_other_braces_literal() {
        assert_eq!(render("{basic:}", TOKEN), "{basic:}");
        assert_eq!(render("{basic:a:b}", TOKEN), "{basic:a:b}");
        assert_eq!(render("{basic:open", TOKEN), "{basic:open");
        assert_eq!(render("{x} {}", TOKEN), "{x} ghs_example");
    }

    #[test]
    fn a_secret_is_not_read_as_a_template() {
        assert_eq!(render("{}", "{basic:u}"), "{basic:u}");
    }

    #[test]
    fn secret_forms_cover_every_rendered_form() {
        assert_eq!(secret_forms("Bearer {}", TOKEN), vec![TOKEN.to_string()]);
        let forms = secret_forms(&basic_template("x-access-token"), TOKEN);
        assert_eq!(forms.len(), 2);
        assert!(forms.contains(&TOKEN.to_string()));
        assert!(forms.contains(&BASIC.to_string()));
        assert!(secret_forms("{}", "").is_empty());
    }
}
