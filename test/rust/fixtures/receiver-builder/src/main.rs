use std::time::Duration;

fn main() {
    let input = std::env::args().nth(1).unwrap_or_default();
    let url = format!("http://{}", input);

    let agent = ureq::builder().timeout(Duration::from_secs(2)).build();
    let _ = agent.get(&url).call();

    let client = reqwest::Client::builder().build().unwrap();
    let _ = client.get(&url).send();
}