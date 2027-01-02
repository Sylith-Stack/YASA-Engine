fn main() {
    let input = std::env::args().nth(1).unwrap_or_default();
    let url = format!("http://{}", input);
    let agent: ureq::Agent = ureq::builder().build();
    let _ = agent.get(&url).call();
}