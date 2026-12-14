//! Preserve the versions and checksums in each supported SQLx history.
//! Only the in-memory assignment of files to versions changes.

use sqlx::migrate::{AppliedMigration, Migrate, MigrateError, Migrator};
use sqlx::PgPool;

pub(super) async fn run(pool: &PgPool) -> Result<(), MigrateError> {
    // The SQLx lock covers history selection and application. A detached
    // connection releases the session lock even if the task is cancelled.
    let mut conn = pool.acquire().await?.detach();
    conn.lock().await?;
    conn.ensure_migrations_table().await?;
    let mut migrations = Migrator {
        migrations: crate::MIGRATOR.migrations.clone(),
        locking: false,
        ..crate::MIGRATOR
    };
    let applied = conn.list_applied_migrations().await?;
    select_history(&mut migrations, &applied);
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
    let mcp_credentials = installed_as(129, 142);
    let mcp_policy = installed_as(131, 144);
    let managed_creation = installed_as(132, 134);
    if !mcp_credentials && !mcp_policy && !managed_creation {
        return;
    }
    let entries = migrations.migrations.to_mut();
    for entry in entries.iter_mut() {
        let version = match entry.version {
            129 if mcp_credentials => 142,
            130 if mcp_credentials => 143,
            142 if mcp_credentials => 129,
            143 if mcp_credentials => 130,
            131 if mcp_policy => 144,
            144 if mcp_policy => 131,
            version => version,
        };
        // Only a fork that already used 132 for managed creation needs
        // the lifetime migrations at the end of its 132–142 block.
        entry.version = match version {
            132..=133 if managed_creation => version + 11,
            134..=144 if managed_creation => version - 2,
            _ => version,
        };
    }
    entries.sort_by_key(|m| m.version);
}
