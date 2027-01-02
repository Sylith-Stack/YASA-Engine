use std::collections::HashMap;

pub const LIMIT: usize = 3;
pub type Alias = HashMap<String, String>;

impl Bar {
    pub fn early(&self) -> i32 {
        self.y
    }
}

pub struct Bar {
    pub y: i32,
}

pub struct Foo {
    pub x: i32,
    pub name: String,
}

pub trait Handler {
    fn handle(&self, input: String) -> String;
    fn default_method(&self) -> String {
        String::from("default")
    }
}

impl Foo {
    pub fn new(x: i32) -> Self {
        Self { x, name: String::from("foo") }
    }

    pub fn inherent(&self, v: String) -> String {
        format!("{}:{}", self.name, v)
    }
}

impl Handler for Foo {
    fn handle(&self, input: String) -> String {
        format!("handle {} {}", self.name, input)
    }
}

pub enum Event {
    Ping,
    Message(String),
    Move { x: i32, y: i32 },
}

pub fn main() {
    let foo = Foo::new(1);
    let out = foo.handle(String::from("arg"));
    println!("{}", out);
}
