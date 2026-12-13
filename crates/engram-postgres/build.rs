fn main() {
    // SQLx tracks existing migration files. Cargo must also detect new ones.
    println!("cargo:rerun-if-changed=../../deploy/migrations");
}
