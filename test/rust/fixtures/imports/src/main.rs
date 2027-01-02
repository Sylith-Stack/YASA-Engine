use std::env;
use std::process::Command;

fn main() {
    let input = env::args().nth(1).unwrap_or_default();
    let _ = Command::new("sh").arg("-c").arg(input).output();
}
