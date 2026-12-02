//! Credential + host resolution (the `gh` model).
//!
//! Precedence for the API key:
//!   1. `ENGRAMS_API_KEY` (CI, scripts) — never persisted.
//!   2. The stored entry for the active host in
//!      `$XDG_CONFIG_HOME|~/.config/engrams/hosts.json` (0600; written by
//!      `engrams auth login`).
//!   3. None → commands that need auth fail with a pointer to `auth login`.
//!
//! The active host URL: `--url` > `ENGRAMS_URL` > [`DEFAULT_HOST`].
//! `hosts.json` is keyed by normalized host URL so one machine can hold
//! credentials for prod and a local dev stack side by side.

use std::collections::BTreeMap;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};

pub const DEFAULT_HOST: &str = "https://engrams.cortex.io";

/// The one OAuth client_id the orchestrator's device flow accepts. Must stay
/// in lockstep with `DEVICE_CLIENT_ID` in `orchestrator/src/auth/better-auth.ts`.
pub const DEVICE_CLIENT_ID: &str = "engrams-cli";

/// One stored login. Serialized with the camelCase keys the Bun CLI wrote,
/// so an existing `hosts.json` reads unchanged.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostCredential {
    /// The `engk_…` plaintext (only its hash exists server-side).
    pub api_key: String,
    /// The apikey row id — `RevokeCliKey`'s handle at logout.
    pub key_id: String,
    /// Owner email at login time (display only; the server re-resolves).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user: Option<String>,
}

type HostsFile = BTreeMap<String, HostCredential>;

pub fn hosts_path() -> PathBuf {
    let base = std::env::var_os("XDG_CONFIG_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home_dir().join(".config"));
    base.join("engrams").join("hosts.json")
}

fn home_dir() -> PathBuf {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

/// Strip trailing slashes so flag/env/stored spellings key identically.
pub fn normalize_host(url: &str) -> String {
    url.trim_end_matches('/').to_string()
}

/// `--url` > `ENGRAMS_URL` > the default, normalized. Empty strings count as
/// unset, as they do for the Bun CLI's `||` chain.
pub fn resolve_host(flag_url: Option<&str>) -> String {
    let from_flag = flag_url.filter(|s| !s.is_empty()).map(str::to_string);
    let from_env = std::env::var("ENGRAMS_URL").ok().filter(|s| !s.is_empty());
    normalize_host(
        &from_flag
            .or(from_env)
            .unwrap_or_else(|| DEFAULT_HOST.to_string()),
    )
}

fn read_hosts(path: &Path) -> io::Result<HostsFile> {
    let body = match std::fs::read(path) {
        Ok(body) => body,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(HostsFile::default()),
        Err(e) => {
            return Err(io::Error::new(
                e.kind(),
                format!("cannot read credentials from {}: {e}", path.display()),
            ));
        }
    };
    serde_json::from_slice(&body).map_err(|e| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            format!("invalid credentials JSON in {}: {e}", path.display()),
        )
    })
}

fn write_hosts(path: &Path, hosts: &HostsFile) -> io::Result<()> {
    let dir = path.parent().ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "credentials path has no parent",
        )
    })?;
    create_private_dir(dir)?;
    let mut body = serde_json::to_vec_pretty(hosts)?;
    body.push(b'\n');
    static NEXT_TEMP: AtomicU64 = AtomicU64::new(0);
    let (temp_path, file) = loop {
        let id = NEXT_TEMP.fetch_add(1, Ordering::Relaxed);
        let temp_path = dir.join(format!(".hosts.{}.{id}.tmp", std::process::id()));
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        match options.open(&temp_path) {
            Ok(file) => break (temp_path, file),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        }
    };
    // The file closes before the rename: Windows cannot rename an open file.
    if let Err(e) = write_synced(file, &body).and_then(|()| std::fs::rename(&temp_path, path)) {
        // The write or rename error is the one to report.
        let _ = std::fs::remove_file(&temp_path);
        return Err(e);
    }
    sync_dir(dir)
}

fn write_synced(mut file: std::fs::File, body: &[u8]) -> io::Result<()> {
    file.write_all(body)?;
    file.sync_all()
}

/// Makes a rename in `dir` durable.
#[cfg(unix)]
fn sync_dir(dir: &Path) -> io::Result<()> {
    std::fs::File::open(dir)?.sync_all()
}

#[cfg(not(unix))]
fn sync_dir(_dir: &Path) -> io::Result<()> {
    Ok(())
}

pub fn stored_credential(host: &str) -> io::Result<Option<HostCredential>> {
    Ok(read_hosts(&hosts_path())?.remove(&normalize_host(host)))
}

pub fn store_credential(host: &str, cred: HostCredential) -> io::Result<()> {
    let path = hosts_path();
    let mut hosts = read_hosts(&path)?;
    hosts.insert(normalize_host(host), cred);
    write_hosts(&path, &hosts)
}

fn create_private_dir(dir: &Path) -> io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

/// Forget the stored login for `host`. A missing entry is not an error.
pub fn delete_credential(host: &str) -> io::Result<()> {
    let path = hosts_path();
    let mut hosts = read_hosts(&path)?;
    if hosts.remove(&normalize_host(host)).is_none() {
        return Ok(());
    }
    write_hosts(&path, &hosts)
}

/// The key for a request against `host`, or `None` when logged out.
pub fn resolve_api_key(host: &str) -> io::Result<Option<String>> {
    if let Some(key) = std::env::var("ENGRAMS_API_KEY")
        .ok()
        .filter(|s| !s.is_empty())
    {
        return Ok(Some(key));
    }
    Ok(stored_credential(host)?.map(|c| c.api_key))
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TestDir(PathBuf);

    impl TestDir {
        fn new() -> Self {
            static NEXT_DIR: AtomicU64 = AtomicU64::new(0);
            loop {
                let id = NEXT_DIR.fetch_add(1, Ordering::Relaxed);
                let path = std::env::temp_dir()
                    .join(format!("engram-config-test-{}-{id}", std::process::id()));
                match std::fs::create_dir(&path) {
                    Ok(()) => return Self(path),
                    Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
                    Err(e) => panic!("cannot create test directory: {e}"),
                }
            }
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn credential() -> HostCredential {
        HostCredential {
            api_key: "engk_test".into(),
            key_id: "key-1".into(),
            user: None,
        }
    }

    #[test]
    fn missing_hosts_is_empty_but_read_errors_are_reported() {
        let dir = TestDir::new();
        let path = dir.0.join("hosts.json");
        assert!(read_hosts(&path).unwrap().is_empty());
        std::fs::create_dir(&path).unwrap();
        let error = read_hosts(&path).unwrap_err();
        assert!(error.to_string().contains("cannot read credentials"));
        assert!(error.to_string().contains(&path.display().to_string()));
    }

    #[test]
    fn corrupt_hosts_are_not_overwritten() {
        // The child has its own environment, so parallel tests cannot change its path.
        const CHILD: &str = "ENGRAM_CONFIG_TEST_CHILD";
        if std::env::var_os(CHILD).is_none() {
            let dir = TestDir::new();
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "config::tests::corrupt_hosts_are_not_overwritten",
                ])
                .env(CHILD, "1")
                .env("XDG_CONFIG_HOME", &dir.0)
                .env_remove("ENGRAMS_API_KEY")
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stdout)
            );
            return;
        }
        let host = "https://test.example";
        store_credential(host, credential()).unwrap();
        assert_eq!(stored_credential(host).unwrap(), Some(credential()));
        let path = hosts_path();
        for body in [
            "",
            "{broken",
            r#"{"https://test.example":{"apiKey":"engk_test"}}"#,
        ] {
            std::fs::write(&path, body).unwrap();
            let error = read_hosts(&path).unwrap_err();
            assert_eq!(error.kind(), io::ErrorKind::InvalidData);
            assert!(error.to_string().contains("invalid credentials JSON"));
            assert!(error.to_string().contains(&path.display().to_string()));
            assert!(stored_credential(host).is_err());
            assert!(resolve_api_key(host).is_err());
            assert!(store_credential(host, credential()).is_err());
            assert!(delete_credential(host).is_err());
            assert_eq!(std::fs::read_to_string(&path).unwrap(), body);
        }
    }

    #[test]
    fn failed_rename_removes_temporary_file() {
        let dir = TestDir::new();
        let path = dir.0.join("hosts.json");
        std::fs::create_dir(&path).unwrap();
        std::fs::write(path.join("keep"), b"unchanged").unwrap();
        assert!(write_hosts(&path, &HostsFile::new()).is_err());
        assert_eq!(std::fs::read(path.join("keep")).unwrap(), b"unchanged");
        assert_eq!(std::fs::read_dir(&dir.0).unwrap().count(), 1);
    }

    #[test]
    fn private_dir_rejects_existing_file() {
        let dir = TestDir::new();
        let path = dir.0.join("engrams");
        std::fs::write(&path, b"unchanged").unwrap();
        assert!(create_private_dir(&path).is_err());
        assert_eq!(std::fs::read(path).unwrap(), b"unchanged");
    }

    #[cfg(unix)]
    #[test]
    fn writes_replace_the_file_with_private_permissions() {
        use std::io::Read;
        use std::os::unix::fs::{MetadataExt, PermissionsExt};

        let dir = TestDir::new();
        let path = dir.0.join("engrams/hosts.json");
        let hosts = HostsFile::from([("https://test.example".into(), credential())]);
        write_hosts(&path, &hosts).unwrap();
        assert_eq!(std::fs::metadata(&path).unwrap().mode() & 0o777, 0o600);
        assert_eq!(read_hosts(&path).unwrap(), hosts);
        let mut old_file = std::fs::File::open(&path).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        write_hosts(&path, &HostsFile::new()).unwrap();
        assert!(read_hosts(&path).unwrap().is_empty());
        assert_eq!(std::fs::metadata(&path).unwrap().mode() & 0o777, 0o600);
        assert_ne!(
            old_file.metadata().unwrap().ino(),
            std::fs::metadata(&path).unwrap().ino()
        );
        let mut old_body = Vec::new();
        old_file.read_to_end(&mut old_body).unwrap();
        assert_eq!(
            serde_json::from_slice::<HostsFile>(&old_body).unwrap(),
            hosts
        );
        assert_eq!(
            std::fs::read_dir(path.parent().unwrap()).unwrap().count(),
            1
        );
    }

    #[cfg(unix)]
    #[test]
    fn private_dir_tightens_existing_permissions() {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};

        let dir = TestDir::new();
        let path = dir.0.join("engrams");
        create_private_dir(&path).unwrap();
        assert_eq!(std::fs::metadata(&path).unwrap().mode() & 0o777, 0o700);
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        write_hosts(&path.join("hosts.json"), &HostsFile::new()).unwrap();
        assert_eq!(std::fs::metadata(&path).unwrap().mode() & 0o777, 0o700);
    }

    #[test]
    fn normalize_strips_trailing_slashes() {
        assert_eq!(normalize_host("https://x.example/"), "https://x.example");
        assert_eq!(normalize_host("https://x.example//"), "https://x.example");
        assert_eq!(normalize_host("http://flag.example"), "http://flag.example");
    }

    #[test]
    fn credential_json_uses_the_bun_cli_keys() {
        let c = HostCredential {
            api_key: "engk_k".into(),
            key_id: "id-1".into(),
            user: None,
        };
        assert_eq!(
            serde_json::to_string(&c).unwrap(),
            r#"{"apiKey":"engk_k","keyId":"id-1"}"#
        );
        let back: HostCredential =
            serde_json::from_str(r#"{"apiKey":"a","keyId":"b","user":"u@x"}"#).unwrap();
        assert_eq!(back.user.as_deref(), Some("u@x"));
    }
}
