use crate::models::SystemInfo;
use std::fs;

pub fn system_info() -> SystemInfo {
    let mut os_name = "Linux".to_string();
    let os_version = read_os_release_value("VERSION_ID").unwrap_or_default();
    if let Some(pretty_name) = read_os_release_value("PRETTY_NAME") {
        os_name = pretty_name;
    }

    SystemInfo {
        platform: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        os_name,
        os_version,
        desktop: std::env::var("XDG_CURRENT_DESKTOP")
            .or_else(|_| std::env::var("DESKTOP_SESSION"))
            .unwrap_or_else(|_| "Unbekannt".to_string()),
    }
}

fn read_os_release_value(key: &str) -> Option<String> {
    let content = fs::read_to_string("/etc/os-release").ok()?;
    let prefix = format!("{key}=");
    content
        .lines()
        .find_map(|line| line.strip_prefix(&prefix))
        .map(|value| value.trim().trim_matches('"').to_string())
}

pub fn dpkg_default_arch() -> &'static str {
    match std::env::consts::ARCH {
        "x86_64" => "amd64",
        "x86" => "i386",
        "aarch64" => "arm64",
        arch => arch,
    }
}

pub fn utc_now() -> String {
    chrono::Utc::now().to_rfc3339()
}

pub fn format_bytes(bytes: u64) -> String {
    const UNITS: [&str; 6] = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
    if bytes < 1024 {
        return format!("{bytes} B");
    }
    let mut value = bytes as f64;
    let mut unit = 0;
    while value >= 1024.0 && unit < UNITS.len() - 1 {
        value /= 1024.0;
        unit += 1;
    }
    format!("{value:.1} {}", UNITS[unit])
}

pub fn path_is_within(parent: &std::path::Path, child: &std::path::Path) -> bool {
    let parent = parent.to_path_buf();
    let child = child.to_path_buf();
    child.starts_with(parent)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_sizes() {
        assert_eq!(format_bytes(0), "0 B");
        assert_eq!(format_bytes(1024), "1.0 KiB");
        assert_eq!(format_bytes(1536), "1.5 KiB");
    }

    #[test]
    fn rejects_paths_outside_parent() {
        let parent = std::path::Path::new("/home/test/.config");
        assert!(path_is_within(
            parent,
            std::path::Path::new("/home/test/.config/app")
        ));
        assert!(!path_is_within(
            parent,
            std::path::Path::new("/home/test/.cache/app")
        ));
    }
}
