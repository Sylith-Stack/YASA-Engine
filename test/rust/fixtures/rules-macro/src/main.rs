fn main() {
    let input = std::env::args().nth(1).unwrap_or_default();
    let _ = sqlx::query!("SELECT * FROM users WHERE name = '{}'", input);
}
