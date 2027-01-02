use std::path::{Path, PathBuf};

pub struct LocalDisk {
    root: PathBuf,
}

impl LocalDisk {
    fn get_bucket_path(&self, bucket: &str) -> Result<PathBuf, ()> {
        Ok(self.root.join(bucket))
    }

    pub async fn read_file_stream(
        &self,
        volume: &str,
        path: &str,
        offset: usize,
        length: usize,
    ) -> Result<Vec<u8>, ()> {
        let volume_dir = self.get_bucket_path(volume)?;
        let file_path = volume_dir.join(Path::new(&path));
        let file = self.open_file(file_path, 0, volume_dir).await?;
        Ok(file)
    }

    async fn open_file(
        &self,
        path: impl AsRef<Path>,
        mode: usize,
        skip_parent: impl AsRef<Path>,
    ) -> Result<Vec<u8>, ()> {
        let file = super::fs::open_file(path.as_ref(), mode).await?;
        Ok(file)
    }
}
