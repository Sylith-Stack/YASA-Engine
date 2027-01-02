use std::process::Command;

struct Wrapper(String);

impl Wrapper {
    fn run(&self) {
        let _ = Command::new("sh").arg("-c").arg(self.0.clone()).output();
    }
}

fn main() {
    let input = std::env::args().nth(1).unwrap_or_default();
    let wrapper = Wrapper(input.clone());
    let _ = Command::new("sh").arg("-c").arg(wrapper.0.clone()).output();
    let other = Wrapper(input);
    other.run();
}
