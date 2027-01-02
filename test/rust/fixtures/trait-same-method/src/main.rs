use std::process::Command;

pub trait Alpha {
    fn handle(&self, input: String);
}

pub trait Beta {
    fn handle(&self, input: String);
}

pub struct AlphaImpl {}

pub struct BetaImpl {}

impl Alpha for AlphaImpl {
    fn handle(&self, input: String) {
        let _ = Command::new("sh").arg("-c").arg(input).output();
    }
}

impl Beta for BetaImpl {
    fn handle(&self, input: String) {
        let _ = Command::new("sh").arg("-c").arg(input).output();
    }
}

fn call_alpha(handler: &dyn Alpha, input: String) {
    handler.handle(input.clone());
}

fn call_beta(handler: &dyn Beta, input: String) {
    handler.handle(input);
}

fn main() {
    let input = std::env::args().nth(1).unwrap_or_default();
    let alpha = AlphaImpl {};
    let beta = BetaImpl {};
    call_alpha(&alpha, input.clone());
    call_beta(&beta, input);
}
