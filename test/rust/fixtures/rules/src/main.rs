use std::process::Command;

fn handle_input(input: String) {
    let _ = Command::new("sh").arg("-c").arg(&input).output();

    let sql = format!("SELECT * FROM users WHERE name = '{}'", input);
    let _ = sqlx::query(&sql);

    let _ = sqlx::query!("SELECT * FROM users WHERE name = '{}'", input);

    let url = format!("http://{}", input);
    let _ = reqwest::get(&url);

    let payload = input.as_bytes();
    let _ = bincode::deserialize(payload);

    let path = format!("./{}", input);
    let _ = std::fs::read_to_string(&path);
}

fn main() {
    let input = std::env::args().nth(1).unwrap_or_default();
    handle_input(input);
}
