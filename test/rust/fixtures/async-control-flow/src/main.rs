use std::process::Command;
use std::sync::Arc;

pub enum Event {
    Ping,
    Message(String),
    Move { x: i32 },
}

fn handle(event: Event) {
    match event {
        Event::Message(msg) => {
            let _ = Command::new("sh").arg("-c").arg(msg).output();
        }
        Event::Move { x } => {
            let _ = Command::new("sh").arg("-c").arg(x.to_string()).output();
        }
        Event::Ping => {}
    }
}

async fn get_input() -> String {
    std::env::args().nth(1).unwrap_or_default()
}

fn maybe_fail(input: String) -> Result<String, ()> {
    Ok(input)
}

fn load() -> Result<String, ()> {
    let input = std::env::args().nth(1).unwrap_or_default();
    let value = maybe_fail(input)?;
    Ok(value)
}

async fn run() {
    let input = get_input().await;
    let _ = Command::new("sh").arg("-c").arg(input).output();

    let loaded = load().unwrap_or_default();
    let _ = Command::new("sh").arg("-c").arg(loaded).output();

    let boxed = Box::new(std::env::args().nth(1).unwrap_or_default());
    let unboxed = *boxed;
    let _ = Command::new("sh").arg("-c").arg(unboxed).output();

    let arc = Arc::new(std::env::args().nth(1).unwrap_or_default());
    let unarced = (*arc).clone();
    let _ = Command::new("sh").arg("-c").arg(unarced).output();

    let input2 = get_input().await;
    handle(Event::Message(input2.clone()));
    handle(Event::Move { x: input2.len() as i32 });
}

#[tokio::main]
async fn main() {
    run().await;
}
