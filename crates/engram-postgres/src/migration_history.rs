//! Upstream and MCP both assigned versions 129 and 130. Preserve the recorded
//! versions and checksums in either history. Fresh databases use the file names.

use sqlx::migrate::{Migrate, MigrateError, Migrator};
use sqlx::PgPool;

pub(super) async fn run(pool: &PgPool) -> Result<(), MigrateError> {
    // The SQLx lock covers history selection and application. A detached
    // connection releases the session lock even if the task is cancelled.
    let mut conn = pool.acquire().await?.detach();
    conn.lock().await?;
    conn.ensure_migrations_table().await?;
    let mut migrations = sqlx::migrate!("../../deploy/migrations");
    let applied = conn.list_applied_migrations().await?;
    if let Some(first) = applied.iter().find(|m| m.version == 129) {
        if migrations
            .iter()
            .any(|m| m.version == 140 && m.checksum == first.checksum)
        {
            use_mcp_versions(&mut migrations);
        }
    }
    migrations.set_locking(false);
    migrations.run_direct(&mut conn).await?;
    conn.unlock().await
}

// Only the original MCP secret reservation checksum selects this layout.
// SQLx verifies all other records, including the OAuth migration at 130.
fn use_mcp_versions(migrations: &mut Migrator) {
    let entries = migrations.migrations.to_mut();
    for entry in entries.iter_mut() {
        entry.version = match entry.version {
            129 => 140,
            130 => 141,
            140 => 129,
            141 => 130,
            version => version,
        };
    }
    entries.sort_by_key(|m| m.version);
}
