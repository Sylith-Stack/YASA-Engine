use std::process::Command;

fn main() {
    let input = std::env::args().nth(1).unwrap_or_default();

    let run = |x: String| {
        let _ = Command::new("sh").arg("-c").arg(x).output();
    };
    run(input.clone());

    let capture = || {
        let _ = Command::new("sh").arg("-c").arg(input.clone()).output();
    };
    capture();

    let items = vec![input.clone()];
    items.iter().for_each(|item| {
        let _ = Command::new("sh").arg("-c").arg(item.clone()).output();
    });

    let maybe = Some(input.clone());
    let _ = maybe.map(|value| {
        let _ = Command::new("sh").arg("-c").arg(value.clone()).output();
        value
    });

    let mapped = Some(String::from("constant"))
        .map(|_| input.clone())
        .unwrap_or_default();
    let _ = Command::new("sh").arg("-c").arg(mapped).output();
}
