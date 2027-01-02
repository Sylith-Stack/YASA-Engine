fn main() {
    let input = std::env::args().nth(1).unwrap_or_default();
    let payload = &input[4..];
    let _ = bincode::serde::decode_from_slice(payload, bincode::config::standard());
}