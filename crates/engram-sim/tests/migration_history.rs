//! Exercise the supported SQLx histories in private schemas on a testkit clone.
use engram_postgres::{PostgresStore, MIGRATOR};
use sqlx::migrate::{Migrate, MigrateError};

#[tokio::test]
#[ignore = "requires ENGRAM_TEST_DATABASE_URL"]
async fn upgrades_preserve_applied_versions_and_checksums() {
    let Some(db) = engram_testkit::pg::fresh_db().await else {
        return;
    };
    let migrations = &MIGRATOR;
    let file = |version| migrations.iter().find(|m| m.version == version).unwrap();
    // Each array names the file expected at every installed version from
    // 129 through 144. The prefix is the durable history before startup.
    let upstream = [
        129, 130, 131, 132, 133, 134, 135, 136, 137, 138, 139, 140, 141, 142, 143, 144,
    ];
    let original = [
        142, 143, 144, 134, 135, 136, 137, 138, 139, 140, 141, 129, 130, 131, 132, 133,
    ];
    let partial = [
        142, 143, 131, 132, 133, 134, 135, 136, 137, 138, 139, 140, 141, 129, 130, 144,
    ];
    let partial_policy = [
        142, 143, 144, 132, 133, 134, 135, 136, 137, 138, 139, 140, 141, 129, 130, 131,
    ];
    let partial_upgraded = [
        142, 143, 131, 134, 135, 136, 137, 138, 139, 140, 141, 129, 130, 144, 132, 133,
    ];
    let first_sync_policy = [
        129, 130, 144, 132, 133, 134, 135, 136, 137, 138, 139, 140, 141, 142, 143, 131,
    ];
    let first_sync = [
        129, 130, 144, 134, 135, 136, 137, 138, 139, 140, 141, 142, 143, 131, 132, 133,
    ];
    let previous = [
        129, 130, 131, 134, 135, 136, 137, 138, 139, 140, 141, 142, 143, 144, 132, 133,
    ];
    for (schema, through, expected) in [
        ("fresh", 128_usize, upstream),
        ("upstream_partial", 130, upstream),
        ("upstream_before_lifetime", 131, upstream),
        ("upstream_lifetime_only", 132, upstream),
        ("upstream", 133, upstream),
        ("partial", 129, partial),
        ("partial_policy", 131, partial_policy),
        ("partial_upgraded", 142, partial_upgraded),
        ("mcp", 139, original),
        ("mcp_upgraded", 141, original),
        ("first_sync_policy", 131, first_sync_policy),
        ("first_sync", 141, first_sync),
        ("managed_creation_only", 132, previous),
        ("managed_boot_only", 133, previous),
        ("previous", 142, previous),
        ("fork_lifetime_only", 143, previous),
    ] {
        let suffix = &expected[..through - 128];
        sqlx::query(&format!("CREATE SCHEMA {schema}"))
            .execute(db.store.pool())
            .await
            .unwrap();
        let separator = if db.url.contains('?') { '&' } else { '?' };
        let url = format!("{}{separator}options[search_path]={schema}", db.url);
        let store = PostgresStore::connect(&url).await.unwrap();
        let mut conn = store.pool().acquire().await.unwrap();
        assert_eq!(
            sqlx::query_scalar::<_, String>("SELECT current_schema()")
                .fetch_one(&mut *conn)
                .await
                .unwrap(),
            schema
        );
        conn.ensure_migrations_table().await.unwrap();
        if !suffix.is_empty() {
            for migration in migrations.iter().filter(|m| m.version <= 128) {
                conn.apply(migration).await.unwrap();
            }
            for (index, version) in suffix.iter().enumerate() {
                let mut migration = file(*version).clone();
                migration.version = 129 + i64::try_from(index).unwrap();
                conn.apply(&migration).await.unwrap();
            }
        }
        let broker_gone = "SELECT to_regclass('session_broker_tokens') IS NULL";
        if !suffix.is_empty() {
            assert_eq!(
                sqlx::query_scalar::<_, bool>(broker_gone)
                    .fetch_one(&mut *conn)
                    .await
                    .unwrap(),
                suffix.contains(&131),
                "{schema} before upgrade"
            );
        }
        let before = conn.list_applied_migrations().await.unwrap();
        store.migrate().await.unwrap();
        store.migrate().await.unwrap();
        let after = conn.list_applied_migrations().await.unwrap();
        assert_eq!(after.len(), migrations.iter().count());
        for old in before {
            assert!(after
                .iter()
                .any(|m| m.version == old.version && m.checksum == old.checksum));
        }
        for (version, original_file) in (129..=144).zip(expected) {
            let installed = after.iter().find(|m| m.version == version).unwrap();
            assert_eq!(
                installed.checksum,
                file(original_file).checksum,
                "{schema} at {version}"
            );
        }
        for migration in migrations.iter() {
            assert!(after.iter().any(|m| m.checksum == migration.checksum));
        }
        sqlx::query(
            "SELECT labels, mcp_write_policy, mcp_policy_parent_id,
                    first_active_at, terminated_at, track_first_activation
             FROM sessions LIMIT 0",
        )
        .execute(&mut *conn)
        .await
        .unwrap();
        sqlx::query(
            "SELECT 1 FROM session_credential_values, org_secret_purposes, mcp_oauth_admission LIMIT 0",
        )
        .execute(&mut *conn)
        .await
        .unwrap();
        assert!(sqlx::query_scalar::<_, bool>(broker_gone)
            .fetch_one(&mut *conn)
            .await
            .unwrap());
        // An unknown checksum at any affected version must fail at that version.
        for version in 129..=144 {
            let original = after.iter().find(|m| m.version == version).unwrap();
            sqlx::query("UPDATE _sqlx_migrations SET checksum = 'unknown' WHERE version = $1")
                .bind(version)
                .execute(&mut *conn)
                .await
                .unwrap();
            assert!(
                matches!(
                    store.migrate().await,
                    Err(engram_core::MetaError::Migration(message))
                        if message == MigrateError::VersionMismatch(version).to_string()
                ),
                "{schema} at {version}"
            );
            sqlx::query("UPDATE _sqlx_migrations SET checksum = $1 WHERE version = $2")
                .bind(original.checksum.as_ref())
                .bind(version)
                .execute(&mut *conn)
                .await
                .unwrap();
        }
    }
}
