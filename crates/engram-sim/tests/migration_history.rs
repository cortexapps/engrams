//! Exercise both SQLx histories in private schemas on a testkit clone.
use engram_postgres::PostgresStore;
use sqlx::migrate::Migrate;

#[tokio::test]
#[ignore = "requires ENGRAM_TEST_DATABASE_URL"]
async fn upgrades_preserve_applied_versions_and_checksums() {
    let Some(db) = engram_testkit::pg::fresh_db().await else {
        return;
    };
    let migrations = sqlx::migrate!("../../deploy/migrations");
    for (schema, suffix) in [
        ("fresh", &[][..]),
        ("upstream", &[129, 130]),
        ("partial", &[140]),
        (
            "mcp",
            &[140, 141, 131, 132, 133, 134, 135, 136, 137, 138, 139],
        ),
    ] {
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
                let mut migration = migrations
                    .iter()
                    .find(|m| m.version == *version)
                    .unwrap()
                    .clone();
                migration.version = 129 + i64::try_from(index).unwrap();
                conn.apply(&migration).await.unwrap();
            }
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
        for migration in migrations.iter() {
            assert!(after.iter().any(|m| m.checksum == migration.checksum));
        }
        sqlx::query("SELECT labels, mcp_write_policy FROM sessions LIMIT 0")
            .execute(&mut *conn)
            .await
            .unwrap();
        sqlx::query("SELECT 1 FROM session_credential_values, org_secret_purposes, mcp_oauth_admission LIMIT 0").execute(&mut *conn).await.unwrap();
        sqlx::query("UPDATE _sqlx_migrations SET checksum = 'unknown' WHERE version = 130")
            .execute(&mut *conn)
            .await
            .unwrap();
        assert!(store.migrate().await.is_err());
    }
}
