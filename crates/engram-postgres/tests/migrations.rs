#[test]
fn migration_versions_are_unique_and_increasing() {
    let mut previous = None;
    for migration in engram_postgres::MIGRATOR.iter() {
        assert!(
            previous.is_none_or(|version| migration.version > version),
            "migration version {} is duplicated or out of order",
            migration.version,
        );
        previous = Some(migration.version);
    }
}
