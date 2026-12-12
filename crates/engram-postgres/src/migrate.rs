//! The schema migrator for `deploy/migrations`.

use std::collections::HashSet;

use engram_core::MetaError;
use sqlx::migrate::{Migrate, MigrateError, Migrator};
use sqlx::PgConnection;

/// The embedded `deploy/migrations` set, configured as every caller runs it.
///
/// A build accepts applied versions that it does not embed, so an older
/// build boots on a database that a newer build has migrated (rolling
/// deploy, rollback). The migrator still fails when the checksum of an
/// embedded, applied version differs, and it still applies the embedded
/// versions that the database does not have. Boot runs it through
/// [`apply_migrations`], which also refuses a build that is not an ancestor of
/// the schema.
pub fn migrator() -> Migrator {
    let mut migrator = sqlx::migrate!("../../deploy/migrations");
    migrator.set_ignore_missing(true);
    migrator
}

/// Apply [`migrator`] to the database on `conn`.
///
/// Applied versions that this build does not embed are logged and left alone.
/// A build whose embedded set is not an
/// ancestor of the schema is refused before it applies anything: that is an
/// unapplied embedded version lower than an applied version this build does
/// not embed. The check and the apply hold the migrator's advisory lock, so
/// no other migrator changes the ledger between them.
pub async fn apply_migrations(conn: &mut PgConnection) -> Result<(), MetaError> {
    let mut migrator = migrator();
    conn.lock().await.map_err(migration_err)?;
    let result = check_then_apply(&mut migrator, conn).await;
    let unlocked = conn.unlock().await.map_err(migration_err);
    result.and(unlocked)
}

async fn check_then_apply(
    migrator: &mut Migrator,
    conn: &mut PgConnection,
) -> Result<(), MetaError> {
    conn.ensure_migrations_table()
        .await
        .map_err(migration_err)?;
    let applied: Vec<i64> = conn
        .list_applied_migrations()
        .await
        .map_err(migration_err)?
        .into_iter()
        .map(|m| m.version)
        .collect();
    let embedded: Vec<i64> = migrator
        .iter()
        .filter(|m| !m.migration_type.is_down_migration())
        .map(|m| m.version)
        .collect();
    check_ancestry(&embedded, &applied)?;
    // `run_direct` is the body of `Migrator::run`; with locking off it uses
    // the lock taken in `apply_migrations` instead of taking its own.
    migrator.set_locking(false);
    migrator.run_direct(conn).await.map_err(migration_err)
}

/// Fails when this build has an unapplied version lower than an applied
/// version it does not embed; logs the applied versions it does not embed.
fn check_ancestry(embedded: &[i64], applied: &[i64]) -> Result<(), MetaError> {
    let embedded_set: HashSet<i64> = embedded.iter().copied().collect();
    let applied_set: HashSet<i64> = applied.iter().copied().collect();
    let unknown: Vec<i64> = applied
        .iter()
        .copied()
        .filter(|v| !embedded_set.contains(v))
        .collect();
    let Some(&newest_unknown) = unknown.iter().max() else {
        return Ok(());
    };
    tracing::warn!(
        versions = ?unknown,
        "the database holds migrations that this build does not embed"
    );
    let behind: Vec<i64> = embedded
        .iter()
        .copied()
        .filter(|v| !applied_set.contains(v) && *v < newest_unknown)
        .collect();
    if behind.is_empty() {
        return Ok(());
    }
    Err(MetaError::Migration(format!(
        "this build is not an ancestor of the schema: the database holds {unknown:?}, which \
         this build does not embed, and this build would apply {behind:?} below them"
    )))
}

fn migration_err(e: MigrateError) -> MetaError {
    MetaError::Migration(e.to_string())
}

#[cfg(test)]
mod tests {
    use super::{check_ancestry, migrator};

    /// Versions with no migration file.
    const RETIRED_VERSIONS: &[i64] = &[16, 26, 27];

    /// The migrator ignores applied versions it does not embed, so it does not
    /// see a migration file that was deleted or renumbered. Either leaves a
    /// gap in the embedded set, which fails here.
    #[test]
    fn embedded_versions_have_no_new_gap() {
        let embedded: Vec<i64> = migrator().iter().map(|m| m.version).collect();
        let newest = *embedded.last().expect("at least one migration");
        let expected: Vec<i64> = (1..=newest)
            .filter(|v| !RETIRED_VERSIONS.contains(v))
            .collect();
        assert_eq!(
            embedded, expected,
            "deploy/migrations must hold every version from 1 to {newest} except \
             {RETIRED_VERSIONS:?}; never delete or renumber an applied migration"
        );
    }

    #[test]
    fn ancestry_accepts_an_older_build_and_refuses_a_diverged_one() {
        // Same schema, a newer build, and a build with its own new version.
        assert!(check_ancestry(&[1, 2, 3], &[1, 2, 3]).is_ok());
        assert!(check_ancestry(&[1, 2], &[1, 2, 3]).is_ok());
        assert!(check_ancestry(&[1, 2, 3, 4], &[1, 2, 3]).is_ok());
        // Unapplied 3 sits below the unknown applied 4.
        assert!(check_ancestry(&[1, 2, 3], &[1, 2, 4]).is_err());
    }
}
