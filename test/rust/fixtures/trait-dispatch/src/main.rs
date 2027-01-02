use std::process::Command;

pub trait DynHandler {
    fn handle_dyn(&self, input: String);
}

pub struct DynImpl {}

impl DynHandler for DynImpl {
    fn handle_dyn(&self, input: String) {
        let _ = Command::new("sh").arg("-c").arg(input).output();
    }
}

pub trait GenericHandler {
    fn handle_generic(&self, input: String);
}

pub struct GenericImpl {}

impl GenericHandler for GenericImpl {
    fn handle_generic(&self, input: String) {
        let _ = Command::new("sh").arg("-c").arg(input).output();
    }
}

fn call_dyn(handler: &dyn DynHandler, input: String) {
    handler.handle_dyn(input.clone());
}

fn call_generic<T: GenericHandler>(handler: &T, input: String) {
    handler.handle_generic(input);
}

fn main() {
    let input = std::env::args().nth(1).unwrap_or_default();
    let dyn_impl = DynImpl {};
    let generic_impl = GenericImpl {};
    call_dyn(&dyn_impl, input.clone());
    call_generic(&generic_impl, input);
}
