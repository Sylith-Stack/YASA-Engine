use std::process::Command;

#[tokio::main]
async fn main() {
    let input = std::env::args().nth(1).unwrap_or_default();
    let _ = Command::new("sh").arg("-c").arg(input).output();
}

#[no_mangle]
pub extern "C" fn exported_ffi() {
    let _ = Command::new("ls").output();
}

#[test]
fn ignored_test() {
    let _ = Command::new("echo").output();
}

pub fn library_api() {}

fn helper() {}
