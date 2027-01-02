use std::process::Command;

pub struct Foo {
    pub name: String,
}

impl Foo {
    pub fn new(name: String) -> Self {
        Self { name }
    }

    pub fn from_field(&self) -> String {
        self.name.clone()
    }

    pub fn run_field(&self) {
        let _ = Command::new("sh").arg("-c").arg(self.name.clone()).output();
    }
}

fn main() {
    let input = std::env::args().nth(1).unwrap_or_default();
    let foo = Foo::new(input.clone());
    let a = foo.name.clone();
    let _ = Command::new("sh").arg("-c").arg(a).output();

    let bar = Foo { name: input.clone() };
    let b = bar.name.clone();
    let _ = Command::new("sh").arg("-c").arg(b).output();

    let c = foo.from_field();
    let _ = Command::new("sh").arg("-c").arg(c).output();
    foo.run_field();
}
