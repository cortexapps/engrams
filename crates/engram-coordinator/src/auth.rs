//! Shared bearer parsing and token comparison.

/// Compare equal-length secrets without a data-dependent early return.
pub(crate) fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Require the exact scheme and a non-empty token without whitespace.
pub(crate) fn extract_bearer_token(header: &str) -> Option<&str> {
    let token = header.strip_prefix("Bearer ")?;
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
        assert!(!constant_time_eq(b"secret", b"secret-longer"));
    }

    #[test]
    fn bearer_parsing_is_exact() {
        assert_eq!(
            extract_bearer_token("Bearer tok+/=_-.123"),
            Some("tok+/=_-.123")
        );
        for header in [
            "",
            "Basic token",
            "bearer token",
            "Bearer",
            "Bearer ",
            "Bearer  token",
            "Bearer token ",
            "Bearer to ken",
            "Bearer token\t",
            "Bearer token\n",
            " Bearer token",
        ] {
            assert_eq!(extract_bearer_token(header), None, "{header:?}");
        }
    }
}
