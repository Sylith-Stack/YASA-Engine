fn main() {
    let input = std::env::args().nth(1).unwrap_or_default();
    let bytes = input.into_bytes();
    let _ = bincode::serde::decode_from_slice(&bytes, bincode::config::standard());
}