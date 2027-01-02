use std::process::Command;

mod helpers {
    use std::process::Command;

    pub fn helper_run(input: String) {
        let _ = Command::new("sh").arg("-c").arg(input).output();
    }

    pub struct H {}

    impl H {
        pub fn run(&self, input: String) {
            let _ = Command::new("sh").arg("-c").arg(input).output();
        }
    }
}

use helpers::*;

fn main() {
    let input = std::env::args().nth(1).unwrap_or_default();
    helper_run(input.clone());
    let h = H {};
    h.run(input);
}
