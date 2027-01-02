use std::process::Command;

pub struct App {
    pub handler: Box<dyn Fn(String)>,
}

fn main() {
    let input = std::env::args().nth(1).unwrap_or_default();
    let app = App {
        handler: Box::new(move |value: String| {
            let _ = Command::new("sh").arg("-c").arg(value).output();
        }),
    };
    (app.handler)(input);
}
