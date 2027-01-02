use std::process::Command;

pub struct Foo {
    pub name: String,
}

impl Foo {
    pub fn new(name: String) -> Self {
        Self { name }
    }

    pub fn run(&self, input: String) {
        let _ = Command::new("sh").arg("-c").arg(input).output();
    }
}

pub trait Handler {
    fn handle(&self, input: String);

    fn default_handle(&self, input: String) {
        let _ = Command::new("sh").arg("-c").arg(input).output();
    }
}

impl Handler for Foo {
    fn handle(&self, input: String) {
        let _ = Command::new("sh").arg("-c").arg(input).output();
    }
}

fn main() {
    let input = std::env::args().nth(1).unwrap_or_default();
    let foo = Foo::new(input.clone());
    foo.run(input.clone());
    foo.handle(input.clone());
    foo.default_handle(input);
}
