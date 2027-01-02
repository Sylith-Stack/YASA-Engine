use std::process::Command;

fn apply<F: Fn(String)>(f: F, input: String) {
    f(input);
}

pub struct Runner {}

impl Runner {
    pub fn with_callback<F: Fn(String)>(&self, f: F, input: String) {
        f(input);
    }
}

fn main() {
    let input = std::env::args().nth(1).unwrap_or_default();
    apply(
        |value| {
            let _ = Command::new("sh").arg("-c").arg(value).output();
        },
        input.clone(),
    );

    let runner = Runner {};
    runner.with_callback(
        |value| {
            let _ = Command::new("sh").arg("-c").arg(value).output();
        },
        input,
    );
}
