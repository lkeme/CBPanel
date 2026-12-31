//! Keeps what the sidecar writes to stderr, the only place where it explains a failed start.

use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Mutex, PoisonError},
};

const LOG_FILE: &str = "sidecar.log";
const PREVIOUS_LOG_FILE: &str = "sidecar.previous.log";
const TAIL_BYTES: u64 = 4096;
const TAIL_LINES: usize = 12;

static CURRENT_LOG: Mutex<Option<PathBuf>> = Mutex::new(None);

/// Opens a fresh log for a sidecar that is about to start and returns it as the child's stderr.
///
/// The child writes to the file directly. A pipe through the shell could bound its size, but would break
/// when the shell dies, just while the sidecar is closing the browsers.
pub fn stderr_for_start(data_dir: &Path) -> Stdio {
    let opened = open_log(&data_dir.join("logs")).or_else(open_fallback_log);
    let mut current = CURRENT_LOG.lock().unwrap_or_else(PoisonError::into_inner);
    match opened {
        Some((file, path)) => {
            *current = Some(path);
            Stdio::from(file)
        }
        None => {
            *current = None;
            Stdio::null()
        }
    }
}

/// The end of the current log and its location, worded to follow a status sentence.
pub fn failure_details() -> String {
    let current = CURRENT_LOG.lock().unwrap_or_else(PoisonError::into_inner).clone();
    current.map(|path| describe(&path)).unwrap_or_default()
}

fn open_log(directory: &Path) -> Option<(File, PathBuf)> {
    fs::create_dir_all(directory).ok()?;
    let path = directory.join(LOG_FILE);
    // The previous run's reason would otherwise be lost by the restart the user tries first.
    let _ = fs::rename(&path, directory.join(PREVIOUS_LOG_FILE));
    Some((File::create(&path).ok()?, path))
}

/// A data directory that cannot be written is itself a likely reason for the failure.
fn open_fallback_log() -> Option<(File, PathBuf)> {
    // A shared temp directory calls for a name that nobody can have prepared.
    let path = std::env::temp_dir().join(format!("cbpanel-sidecar-{}.log", uuid::Uuid::new_v4().simple()));
    Some((OpenOptions::new().write(true).create_new(true).open(&path).ok()?, path))
}

fn describe(path: &Path) -> String {
    let tail = read_tail(path).unwrap_or_default();
    let lines = tail
        .lines()
        .map(str::trim_end)
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>();
    let shown = lines[lines.len().saturating_sub(TAIL_LINES)..].join("\n");
    if shown.is_empty() {
        return String::new();
    }
    format!("\n{}\n({})", mask_url_credentials(&shown), path.display())
}

fn read_tail(path: &Path) -> std::io::Result<String> {
    let mut file = File::open(path)?;
    let start = file.metadata()?.len().saturating_sub(TAIL_BYTES);
    file.seek(SeekFrom::Start(start))?;
    let mut bytes = Vec::new();
    file.take(TAIL_BYTES).read_to_end(&mut bytes)?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

/// Users paste the message into bug reports, and an error text can quote a proxy address.
fn mask_url_credentials(text: &str) -> String {
    let mut masked = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(scheme_end) = rest.find("://").map(|index| index + 3) {
        masked.push_str(&rest[..scheme_end]);
        rest = &rest[scheme_end..];
        let authority_end = rest
            .find(|char: char| char.is_whitespace() || matches!(char, '/' | '?' | '#' | '"' | '\'' | '`'))
            .unwrap_or(rest.len());
        if let Some(at) = rest[..authority_end].rfind('@') {
            masked.push_str("***");
            rest = &rest[at..];
        }
    }
    masked.push_str(rest);
    masked
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TestDirectory(PathBuf);

    impl TestDirectory {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!("cbpanel-log-{}", uuid::Uuid::new_v4().simple()));
            fs::create_dir_all(&path).expect("test directory should be created");
            Self(path)
        }
    }

    impl Drop for TestDirectory {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn each_start_gets_an_empty_log_and_keeps_the_previous_one() {
        let directory = TestDirectory::new();
        let (_, path) = open_log(&directory.0).expect("log should open");
        fs::write(&path, "first run").expect("log should be writable");

        let (_, second) = open_log(&directory.0).expect("log should open again");

        assert_eq!(second, path);
        assert_eq!(fs::read_to_string(&path).expect("log should exist"), "");
        assert_eq!(
            fs::read_to_string(directory.0.join(PREVIOUS_LOG_FILE)).expect("previous log should exist"),
            "first run"
        );
    }

    #[test]
    fn an_unusable_data_directory_falls_back_to_a_temporary_log() {
        let directory = TestDirectory::new();
        let blocked = directory.0.join("logs");
        fs::write(&blocked, "a file where the directory should be").expect("fixture should be written");

        assert!(open_log(&blocked).is_none());
        let (_, path) = open_fallback_log().expect("temporary log should open");
        assert!(path.exists());
        fs::remove_file(path).expect("temporary log should be removable");
    }

    #[test]
    fn the_description_quotes_only_the_last_lines_and_names_the_file() {
        let directory = TestDirectory::new();
        let path = directory.0.join(LOG_FILE);
        assert_eq!(describe(&path), "");
        fs::write(&path, "\n").expect("log should be writable");
        assert_eq!(describe(&path), "");

        let output = (0..1000).map(|line| format!("line {line} é\r\n")).collect::<String>();
        fs::write(&path, output).expect("log should be writable");
        let description = describe(&path);

        assert!(description.starts_with("\nline 988 é\nline 989 é\n"), "{description}");
        assert!(description.contains("line 999 é\n("));
        assert!(description.ends_with(&format!("({})", path.display())));
    }

    #[test]
    fn credentials_in_urls_are_masked() {
        assert_eq!(
            mask_url_credentials("connect socks5://user:p@ss@10.0.0.1:1080 via http://a:b@proxy/x?u=1@2 failed"),
            "connect socks5://***@10.0.0.1:1080 via http://***@proxy/x?u=1@2 failed"
        );
        assert_eq!(mask_url_credentials("see https://example.com/a@b and x://"), "see https://example.com/a@b and x://");
    }
}
