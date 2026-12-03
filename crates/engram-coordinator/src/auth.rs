//! Shared bearer parsing and token comparison.

/// Compare secrets in time that depends only on their lengths.
pub(crate) fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let diff = a
        .iter()
        .zip(b)
        .fold(0u8, |acc, (x, y)| std::hint::black_box(acc | (x ^ y)));
    diff == 0
}

/// Parse `Bearer <token>` (RFC 6750 section 2.1). The scheme is
/// case-insensitive (RFC 9110 section 11.1); the token is not empty and has
/// no whitespace.
pub(crate) fn extract_bearer_token(header: &str) -> Option<&str> {
    let (scheme, rest) = header.split_once(' ')?;
    if !scheme.eq_ignore_ascii_case("Bearer") {
        return None;
    }
    let token = rest.trim_start_matches(' ');
    (!token.is_empty() && !token.chars().any(char::is_whitespace)).then_some(token)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn comparison_checks_lengths_and_contents() {
        assert!(constant_time_eq(b"secret", b"secret"));
        assert!(constant_time_eq(b"", b""));
        assert!(!constant_time_eq(b"secret", b"secres"));
        assert!(!constant_time_eq(b"secret", b"Secret"));
        assert!(!constant_time_eq(b"secret", b"secret-longer"));
    }

    #[test]
    fn bearer_scheme_is_case_insensitive_and_token_is_exact() {
        for (header, token) in [
            ("Bearer tok+/=_-.~123", "tok+/=_-.~123"),
            ("bearer Tok", "Tok"),
            ("BEARER Tok", "Tok"),
            ("Bearer  Tok", "Tok"),
        ] {
            assert_eq!(extract_bearer_token(header), Some(token), "{header:?}");
        }
        for header in [
            "",
            "Basic token",
            "Bearertoken",
            "Bearer",
            "Bearer ",
            "Bearer token ",
            "Bearer to ken",
            "Bearer\ttoken",
            "Bearer token\t",
            "Bearer token\n",
            " Bearer token",
        ] {
            assert_eq!(extract_bearer_token(header), None, "{header:?}");
        }
    }
}
