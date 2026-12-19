//! Where analysable files come from: uploads (per user) and the configured roots.

use crate::db::Upload;
use crate::AppState;
use serde::Serialize;
use std::path::{Path, PathBuf};

pub const AUDIO_EXT: &[&str] = &["wav", "wave", "flac", "mp3", "m4a", "aac", "mp4", "ogg", "oga", "opus"];

#[derive(Debug)]
pub enum FileError {
    Forbidden,
    NotFound,
}

pub fn is_audio(p: &Path) -> bool {
    p.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| AUDIO_EXT.contains(&e.to_ascii_lowercase().as_str()))
}

/// A path inside one of the roots, with symlinks and `..` resolved first. Anything outside is forbidden, and a
/// missing file is reported as such only after the location has been shown to be inside a root.
pub fn in_roots(state: &AppState, p: &Path) -> Result<PathBuf, FileError> {
    if state.roots.is_empty() {
        return Err(FileError::Forbidden);
    }
    let canon = match p.canonicalize() {
        Ok(c) => c,
        Err(_) => {
            // does not exist: forbidden unless it would be inside a root, then not found
            let parent_ok = p
                .parent()
                .and_then(|d| d.canonicalize().ok())
                .is_some_and(|d| state.roots.iter().any(|r| d.starts_with(r)));
            return Err(if parent_ok {
                FileError::NotFound
            } else {
                FileError::Forbidden
            });
        }
    };
    if state.roots.iter().any(|r| canon.starts_with(r)) {
        Ok(canon)
    } else {
        Err(FileError::Forbidden)
    }
}

/// An upload belonging to `user` (or any upload for an admin).
pub fn upload_for(state: &AppState, id: &str, user: i64, admin: bool) -> Result<Upload, FileError> {
    if id.len() > 64 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(FileError::NotFound);
    }
    match state.db.upload(id) {
        Ok(Some(u)) if u.user_id == user || admin => Ok(u),
        Ok(Some(_)) => Err(FileError::Forbidden),
        _ => Err(FileError::NotFound),
    }
}

#[derive(Serialize)]
pub struct Entry {
    pub name: String,
    pub path: String,
    pub dir: bool,
    pub size: u64,
}

/// Lists a folder inside a root (or the roots themselves when `dir` is None): sub-folders and audio files.
pub fn list(state: &AppState, dir: Option<&str>) -> Result<Vec<Entry>, FileError> {
    let Some(dir) = dir.filter(|d| !d.is_empty()) else {
        return Ok(state
            .roots
            .iter()
            .map(|r| Entry {
                name: r
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_else(|| r.display().to_string()),
                path: r.display().to_string(),
                dir: true,
                size: 0,
            })
            .collect());
    };
    let d = in_roots(state, Path::new(dir))?;
    if !d.is_dir() {
        return Err(FileError::NotFound);
    }
    let mut out = Vec::new();
    for e in std::fs::read_dir(&d).map_err(|_| FileError::NotFound)?.flatten() {
        let Ok(meta) = e.metadata() else { continue };
        let path = e.path();
        // a symlink leading out of the root is simply not shown
        let Ok(canon) = path.canonicalize() else { continue };
        if !state.roots.iter().any(|r| canon.starts_with(r)) {
            continue;
        }
        let meta = if meta.file_type().is_symlink() {
            std::fs::metadata(&canon).unwrap_or(meta)
        } else {
            meta
        };
        if meta.is_dir() || (meta.is_file() && is_audio(&path)) {
            out.push(Entry {
                name: e.file_name().to_string_lossy().into_owned(),
                path: path.display().to_string(),
                dir: meta.is_dir(),
                size: if meta.is_file() { meta.len() } else { 0 },
            });
        }
    }
    out.sort_by(|a, b| {
        b.dir
            .cmp(&a.dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(out)
}

/// Extension for an uploaded file's name: 1–5 letters/digits, lower case, else "bin".
pub fn clean_ext(name: &str) -> String {
    name.rsplit_once('.')
        .map(|(_, e)| e.to_ascii_lowercase())
        .filter(|e| !e.is_empty() && e.len() <= 5 && e.bytes().all(|b| b.is_ascii_alphanumeric()))
        .unwrap_or_else(|| "bin".into())
}

/// The name shown back to the user: file name only, no control characters, at most 200 characters.
pub fn clean_name(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or("");
    let s: String = base.chars().filter(|c| !c.is_control()).take(200).collect();
    if s.is_empty() {
        "optagelse".into()
    } else {
        s
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names() {
        assert_eq!(clean_ext("a.WAV"), "wav");
        assert_eq!(clean_ext("a.tar.gz/../x"), "bin");
        assert_eq!(clean_ext("noext"), "bin");
        assert_eq!(clean_name("../../etc/passwd"), "passwd");
        assert_eq!(clean_name("C:\\x\\y.wav"), "y.wav");
        assert_eq!(clean_name(""), "optagelse");
    }
}
