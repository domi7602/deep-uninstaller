use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

const CACHE_TTL: Duration = Duration::from_secs(60);

#[derive(Clone, Debug, Default)]
pub struct ParsedDesktopEntry {
    pub name: Option<String>,
    pub comment: Option<String>,
    pub icon: Option<String>,
    pub no_display: bool,
}

#[derive(Clone, Debug, Default)]
pub struct DesktopAppMetadata {
    pub display_name: Option<String>,
    pub comment: Option<String>,
    pub icon_path: Option<PathBuf>,
    pub no_display: bool,
}

#[derive(Clone, Debug)]
struct Cached<T> {
    value: T,
    expires_at: Instant,
}

#[derive(Clone, Default)]
struct IconIndex {
    exact: HashMap<String, PathBuf>,
    lower: HashMap<String, PathBuf>,
}

pub struct DesktopMetadataService {
    icon_index: std::sync::RwLock<Option<Cached<IconIndex>>>,
    snap_desktop_files: std::sync::RwLock<Option<Cached<HashMap<String, PathBuf>>>>,
}

impl Default for DesktopMetadataService {
    fn default() -> Self {
        Self {
            icon_index: std::sync::RwLock::new(None),
            snap_desktop_files: std::sync::RwLock::new(None),
        }
    }
}

impl DesktopMetadataService {
    pub fn invalidate(&self) {
        if let Ok(mut cache) = self.icon_index.write() {
            *cache = None;
        }
        if let Ok(mut cache) = self.snap_desktop_files.write() {
            *cache = None;
        }
    }

    fn allowed_icon_roots() -> Vec<PathBuf> {
        let mut roots = vec![
            PathBuf::from("/usr/share/icons"),
            PathBuf::from("/usr/share/pixmaps"),
            PathBuf::from("/usr/local/share/icons"),
            PathBuf::from("/var/lib/flatpak/exports/share/icons"),
            PathBuf::from("/var/lib/snapd/desktop/icons"),
            PathBuf::from("/opt"),
        ];
        if let Some(home) = dirs::home_dir() {
            roots.push(home.join(".local/share/icons"));
            roots.push(home.join(".local/share/flatpak/exports/share/icons"));
            roots.push(home.join(".local/opt/deep-uninstaller-apps"));
        }
        roots
    }

    fn icon_search_dirs() -> Vec<PathBuf> {
        let mut dirs = vec![
            PathBuf::from("/usr/share/icons/Mint-Y/apps/64"),
            PathBuf::from("/usr/share/icons/Mint-Y/apps/48"),
            PathBuf::from("/usr/share/icons/Mint-Y/apps/32"),
            PathBuf::from("/usr/share/icons/Papirus/64x64/apps"),
            PathBuf::from("/usr/share/icons/Papirus/48x48/apps"),
            PathBuf::from("/usr/share/icons/hicolor/scalable/apps"),
            PathBuf::from("/usr/share/icons/hicolor/512x512/apps"),
            PathBuf::from("/usr/share/icons/hicolor/256x256/apps"),
            PathBuf::from("/usr/share/icons/hicolor/128x128/apps"),
            PathBuf::from("/usr/share/icons/hicolor/64x64/apps"),
            PathBuf::from("/usr/share/icons/hicolor/48x48/apps"),
            PathBuf::from("/usr/share/icons/hicolor/32x32/apps"),
            PathBuf::from("/usr/share/icons/hicolor/0x0/apps"),
            PathBuf::from("/var/lib/flatpak/exports/share/icons/hicolor/scalable/apps"),
            PathBuf::from("/var/lib/flatpak/exports/share/icons/hicolor/128x128/apps"),
            PathBuf::from("/var/lib/flatpak/exports/share/icons/hicolor/64x64/apps"),
            PathBuf::from("/usr/share/icons/Adwaita/scalable/apps"),
            PathBuf::from("/usr/share/pixmaps"),
        ];
        if let Some(home) = dirs::home_dir() {
            dirs.push(home.join(".local/share/flatpak/exports/share/icons/hicolor/scalable/apps"));
            dirs.push(home.join(".local/share/flatpak/exports/share/icons/hicolor/128x128/apps"));
            dirs.push(home.join(".local/share/flatpak/exports/share/icons/hicolor/64x64/apps"));
            dirs.push(home.join(".local/share/icons/hicolor/scalable/apps"));
            dirs.push(home.join(".local/share/icons/hicolor/64x64/apps"));
            dirs.push(home.join(".local/share/icons/hicolor/48x48/apps"));
        }
        dirs
    }

    async fn resolve_safe_icon_file(file_path: &Path) -> Option<PathBuf> {
        if !file_path.is_absolute() || !is_icon_extension(file_path) {
            return None;
        }
        let real_target = tokio::fs::canonicalize(file_path).await.ok()?;
        if !is_icon_extension(&real_target)
            || !tokio::fs::metadata(&real_target).await.ok()?.is_file()
        {
            return None;
        }

        for root in Self::allowed_icon_roots() {
            let real_root = tokio::fs::canonicalize(&root)
                .await
                .unwrap_or_else(|_| root.clone());
            if real_target.starts_with(&real_root) || real_target.starts_with(&root) {
                return Some(real_target);
            }
        }
        None
    }

    async fn build_icon_index(&self) -> IconIndex {
        if let Some(cached) = self.icon_index.read().ok().and_then(|cache| cache.clone())
            && cached.expires_at > Instant::now()
        {
            return cached.value;
        }

        let dirs = Self::icon_search_dirs();
        let listings = crate::command::map_concurrent(dirs.clone(), 16, |dir| async move {
            read_dir_files(&dir).await
        })
        .await;

        let mut index = IconIndex::default();
        for (dir, mut files) in dirs.into_iter().zip(listings) {
            files.sort_by(|first, second| {
                let first_svg = has_extension(first, "svg");
                let second_svg = has_extension(second, "svg");
                second_svg.cmp(&first_svg).then_with(|| first.cmp(second))
            });
            for file in files {
                if !is_icon_extension(&file) {
                    continue;
                }
                let key = file
                    .file_stem()
                    .and_then(|stem| stem.to_str())
                    .unwrap_or_default()
                    .to_string();
                if key.is_empty() {
                    continue;
                }
                let full_path = dir.join(file);
                index
                    .exact
                    .entry(key.clone())
                    .or_insert_with(|| full_path.clone());
                index.lower.entry(key.to_lowercase()).or_insert(full_path);
            }
        }

        if let Ok(mut cache) = self.icon_index.write() {
            *cache = Some(Cached {
                value: index.clone(),
                expires_at: Instant::now() + CACHE_TTL,
            });
        }
        index
    }

    async fn resolve_icon(&self, icon_value: Option<&str>) -> Option<PathBuf> {
        let icon = icon_value?.trim();
        if icon.is_empty() {
            return None;
        }
        let icon_path = Path::new(icon);
        if icon_path.is_absolute() {
            return Self::resolve_safe_icon_file(icon_path).await;
        }

        let normalized = strip_icon_extension(icon);
        if normalized.is_empty() {
            return None;
        }
        let index = self.build_icon_index().await;
        let matched = index
            .exact
            .get(normalized)
            .or_else(|| index.lower.get(&normalized.to_lowercase()))?;
        Self::resolve_safe_icon_file(matched).await
    }

    async fn read_desktop_metadata(&self, desktop_path: &Path) -> Option<DesktopAppMetadata> {
        let content = tokio::fs::read_to_string(desktop_path).await.ok()?;
        let parsed = parse_desktop_entry_main_section(&content);
        let icon_path = self.resolve_icon(parsed.icon.as_deref()).await;
        if parsed.name.is_none() && icon_path.is_none() {
            return None;
        }
        Some(DesktopAppMetadata {
            display_name: parsed.name,
            comment: parsed.comment,
            icon_path,
            no_display: parsed.no_display,
        })
    }

    pub async fn resolve_apt_desktop_metadata(
        &self,
        desktop_file_paths: &[PathBuf],
    ) -> Option<DesktopAppMetadata> {
        if desktop_file_paths.is_empty() {
            return None;
        }
        let mut prioritized = desktop_file_paths.to_vec();
        prioritized.sort_by(|first, second| {
            application_priority(first)
                .cmp(&application_priority(second))
                .then_with(|| first.cmp(second))
        });

        let mut fallback: Option<DesktopAppMetadata> = None;
        for path in prioritized.iter().take(5) {
            let Some(metadata) = self.read_desktop_metadata(path).await else {
                continue;
            };
            if !metadata.no_display
                && metadata.display_name.is_some()
                && metadata.icon_path.is_some()
            {
                return Some(metadata);
            }
            if fallback
                .as_ref()
                .is_none_or(|current| !metadata.no_display && current.no_display)
            {
                fallback = Some(metadata);
            }
        }
        fallback
    }

    pub async fn resolve_flatpak_desktop_metadata(
        &self,
        app_id: &str,
    ) -> Option<DesktopAppMetadata> {
        let mut candidates = vec![
            PathBuf::from("/var/lib/flatpak/exports/share/applications")
                .join(format!("{app_id}.desktop")),
        ];
        if let Some(home) = dirs::home_dir() {
            candidates.insert(
                0,
                home.join(".local/share/flatpak/exports/share/applications")
                    .join(format!("{app_id}.desktop")),
            );
        }
        for candidate in candidates {
            if let Some(metadata) = self.read_desktop_metadata(&candidate).await {
                return Some(metadata);
            }
        }

        self.resolve_icon(Some(app_id))
            .await
            .map(|icon_path| DesktopAppMetadata {
                icon_path: Some(icon_path),
                ..DesktopAppMetadata::default()
            })
    }

    async fn load_snap_desktop_map(&self) -> HashMap<String, PathBuf> {
        if let Some(cached) = self
            .snap_desktop_files
            .read()
            .ok()
            .and_then(|cache| cache.clone())
            && cached.expires_at > Instant::now()
        {
            return cached.value;
        }

        let mut map = HashMap::new();
        let dir = Path::new("/var/lib/snapd/desktop/applications");
        let mut files = read_dir_files(dir).await;
        files.sort();
        for file in files {
            if !has_extension(&file, "desktop") {
                continue;
            }
            let Some(name) = file.file_stem().and_then(|stem| stem.to_str()) else {
                continue;
            };
            let snap_name = name.split_once('_').map(|(name, _)| name).unwrap_or(name);
            map.entry(snap_name.to_string())
                .or_insert_with(|| dir.join(file));
        }

        if let Ok(mut cache) = self.snap_desktop_files.write() {
            *cache = Some(Cached {
                value: map.clone(),
                expires_at: Instant::now() + CACHE_TTL,
            });
        }
        map
    }

    pub async fn resolve_snap_desktop_metadata(
        &self,
        snap_name: &str,
    ) -> Option<DesktopAppMetadata> {
        let map = self.load_snap_desktop_map().await;
        if let Some(path) = map.get(snap_name)
            && let Some(metadata) = self.read_desktop_metadata(path).await
        {
            return Some(metadata);
        }
        self.resolve_icon(Some(snap_name))
            .await
            .map(|icon_path| DesktopAppMetadata {
                icon_path: Some(icon_path),
                ..DesktopAppMetadata::default()
            })
    }
}

async fn read_dir_files(dir: &Path) -> Vec<PathBuf> {
    let Ok(mut entries) = tokio::fs::read_dir(dir).await else {
        return Vec::new();
    };
    let mut files = Vec::new();
    while let Ok(Some(entry)) = entries.next_entry().await {
        files.push(entry.path());
    }
    files
}

fn has_extension(path: &Path, extension: &str) -> bool {
    path.extension()
        .and_then(|value| value.to_str())
        .is_some_and(|value| value.eq_ignore_ascii_case(extension))
}

fn is_icon_extension(path: &Path) -> bool {
    has_extension(path, "svg") || has_extension(path, "png")
}

fn strip_icon_extension(value: &str) -> &str {
    for extension in [".svg", ".png", ".xpm"] {
        if value.to_lowercase().ends_with(extension) {
            return &value[..value.len() - extension.len()];
        }
    }
    value
}

fn application_priority(path: &Path) -> u8 {
    let value = path.to_string_lossy();
    if value.starts_with("/usr/share/applications/") {
        0
    } else if value.contains("/applications/") {
        1
    } else {
        2
    }
}

pub fn parse_desktop_entry_main_section(content: &str) -> ParsedDesktopEntry {
    let mut values = HashMap::<String, String>::new();
    let mut in_main_section = false;

    for raw_line in content.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if line.starts_with('[') {
            in_main_section = line == "[Desktop Entry]";
            continue;
        }
        if !in_main_section {
            continue;
        }
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        if key.trim().is_empty() {
            continue;
        }
        values.insert(key.trim().to_string(), value.trim().to_string());
    }

    ParsedDesktopEntry {
        name: localized_value(&values, "Name"),
        comment: localized_value(&values, "Comment"),
        icon: values.get("Icon").cloned(),
        no_display: values
            .get("NoDisplay")
            .is_some_and(|value| value.eq_ignore_ascii_case("true")),
    }
}

fn localized_value(values: &HashMap<String, String>, key: &str) -> Option<String> {
    [
        format!("{key}[de]"),
        format!("{key}[de_DE]"),
        key.to_string(),
    ]
    .iter()
    .find_map(|candidate| values.get(candidate).cloned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_only_main_desktop_section() {
        let parsed = parse_desktop_entry_main_section(
            "[Desktop Entry]\nName=Firefox\nName[de]=Firefox DE\nComment=Browser\nIcon=firefox\nNoDisplay=true\n[Desktop Action New]\nName=Wrong\n",
        );
        assert_eq!(parsed.name.as_deref(), Some("Firefox DE"));
        assert_eq!(parsed.comment.as_deref(), Some("Browser"));
        assert_eq!(parsed.icon.as_deref(), Some("firefox"));
        assert!(parsed.no_display);
    }
}
