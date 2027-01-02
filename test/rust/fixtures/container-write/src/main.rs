use std::collections::HashMap;
use std::process::Command;

fn main() {
    let input = std::env::args().nth(1).unwrap_or_default();
    let items = vec![input.clone()];
    let first = items[0].clone();
    let _ = Command::new("sh").arg("-c").arg(first).output();

    let mut map = HashMap::new();
    map.insert("key", input.clone());
    let value = map.get("key").cloned().unwrap_or_default();
    let _ = Command::new("sh").arg("-c").arg(value).output();

    let tuple = (input.clone(), 1);
    let zero = tuple.0.clone();
    let _ = Command::new("sh").arg("-c").arg(zero).output();
}
