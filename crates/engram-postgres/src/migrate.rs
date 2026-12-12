//! The schema migrator for `deploy/migrations`.

use sqlx::migrate::Migrator;

/// The embedded `deploy/migrations` set, configured as every caller runs it.
///
/// A build accepts applied versions that it does not embed, so an older
/// build boots on a database that a newer build has migrated (rolling
/// deploy, rollback). The migrator still fails when the checksum of an
/// embedded, applied version differs, and it still applies the embedded
/// versions that the database does not have.
pub fn migrator() -> Migrator {
    let mut migrator = sqlx::migrate!("../../deploy/migrations");
    migrator.set_ignore_missing(true);
    migrator
}

#[cfg(test)]
mod tests {
    use super::migrator;

    /// Versions with no migration file, removed or skipped before this test
    /// existed.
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
}
