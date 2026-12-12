//! Durable host handoff marker, also sent to the coordinator on registration.

/// A planned exit declaration adopted by the next host-agent process.
/// The coordinator uses it for observability; registration renews the lease.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct HandoffMarker {
    /// Predecessor wall clock at declaration (unix ms). Same-node clock;
    /// adoption latency derived from it is a histogram input, never a
    /// decision.
    pub declared_at_unix_ms: i64,
    /// TTL the predecessor requested for its handoff window.
    pub ttl_secs: u64,
    /// Sandboxes resident at declaration (diagnostics).
    #[serde(default)]
    pub resident_sandboxes: u32,
}

#[cfg(test)]
mod tests {
    use super::HandoffMarker;

    #[test]
    fn wire_and_disk_shape_stays_compatible() {
        let json = r#"{"declared_at_unix_ms":1765432100000,"ttl_secs":600,"resident_sandboxes":4}"#;
        let marker: HandoffMarker = serde_json::from_str(json).unwrap();
        assert_eq!(marker.declared_at_unix_ms, 1_765_432_100_000);
        assert_eq!(marker.ttl_secs, 600);
        assert_eq!(marker.resident_sandboxes, 4);
        assert_eq!(serde_json::to_string(&marker).unwrap(), json);
        let legacy: HandoffMarker =
            serde_json::from_str(r#"{"declared_at_unix_ms":1,"ttl_secs":2,"future_field":true}"#)
                .unwrap();
        assert_eq!(legacy.resident_sandboxes, 0);
    }
}
