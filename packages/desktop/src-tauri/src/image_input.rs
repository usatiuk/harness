use base64::{Engine, engine::general_purpose::STANDARD};
use std::{
    fs::File,
    io::{BufRead, BufReader, Read},
    path::PathBuf,
};

const MAX_IMAGE_BYTES: usize = 2 * 1024 * 1024;
const MAX_IMAGE_CONTENT_BYTES: usize = 3 * 1024 * 1024;

#[derive(Debug, Default, serde::Serialize)]
pub struct ComposerFiles {
    images: Vec<String>,
    paths: Vec<PathBuf>,
}

fn read_paths(paths: Vec<PathBuf>) -> Result<ComposerFiles, String> {
    let mut total = 0;
    let mut encoded_bytes = 2;
    let mut files = ComposerFiles::default();
    for path in paths {
        let metadata = std::fs::metadata(&path).map_err(|error| error.to_string())?;
        if !metadata.is_file() {
            files.paths.push(path);
            continue;
        }
        // Match protocol detectImageMediaType. Tauri's MIME guess accepts even "GIF notes".
        let mut file =
            BufReader::with_capacity(12, File::open(&path).map_err(|error| error.to_string())?);
        let header = file.fill_buf().map_err(|error| error.to_string())?;
        if !(header.starts_with(b"\x89PNG\r\n\x1a\n")
            || header.starts_with(b"\xff\xd8\xff")
            || header.starts_with(b"GIF87a")
            || header.starts_with(b"GIF89a")
            || (header.starts_with(b"RIFF") && header.get(8..12) == Some(b"WEBP")))
        {
            files.paths.push(path);
            continue;
        }
        if metadata.len() > (MAX_IMAGE_BYTES - total) as u64 {
            return Err("Images must fit within 2 MiB per message.".into());
        }
        let mut bytes = Vec::new();
        file.take((MAX_IMAGE_BYTES - total + 1) as u64)
            .read_to_end(&mut bytes)
            .map_err(|error| error.to_string())?;
        total += bytes.len();
        if total > MAX_IMAGE_BYTES {
            return Err("Images must fit within 2 MiB per message.".into());
        }
        let data = STANDARD.encode(bytes);
        encoded_bytes += data.len() + 3;
        if encoded_bytes > MAX_IMAGE_CONTENT_BYTES {
            return Err("Images exceed the encoded image limit.".into());
        }
        files.images.push(data);
    }
    Ok(files)
}

fn file_uri_path(uri: &str) -> Result<PathBuf, String> {
    tauri::Url::parse(uri)
        .map_err(|_| "Clipboard contains an invalid file URI.".to_string())?
        .to_file_path()
        .map_err(|_| "Only local clipboard files can be attached.".to_string())
}

#[tauri::command]
pub async fn read_image_paths(paths: Vec<String>) -> Result<ComposerFiles, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let paths = paths
            .into_iter()
            .map(|path| {
                if path.starts_with("file:") {
                    file_uri_path(&path)
                } else {
                    Ok(PathBuf::from(path))
                }
            })
            .collect::<Result<Vec<_>, _>>()?;
        read_paths(paths)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn reads_exact_bytes_and_enforces_aggregate_file_budget() {
        let directory = tempfile::tempdir().unwrap();
        let first = directory.path().join("first.png");
        let second = directory.path().join("second.png");
        std::fs::write(&first, b"\x89PNG\r\n\x1a\n").unwrap();
        std::fs::write(&second, b"GIF89a").unwrap();
        let result = read_paths(vec![first.clone(), second.clone()]).unwrap();
        assert_eq!(
            STANDARD.decode(&result.images[0]).unwrap(),
            b"\x89PNG\r\n\x1a\n"
        );
        assert_eq!(STANDARD.decode(&result.images[1]).unwrap(), b"GIF89a");
        File::options()
            .write(true)
            .open(&second)
            .unwrap()
            .set_len(MAX_IMAGE_BYTES as u64)
            .unwrap();
        assert!(
            read_paths(vec![first, second])
                .unwrap_err()
                .contains("2 MiB")
        );
    }

    #[test]
    fn keeps_directories_and_large_non_images_as_paths_but_rejects_oversize_images() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("large.png");
        let mut file = File::create(&path).unwrap();
        file.write_all(b"\x89PNG\r\n\x1a\n").unwrap();
        file.set_len(MAX_IMAGE_BYTES as u64 + 1).unwrap();
        assert!(read_paths(vec![path]).unwrap_err().contains("2 MiB"));
        let folder = directory.path().to_path_buf();
        let large = folder.join("not an image.png");
        let mut notes = File::create(&large).unwrap();
        notes.write_all(b"GIF conversion notes").unwrap();
        notes.set_len(MAX_IMAGE_BYTES as u64 + 1).unwrap();
        let image = folder.join("no-extension");
        std::fs::write(&image, b"GIF89a").unwrap();
        let files = read_paths(vec![folder.clone(), image, large.clone()]).unwrap();
        assert_eq!(files.paths, [folder, large]);
        assert_eq!(files.images.len(), 1);
    }

    #[test]
    fn decodes_local_file_uris_and_rejects_remote_uris() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("a space.png");
        let uri = tauri::Url::from_file_path(&path).unwrap();
        assert_eq!(file_uri_path(uri.as_str()).unwrap(), path);
        assert!(file_uri_path("https://example.com/image.png").is_err());
        #[cfg(not(target_os = "windows"))]
        assert!(file_uri_path("file://remote-host/image.png").is_err());
    }
}
