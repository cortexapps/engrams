//! Reusable operator publication fixture. It uses the real store transitions.
use engram_core::{
    traits::MetadataStore,
    types::{managed_create::digest, managed_operator::*},
};
pub fn candidate() -> OperatorCandidate {
    let d = digest(b"configured operator fixture");
    OperatorCandidate { version:1,zones:[("zone-a".into(),OperatorZone {
        revision:"1".into(),worker_digest:d.clone(),authorities:vec!["tools.example".into()],aliases:Vec::new(),
        configuration:serde_json::json!({"id":"zone-a","revision":"1","mode":"public","authorities":["tools.example"],"aliases":[],"cidrs":[],"denyCidrs":[]}),
    })].into(),deployment_identity:d.clone(),network_identity:d.clone(),trust_identity:d.clone(),ca_content_digests:[("fixture-root".into(),d)].into() }
}
pub async fn publish_empty(meta: &dyn MetadataStore) {
    if meta
        .read_operator_publication()
        .await
        .unwrap()
        .published
        .is_some()
    {
        return;
    }
    let staged = meta
        .stage_operator_publication(None, candidate())
        .await
        .unwrap();
    meta.publish_operator_generation(&staged.pending.unwrap())
        .await
        .unwrap();
}

/// The reservation is held until the managed boot driver supplies its authority.
pub fn managed_creation_ws(
    id: engram_core::SessionId,
) -> engram_core::traits::SessionCreateWriteSet {
    use engram_core::types::{managed_create::*, mcp_policy::*, runtime_spec::RuntimeSpec};
    let policy = McpPolicyCreation {
        actor_id: "owner-a".into(),
        input_id: format!("create:{id}"),
        parent_session_id: None,
        eligibility: WriteEligibility::ReadOnly,
    };
    let bytes = br#" [ {"name":"native","description":"all fields","inputSchema":{},"execution":"sync","nativeBindings":{"codex":"native"},"extra":true} ] "#.to_vec();
    engram_core::traits::SessionCreateWriteSet {
        labels: Default::default(),
        sealed_credential_values: None,
        managed_boot_selection: None,
        managed_initial_prompt: None,
        managed_creation: Some(ManagedCreation {
            identity: ManagedCreateIdentity {
                session_id: id,
                task_id: "task-a".into(),
                policy: policy.clone(),
                input_digest: digest(b"exact original create input"),
            },
            native: FrozenNativeManifest {
                version: 1,
                digest: digest(&bytes),
                bytes,
            },
        }),
        mcp_policy: Some(policy),
        session_id: id,
        spec: engram_core::SessionSpec {
            image: "test.invalid/managed:latest".into(),
            mode: engram_core::session::SessionMode::Agent,
        },
        mem_budget_mib: 512,
        cpu_budget_vcpus: 1,
        sealed_secrets: None,
        capabilities: Vec::new(),
        integration_policy_json: None,
        runtime_spec: RuntimeSpec::new(Vec::new(), Some("claude".into()), None, Vec::new()),
        oauth_binding: None,
    }
}
