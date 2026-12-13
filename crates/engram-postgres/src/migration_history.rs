//! Upstream and MCP both assigned versions 129–131. Select the matching
//! SQLx order without rewriting any applied version or checksum.

use sqlx::migrate::{AppliedMigration, Migrate, MigrateError, Migrator};
use sqlx::PgPool;

pub(super) async fn run(pool: &PgPool) -> Result<(), MigrateError> {
    // The SQLx lock covers history selection and application. A detached
    // connection releases the session lock even if the task is cancelled.
    let mut conn = pool.acquire().await?.detach();
    conn.lock().await?;
    conn.ensure_migrations_table().await?;
    let mut migrations = sqlx::migrate!("../../deploy/migrations");
    let applied = conn.list_applied_migrations().await?;
    select_history(&mut migrations, &applied);
    migrations.set_locking(false);
    migrations.run_direct(&mut conn).await?;
    conn.unlock().await
}

fn select_history(migrations: &mut Migrator, applied: &[AppliedMigration]) {
    let installed_as = |version, file_version| {
        applied.iter().any(|row| {
            row.version == version
                && migrations
                    .iter()
                    .any(|m| m.version == file_version && m.checksum == row.checksum)
        })
    };
    // The original reservation at 129 also selects OAuth at 130. Either
    // numbering can have the MCP write policy at 131. SQLx verifies each row.
    let mcp_credentials = installed_as(129, 140);
    let mcp_policy = installed_as(131, 142);
    if !mcp_credentials && !mcp_policy {
        return;
    }
    let entries = migrations.migrations.to_mut();
    for entry in entries.iter_mut() {
        entry.version = match entry.version {
            129 if mcp_credentials => 140,
            130 if mcp_credentials => 141,
            140 if mcp_credentials => 129,
            141 if mcp_credentials => 130,
            131 if mcp_policy => 142,
            142 if mcp_policy => 131,
            version => version,
        };
    }
    entries.sort_by_key(|m| m.version);
}
