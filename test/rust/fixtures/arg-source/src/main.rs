use std::process::Command;

fn fill_input(buf: &mut String) {
    buf.push_str("data");
}

fn main() {
    let mut buf = String::new();
    let _ = std::io::stdin().read_line(&mut buf);
    let _ = Command::new("sh").arg("-c").arg(buf).output();

    let mut custom = String::new();
    fill_input(&mut custom);
    let _ = Command::new("sh").arg("-c").arg(custom).output();
}
