use std::process::Command;

fn sanitize_shell(input: String) -> String {
    format!("{}", input)
}

fn main() {
    let input = std::env::args().nth(1).unwrap_or_default();

    let safe = sanitize_shell(input.clone());
    let _ = Command::new("sh").arg("-c").arg(safe).output();

    let unsafe_value = input;
    let _ = Command::new("sh").arg("-c").arg(unsafe_value).output();
}
