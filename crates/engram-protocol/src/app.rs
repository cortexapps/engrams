//! gRPC bindings generated from `proto/engram/app/v1/*.proto`
//! (ADR 0051 control plane): session, fleet, image.
//!
//! `task.proto` is deliberately excluded from codegen — tasks are
//! orchestrator-native (ADR 0051 §3) and the coordinator must not
//! accrete task concepts. No `TaskService` types exist here.
//!
//! Everything inside the included file is `pub`. Re-exported under the
//! `app` module so downstream consumers say
//! `engram_protocol::app::SessionServiceServer` / `FleetServiceClient`
//! / `CreateSessionRequest` / etc.
//!
//! Codegen is driven by `build.rs` via `tonic-build`. The output path
//! `$OUT_DIR/engram.app.v1.rs` is derived from the protos' package
//! declaration `engram.app.v1` — keep them in sync.

#![allow(clippy::derive_partial_eq_without_eq)]
#![allow(clippy::large_enum_variant)]
tonic::include_proto!("engram.app.v1");

/// Serialized `FileDescriptorSet` for the app protos, emitted by
/// `build.rs` (`file_descriptor_set_path`). Fed to
/// `tonic_reflection::server::Builder::register_encoded_file_descriptor_set`
/// so the coordinator's network-private app-gRPC server answers gRPC
/// reflection (grpcurl `list` / `describe`, proto-less calls). Schema
/// only — exposes no data.
pub const FILE_DESCRIPTOR_SET: &[u8] =
    include_bytes!(concat!(env!("OUT_DIR"), "/engram_app_descriptor.bin"));

/// Redacts `header_value`, so a logged request never shows the credential.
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

#[cfg(test)]
mod tests {
    use super::{
        CreateSessionRequest, HeaderCredential, PauseSessionRequest, PauseSessionResponse,
        ResumeSessionRequest, ResumeSessionResponse, SessionEgress,
    };
    use proptest::prelude::*;
    use prost::Message;

    proptest! {
        #[test]
        fn pause_resume_decode_never_panics(bytes in proptest::collection::vec(any::<u8>(), 0..4096)) {
            let _ = PauseSessionRequest::decode(bytes.as_slice());
            let _ = PauseSessionResponse::decode(bytes.as_slice());
            let _ = ResumeSessionRequest::decode(bytes.as_slice());
            let _ = ResumeSessionResponse::decode(bytes.as_slice());
        }

        #[test]
        fn create_session_decode_never_panics(bytes in proptest::collection::vec(any::<u8>(), 0..4096)) {
            let _ = CreateSessionRequest::decode(bytes.as_slice());
            let _ = SessionEgress::decode(bytes.as_slice());
        }
    }

    #[test]
    fn header_credential_debug_redacts_the_value() {
        let request = CreateSessionRequest {
            egress: Some(SessionEgress {
                allow_hosts: vec!["git.example.test".into()],
                credentials: vec![HeaderCredential {
                    hosts: vec!["git.example.test".into()],
                    header_name: "Authorization".into(),
                    header_value: "Bearer t1".into(),
                    expires_at: None,
                }],
            }),
            ..Default::default()
        };
        let shown = format!("{request:?}");
        assert!(!shown.contains("Bearer t1"), "{shown}");
        assert!(shown.contains("<redacted>"), "{shown}");
        assert!(shown.contains("Authorization"), "{shown}");
    }
}
