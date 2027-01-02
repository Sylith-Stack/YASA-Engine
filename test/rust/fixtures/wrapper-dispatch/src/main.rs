use std::process::Command;
use std::sync::Arc;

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

    pub fn run2(&self) {
        let _ = Command::new("sh").arg("-c").arg(self.name.clone()).output();
    }

    pub fn run3(&self, input: String) {
        let _ = Command::new("sh").arg("-c").arg(input).output();
    }
}

fn main() {
    let input = std::env::args().nth(1).unwrap_or_default();

    let boxed = Box::new(Foo { name: input.clone() });
    boxed.run(input.clone());

    let boxed2 = Box::new(Foo::new(input.clone()));
    boxed2.run2();

    let arc = Arc::new(Foo { name: input.clone() });
    arc.run3(input.clone());
    let x = arc.name.clone();
    let _ = Command::new("sh").arg("-c").arg(x).output();
}
