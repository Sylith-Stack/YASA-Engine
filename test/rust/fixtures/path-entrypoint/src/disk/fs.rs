use std::path::Path;
use tokio::fs;

pub async fn open_file(path: impl AsRef<Path>, mode: usize) -> Result<Vec<u8>, ()> {
    let base_opts = fs::OpenOptions::new();
    let _ = base_opts.open(path.as_ref()).await?;
    Ok(Vec::new())
}
