//! Live-Postgres tests for the boot-time migrator (`PostgresStore::migrate`):
//! an older build boots on a schema that a newer build has migrated, a build
//! that is not an ancestor of the schema is refused, a checksum mismatch on an
//! embedded version still stops the boot, and an empty database gets every
//! migration.
//!
//! Each test runs the migrator through a second store, as a coordinator does
//! at boot, and uses the store that `fresh_db` returns only to read and to
//! seed `_sqlx_migrations`.
//!
//! `#[ignore]`'d by default; requires Postgres at `ENGRAM_TEST_DATABASE_URL`.
//! Run:
//! ```bash
//! just db-up
//! ENGRAM_TEST_DATABASE_URL=postgres://engram:engram@localhost:5435/engram \
//!     cargo test -p engram-coordinator --test migrate_live_pg -- --ignored
//! ```

use engram_core::MetaError;
use engram_postgres::{migrator, PostgresStore};
use sqlx::PgPool;

/// `(version, checksum, success)` of every row in `_sqlx_migrations`.
async fn applied(pool: &PgPool) -> Vec<(i64, Vec<u8>, bool)> {
    sqlx::query_as("SELECT version, checksum, success FROM _sqlx_migrations ORDER BY version")
        .fetch_all(pool)
        .await
        .expect("read _sqlx_migrations")
}

async fn insert_unknown_version(pool: &PgPool, version: i64) {
    sqlx::query(
        "INSERT INTO _sqlx_migrations \
             (version, description, success, checksum, execution_time) \
         VALUES ($1, 'from a build this one does not know', true, '\\x00'::bytea, 0)",
    )
    .bind(version)
    .execute(pool)
    .await
    .expect("insert an applied version this build does not embed");
}

fn newest_embedded() -> i64 {
    migrator()
        .iter()
        .map(|m| m.version)
        .max()
        .expect("at least one migration")
}

#[tokio::test]
#[ignore]
async fn boots_on_a_schema_with_a_newer_applied_version() {
    let Some(db) = engram_testkit::pg::fresh_db().await else {
        return;
    };
    insert_unknown_version(db.store.pool(), newest_embedded() + 1).await;
    let before = applied(db.store.pool()).await;

    let booting = PostgresStore::connect(&db.url).await.expect("connect");
    booting
        .migrate()
        .await
        .expect("an applied version that the build does not embed must not stop the boot");

    assert_eq!(applied(db.store.pool()).await, before);
}

#[tokio::test]
#[ignore]
async fn refuses_a_build_that_is_not_an_ancestor_of_the_schema() {
    let Some(db) = engram_testkit::pg::fresh_db().await else {
        return;
    };
    // The newest embedded version is unapplied, and a version above it that
    // this build does not embed is applied: the build diverged from the
    // schema.
    let own = newest_embedded();
    sqlx::query("DELETE FROM _sqlx_migrations WHERE version = $1")
        .bind(own)
        .execute(db.store.pool())
        .await
        .expect("unapply the newest embedded version");
    insert_unknown_version(db.store.pool(), own + 1).await;
    let before = applied(db.store.pool()).await;

    let booting = PostgresStore::connect(&db.url).await.expect("connect");
    match booting.migrate().await {
        Err(MetaError::Migration(msg)) => assert!(
            msg.starts_with("this build is not an ancestor of the schema"),
            "unexpected migration error: {msg}"
        ),
        other => panic!("expected a migration error, got {other:?}"),
    }
    assert_eq!(
        applied(db.store.pool()).await,
        before,
        "nothing was applied"
    );
}

#[tokio::test]
#[ignore]
async fn checksum_mismatch_on_an_embedded_version_still_fails() {
    let Some(db) = engram_testkit::pg::fresh_db().await else {
        return;
    };
    let edited = newest_embedded();
    sqlx::query("UPDATE _sqlx_migrations SET checksum = '\\x00'::bytea WHERE version = $1")
        .bind(edited)
        .execute(db.store.pool())
        .await
        .expect("change the stored checksum");

    let booting = PostgresStore::connect(&db.url).await.expect("connect");
    match booting.migrate().await {
        Err(MetaError::Migration(msg)) => assert_eq!(
            msg,
            format!("migration {edited} was previously applied but has been modified")
        ),
        other => panic!("expected a migration error, got {other:?}"),
    }
}

#[tokio::test]
#[ignore]
async fn an_empty_database_gets_every_migration() {
    let Some(db) = engram_testkit::pg::fresh_db().await else {
        return;
    };
    // The testkit sweeps `engram_test_<secs>_…` names, so this database is
    // dropped with its parent.
    let empty_name = format!("{}_empty", db.db_name);
    sqlx::query(&format!(r#"CREATE DATABASE "{empty_name}""#))
        .execute(db.store.pool())
        .await
        .expect("create an empty database");
    let empty_url = engram_testkit::pg::with_db(&db.url, &empty_name);

    let booting = PostgresStore::connect(&empty_url).await.expect("connect");
    booting.migrate().await.expect("migrate an empty database");

    let expected: Vec<(i64, Vec<u8>, bool)> = migrator()
        .iter()
        .map(|m| (m.version, m.checksum.to_vec(), true))
        .collect();
    assert_eq!(applied(booting.pool()).await, expected);
}
