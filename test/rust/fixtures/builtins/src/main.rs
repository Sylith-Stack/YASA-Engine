use reqwest::Client;
use rusqlite::Connection;
use std::path::Path;

fn main() {
    let input = std::env::args().nth(1).unwrap_or_default();

    let sql = format!("SELECT * FROM users WHERE name = '{}'", input);
    let conn = Connection::open("app.db").unwrap();
    let _ = conn.execute(&sql, []);

    let url = format!("http://{}", input);
    let client = Client::new();
    let _ = client.get(&url).send();

    let path = Path::new(&input).join("data.txt");
    let _ = std::fs::File::open(&path);
}
