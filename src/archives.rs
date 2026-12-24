//! Images stored as files on this PC, so they can be kept, moved or loaded without internet.

use std::path::PathBuf;

use regex_lite::Regex;
use serde_json::{json, Value};

use crate::util::{Error, Result};

pub struct Archives(pub PathBuf);

fn is_file_name(name: &str) -> bool {
    Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._@-]*\.tar(\.gz)?$").unwrap().is_match(name)
}

impl Archives {
    pub fn list(&self) -> Value {
        let mut files: Vec<(i64, Value)> = std::fs::read_dir(&self.0).into_iter().flatten().flatten().filter_map(|f| {
            let name = f.file_name().to_string_lossy().into_owned();
            let info = f.metadata().ok().filter(|_| is_file_name(&name))?;
            let at = info.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?.as_secs() as i64;
            Some((at, json!({ "name": name, "size": info.len(), "storedAt": at })))
        }).collect();
        files.sort_by_key(|f| -f.0);
        json!({ "dir": self.0, "files": files.into_iter().map(|f| f.1).collect::<Vec<_>>() })
    }

    /// docker.io/library/redis:7 -> docker.io_library_redis_7.tar
    pub fn path_for(&self, image: &str) -> Result<PathBuf> {
        std::fs::create_dir_all(&self.0)?;
        let name = Regex::new(r"[^A-Za-z0-9._-]+").unwrap().replace_all(image.trim_start_matches("sha256:"), "_").into_owned();
        let name: String = name.trim_start_matches(|c: char| !c.is_ascii_alphanumeric()).chars().take(180).collect();
        Ok(self.0.join(format!("{name}.tar")))
    }

    pub fn find(&self, name: &str) -> Result<PathBuf> {
        if is_file_name(name) { Ok(self.0.join(name)) } else { Err(Error::bad("That file name is not valid")) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::tests::Temp;

    #[test]
    fn files_are_named_after_the_image_and_stay_in_their_folder() {
        let t = Temp::new();
        let a = Archives(t.0.join("images"));
        std::fs::write(a.path_for("docker.io/library/redis:7").unwrap(), "abc").unwrap();
        std::fs::write(a.0.join("notes.txt"), "x").unwrap();
        let list = a.list();
        assert_eq!((list["files"].as_array().unwrap().len(), &list["files"][0]["name"], &list["files"][0]["size"]), (1, &json!("docker.io_library_redis_7.tar"), &json!(3)));
        for name in ["../vault.json", "a/b.tar", "x.exe", "..tar", "", r"..\x.tar"] {
            assert_eq!(a.find(name).unwrap_err().status, 400, "{name}");
        }
    }
}
