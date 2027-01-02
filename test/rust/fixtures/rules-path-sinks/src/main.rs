use std::path::PathBuf;

fn expose_path(input: String) {
    let filename = format!("./{}", input);
    let path = PathBuf::from(filename);

    let _ = actix_files::NamedFile::open(&path);
    let _ = rocket::fs::NamedFile::open(&path);
    let _ = warp::fs::file(&path);
    let _ = tower_http::services::ServeFile::new(&path);
    let _ = tokio::fs::File::open(&path);
    let _ = tokio::fs::File::create(&path);
    let _ = tokio::fs::create_dir_all(&path);
    let _ = tokio::fs::read_dir(&path);
    let _ = std::fs::read_dir(&path);
    let _ = std::fs::create_dir_all(&path);
    let _ = std::fs::hard_link(&path, "/tmp/yasa-link");
    let _ = std::fs::read_link(&path);
    let _ = std::fs::File::create_new(&path);
}

fn stdin_path() {
    let mut input = String::new();
    let _ = std::io::stdin().read_line(&mut input);
    let path = format!("./{}", input);
    let _ = std::fs::remove_file(&path);
}

fn main() {
    let input = std::env::args().nth(1).unwrap_or_default();
    expose_path(input);
    stdin_path();
}