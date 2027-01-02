fn main() {
    let input = std::env::args().nth(1).unwrap_or_default();
    let path = format!("./{}", input);
    let _ = fs_err::create_dir_all(&path);
    let _ = fs_err::remove_file(&path);
    let _ = fs_err::read_dir(&path);
    let _ = fs_err::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path);
    let _ = fs_err::File::create(&path);
}