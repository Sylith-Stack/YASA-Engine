use std::path::Path;
use std::sync::Arc;
use tokio::fs;

fn get_options() -> Arc<fs::OpenOptions> {
    Arc::new(fs::OpenOptions::new())
}

pub async fn open_file(path: impl AsRef<Path>, mode: usize) -> Result<Vec<u8>, ()> {
    let base_opts = get_options();
    let opts = base_opts.read(true);
    let _ = opts.open(path.as_ref()).await?;
    Ok(Vec::new())
}
