use crate::{
    Result,
    command::{
        CommandOptions, CommandResult, OutputCallback, command_exists, map_concurrent,
        run_successful,
    },
    desktop_metadata::{DesktopAppMetadata, DesktopMetadataService},
    models::*,
    protection::{
        base_package_name, is_mint_standard_package, is_protected_package, validate_package_name,
    },
    system::utc_now,
};
use regex::Regex;
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::{Path, PathBuf},
    sync::LazyLock,
    time::{Duration, Instant},
};
use tokio::sync::Mutex;

const PACKAGE_CACHE_TTL: Duration = Duration::from_secs(30);

struct Cached<T> {
    value: T,
    expires_at: Instant,
}

struct PackageCacheState {
    cached: Option<Cached<PackageListResult>>,
}

pub struct PackageService {
    desktop: DesktopMetadataService,
    state: Mutex<PackageCacheState>,
}

impl Default for PackageService {
    fn default() -> Self {
        Self {
            desktop: DesktopMetadataService::default(),
            state: Mutex::new(PackageCacheState { cached: None }),
        }
    }
}

impl PackageService {
    pub fn invalidate(&self) {
        self.desktop.invalidate();
        if let Ok(mut state) = self.state.try_lock() {
            state.cached = None;
        }
    }

    pub async fn inspect_package_leftovers(
        &self,
        package_id: &str,
    ) -> Result<Vec<LeftoverCandidate>> {
        if crate::protection::parse_package_id(package_id).is_none() {
            return Err(crate::Error::validation(format!(
                "Ungültige Paketkennung: {package_id}"
            )));
        }
        let package_list = self.list(false).await?;
        let package = package_list
            .packages
            .iter()
            .find(|package| package.id == package_id);
        if package.is_none() {
            return Ok(Vec::new());
        }
        let ids = vec![package_id.to_string()];
        crate::leftovers::scan_leftovers_default(&ids, &package_list.packages).await
    }

    pub async fn list(&self, force: bool) -> Result<PackageListResult> {
        let mut state = self.state.lock().await;
        if force {
            state.cached = None;
        } else if let Some(cached) = &state.cached
            && cached.expires_at > Instant::now()
        {
            return Ok(cached.value.clone());
        }

        let result = self.scan_all_packages().await?;
        state.cached = Some(Cached {
            value: result.clone(),
            expires_at: Instant::now() + PACKAGE_CACHE_TTL,
        });
        Ok(result)
    }

    async fn scan_all_packages(&self) -> Result<PackageListResult> {
        let (apt_available, flatpak_available, snap_available) = tokio::join!(
            command_exists("/usr/bin/dpkg-query"),
            command_exists("/usr/bin/flatpak"),
            command_exists("/usr/bin/snap")
        );

        let (apt, flatpak, snap) = tokio::join!(
            async {
                if apt_available {
                    self.list_apt_packages().await
                } else {
                    Ok(Vec::new())
                }
            },
            async {
                if flatpak_available {
                    self.list_flatpak_packages().await
                } else {
                    Ok(Vec::new())
                }
            },
            async {
                if snap_available {
                    self.list_snap_packages().await
                } else {
                    Ok(Vec::new())
                }
            }
        );

        let mut packages = Vec::new();
        packages.extend(apt?);
        packages.extend(flatpak?);
        packages.extend(snap?);

        Ok(PackageListResult {
            packages,
            available_sources: BTreeMap::from([
                (PackageSource::Apt, apt_available),
                (PackageSource::Flatpak, flatpak_available),
                (PackageSource::Snap, snap_available),
            ]),
            scanned_at: utc_now(),
        })
    }

    async fn list_apt_packages(&self) -> Result<Vec<InstalledPackage>> {
        let field = |name: &str| format!("{}{{{}}}", "$", name);
        let format = [
            field("binary:Package"),
            field("db:Status-Abbrev"),
            field("Version"),
            field("Architecture"),
            field("Installed-Size"),
            field("Section"),
            field("Priority"),
            field("Essential"),
            field("binary:Summary"),
            field("Homepage"),
        ]
        .join("\t");
        let query_format = format!("{format}\n");
        let query_args = vec!["-W".to_string(), format!("-f={query_format}")];
        let apt_mark_available = command_exists("/usr/bin/apt-mark").await;
        let (query, manual_result, dpkg_meta) = tokio::join!(
            run_successful(
                Path::new("/usr/bin/dpkg-query"),
                &query_args,
                CommandOptions::default().with_max_buffer(32 * 1024 * 1024)
            ),
            async {
                if apt_mark_available {
                    run_successful(
                        Path::new("/usr/bin/apt-mark"),
                        &["showmanual".to_string()],
                        CommandOptions::default(),
                    )
                    .await
                } else {
                    Ok(CommandResult::default())
                }
            },
            self.load_dpkg_metadata()
        );

        let query = query?;
        let manual_result = manual_result?;
        let manual: HashSet<String> = manual_result
            .stdout
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .map(str::to_string)
            .collect();
        let mut packages = Vec::new();

        for line in query.stdout.lines() {
            let fields: Vec<&str> = line.splitn(10, '\t').collect();
            if fields.len() < 10 {
                continue;
            }
            let [
                name,
                status,
                version,
                architecture,
                installed_size,
                section,
                priority,
                essential,
                summary,
                homepage,
            ] = fields.as_slice()
            else {
                continue;
            };
            if name.is_empty() || !status.starts_with("ii") {
                continue;
            }
            let base = base_package_name(name);
            let is_application =
                dpkg_meta.applications.contains(base) || APPLICATION_SECTIONS.is_match(section);
            let is_library =
                *section == "libs" || base.starts_with("lib") || base.starts_with("gir1.2-");
            let kind = if is_application {
                PackageKind::Application
            } else if is_library {
                PackageKind::Library
            } else {
                PackageKind::System
            };
            let is_essential = essential.trim().eq_ignore_ascii_case("yes");
            let desktop = dpkg_meta.desktop_metadata.get(base);
            let display_name = desktop
                .filter(|metadata| !metadata.no_display)
                .and_then(|metadata| metadata.display_name.clone())
                .filter(|name| !name.is_empty())
                .unwrap_or_else(|| {
                    if summary.is_empty() {
                        (*name).to_string()
                    } else {
                        (*summary).to_string()
                    }
                });
            let description = if summary.is_empty() {
                desktop
                    .and_then(|metadata| metadata.comment.clone())
                    .unwrap_or_else(|| "Keine Beschreibung verfügbar.".to_string())
            } else {
                (*summary).to_string()
            };

            packages.push(InstalledPackage {
                id: format!("apt:{name}"),
                source: PackageSource::Apt,
                name: (*name).to_string(),
                display_name,
                description,
                version: if version.is_empty() {
                    "—".to_string()
                } else {
                    (*version).to_string()
                },
                architecture: if architecture.is_empty() {
                    "—".to_string()
                } else {
                    (*architecture).to_string()
                },
                size_bytes: installed_size
                    .trim()
                    .parse::<u64>()
                    .unwrap_or(0)
                    .saturating_mul(1024),
                section: if section.is_empty() {
                    "—".to_string()
                } else {
                    (*section).to_string()
                },
                homepage: (*homepage).to_string(),
                kind,
                is_mint_standard: is_mint_standard_package(name, PackageSource::Apt),
                is_manual: manual.contains(*name) || manual.contains(base),
                is_essential,
                is_protected: is_protected_package(
                    name,
                    PackageSource::Apt,
                    is_essential,
                    Some(priority),
                ),
                icon_path: desktop.and_then(|metadata| metadata.icon_path.clone()),
                installed_at: dpkg_meta.installed_at.get(base).cloned(),
            });
        }

        packages.sort_by(|first, second| {
            first
                .display_name
                .to_lowercase()
                .cmp(&second.display_name.to_lowercase())
        });
        Ok(packages)
    }

    async fn load_dpkg_metadata(&self) -> DpkgMetadata {
        let mut applications = HashSet::new();
        let mut desktop_metadata = HashMap::new();
        let mut installed_at = HashMap::new();
        let mut desktop_paths_by_base: HashMap<String, Vec<PathBuf>> = HashMap::new();

        let Ok(mut entries) = tokio::fs::read_dir("/var/lib/dpkg/info").await else {
            return DpkgMetadata {
                applications,
                desktop_metadata,
                installed_at,
            };
        };
        let mut list_files = Vec::new();
        while let Ok(Some(entry)) = entries.next_entry().await {
            if entry.file_name().to_string_lossy().ends_with(".list") {
                list_files.push(entry.path());
            }
        }

        let measured = map_concurrent(list_files, 32, |full_path| async move {
            let base = full_path
                .file_name()
                .and_then(|name| name.to_str())
                .map(|name| base_package_name(&name[..name.len().saturating_sub(5)]).to_string())
                .unwrap_or_default();
            let content = tokio::fs::read_to_string(&full_path).await.ok()?;
            let modified = tokio::fs::metadata(&full_path)
                .await
                .ok()?
                .modified()
                .ok()?;
            let iso = chrono::DateTime::<chrono::Utc>::from(modified).to_rfc3339();
            let desktop_lines: Vec<PathBuf> = content
                .lines()
                .map(str::trim)
                .filter(|line| line.starts_with('/') && line.ends_with(".desktop"))
                .map(PathBuf::from)
                .collect();
            Some((base, iso, desktop_lines))
        })
        .await;

        for (base, iso, desktop_lines) in measured.into_iter().flatten() {
            if installed_at
                .get(&base)
                .is_none_or(|previous| previous < &iso)
            {
                installed_at.insert(base.clone(), iso);
            }
            if !desktop_lines.is_empty() {
                applications.insert(base.clone());
                desktop_paths_by_base
                    .entry(base)
                    .or_default()
                    .extend(desktop_lines);
            }
        }

        let metadata: Vec<(String, Option<DesktopAppMetadata>)> = map_concurrent(
            desktop_paths_by_base.into_iter().collect(),
            16,
            |(base, paths)| async move {
                let metadata = self.desktop.resolve_apt_desktop_metadata(&paths).await;
                (base, metadata)
            },
        )
        .await;
        for (base, metadata) in metadata {
            if let Some(metadata) = metadata {
                desktop_metadata.insert(base, metadata);
            }
        }

        DpkgMetadata {
            applications,
            desktop_metadata,
            installed_at,
        }
    }

    async fn list_flatpak_packages(&self) -> Result<Vec<InstalledPackage>> {
        let result = run_successful(
            Path::new("/usr/bin/flatpak"),
            &[
                "list".to_string(),
                "--app".to_string(),
                "--columns=application,name,version,arch,size,installation,description:full"
                    .to_string(),
            ],
            CommandOptions::default(),
        )
        .await?;
        let mut packages = parse_flatpak_list_output(&result.stdout);
        let metadata = map_concurrent(packages.clone(), 16, |package| async move {
            let metadata = self
                .desktop
                .resolve_flatpak_desktop_metadata(&package.name)
                .await;
            (package.id, metadata)
        })
        .await;
        for (id, metadata) in metadata {
            let Some(package) = packages.iter_mut().find(|package| package.id == id) else {
                continue;
            };
            if let Some(metadata) = metadata {
                if let Some(icon_path) = metadata.icon_path {
                    package.icon_path = Some(icon_path);
                }
                if !metadata.no_display
                    && let Some(display_name) = metadata.display_name
                    && package.display_name == package.name
                {
                    package.display_name = display_name;
                }
            }
        }
        packages.sort_by(|first, second| {
            first
                .display_name
                .to_lowercase()
                .cmp(&second.display_name.to_lowercase())
        });
        Ok(packages)
    }

    async fn list_snap_packages(&self) -> Result<Vec<InstalledPackage>> {
        let result = run_successful(
            Path::new("/usr/bin/snap"),
            &["list".to_string()],
            CommandOptions::default(),
        )
        .await?;
        let parsed = parse_snap_list_output(&result.stdout);
        let (sizes, metadata_list) = tokio::join!(
            map_concurrent(parsed.clone(), 16, |entry| async move {
                snap_file_size(&entry.name, &entry.rev).await
            }),
            map_concurrent(parsed.clone(), 16, |entry| async move {
                let metadata = self
                    .desktop
                    .resolve_snap_desktop_metadata(&entry.name)
                    .await;
                (entry.name, metadata)
            })
        );
        let metadata_by_name: HashMap<String, DesktopAppMetadata> = metadata_list
            .into_iter()
            .filter_map(|(name, metadata)| metadata.map(|metadata| (name, metadata)))
            .collect();

        let mut packages: Vec<InstalledPackage> = parsed
            .into_iter()
            .enumerate()
            .map(|(index, entry)| {
                let desktop = metadata_by_name.get(&entry.name);
                InstalledPackage {
                    id: format!("snap:{}", entry.name),
                    source: PackageSource::Snap,
                    name: entry.name.clone(),
                    display_name: desktop
                        .filter(|metadata| !metadata.no_display)
                        .and_then(|metadata| metadata.display_name.clone())
                        .unwrap_or_else(|| entry.name.clone()),
                    description: desktop
                        .and_then(|metadata| metadata.comment.clone())
                        .unwrap_or_else(|| format!("{} · {}", entry.publisher, entry.tracking)),
                    version: if entry.version.is_empty() {
                        "—".to_string()
                    } else {
                        entry.version
                    },
                    architecture: "—".to_string(),
                    size_bytes: sizes.get(index).copied().unwrap_or(0),
                    section: "Snap".to_string(),
                    homepage: String::new(),
                    kind: if is_snap_runtime(&entry.name) {
                        PackageKind::System
                    } else {
                        PackageKind::Application
                    },
                    is_mint_standard: false,
                    is_manual: true,
                    is_essential: false,
                    is_protected: is_protected_package(
                        &entry.name,
                        PackageSource::Snap,
                        false,
                        None,
                    ),
                    icon_path: desktop.and_then(|metadata| metadata.icon_path.clone()),
                    installed_at: None,
                }
            })
            .collect();
        packages.sort_by(|first, second| {
            first
                .display_name
                .to_lowercase()
                .cmp(&second.display_name.to_lowercase())
        });
        Ok(packages)
    }
}

struct DpkgMetadata {
    applications: HashSet<String>,
    desktop_metadata: HashMap<String, DesktopAppMetadata>,
    installed_at: HashMap<String, String>,
}

#[derive(Clone, Debug)]
pub struct ParsedSnapEntry {
    pub name: String,
    pub version: String,
    pub rev: String,
    pub tracking: String,
    pub publisher: String,
}

static APPLICATION_SECTIONS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(games|graphics|mail|sound|video|web)$").expect("Sektionsregex muss gültig sein")
});
static SIZE_PATTERN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^([\d.]+)\s*(B|BYTES|KB|MB|GB|TB|KiB|MiB|GiB|TiB)?$")
        .expect("Größenregex muss gültig sein")
});
static SNAP_LIST_PATTERN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(\S+)\s+(\S+)\s+(\d+)\s+(\S+)\s+(\S+)(?:\s+.*)?$")
        .expect("Snap-Listenregex muss gültig sein")
});
static SNAP_RUNTIME_PATTERN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(core|core\d+|bare|snapd|gnome-\d+-\d+|kde-frameworks-\d+)$")
        .expect("Snap-Laufzeitregex muss gültig sein")
});

pub fn parse_size(value: &str) -> u64 {
    let normalized = value.trim().replace('\u{00a0}', " ").replace(',', ".");
    let Some(captures) = SIZE_PATTERN.captures(&normalized) else {
        return 0;
    };
    let Ok(amount) = captures[1].parse::<f64>() else {
        return 0;
    };
    let unit = captures
        .get(2)
        .map(|value| value.as_str().to_ascii_uppercase());
    let factor = match unit.as_deref() {
        Some("BYTES") => 1.0,
        Some("KB") => 1_000.0,
        Some("MB") => 1_000_000.0,
        Some("GB") => 1_000_000_000.0,
        Some("TB") => 1_000_000_000_000.0,
        Some("KIB") => 1024.0,
        Some("MIB") => 1024.0 * 1024.0,
        Some("GIB") => 1024.0 * 1024.0 * 1024.0,
        Some("TIB") => 1024.0 * 1024.0 * 1024.0 * 1024.0,
        _ => 1.0,
    };
    (amount * factor).round().max(0.0) as u64
}

pub fn parse_flatpak_list_output(output: &str) -> Vec<InstalledPackage> {
    let mut packages = Vec::new();
    for line in output.lines() {
        if line.trim().is_empty() {
            continue;
        }
        let fields: Vec<&str> = line.splitn(7, '\t').collect();
        if fields.len() < 6 {
            continue;
        }
        let name = fields[0].trim();
        if name.is_empty() {
            continue;
        }
        let installation = fields
            .get(5)
            .map(|value| value.trim())
            .filter(|value| !value.is_empty())
            .unwrap_or("System");
        let description = fields
            .get(6)
            .map(|value| value.trim())
            .filter(|value| !value.is_empty());
        packages.push(InstalledPackage {
            id: format!("flatpak:{name}"),
            source: PackageSource::Flatpak,
            name: name.to_string(),
            display_name: fields
                .get(1)
                .map(|value| value.trim())
                .filter(|value| !value.is_empty())
                .unwrap_or(name)
                .to_string(),
            description: description
                .map(str::to_string)
                .unwrap_or_else(|| format!("Flatpak-Anwendung aus {installation}")),
            version: fields
                .get(2)
                .map(|value| value.trim())
                .filter(|value| !value.is_empty())
                .unwrap_or("—")
                .to_string(),
            architecture: fields
                .get(3)
                .map(|value| value.trim())
                .filter(|value| !value.is_empty())
                .unwrap_or("—")
                .to_string(),
            size_bytes: parse_size(fields.get(4).copied().unwrap_or("")),
            section: "Flatpak".to_string(),
            homepage: String::new(),
            kind: PackageKind::Application,
            is_mint_standard: false,
            is_manual: true,
            is_essential: false,
            is_protected: is_protected_package(name, PackageSource::Flatpak, false, None),
            icon_path: None,
            installed_at: None,
        });
    }
    packages.sort_by(|first, second| {
        first
            .display_name
            .to_lowercase()
            .cmp(&second.display_name.to_lowercase())
    });
    packages
}

pub fn parse_snap_list_output(output: &str) -> Vec<ParsedSnapEntry> {
    let mut entries = Vec::new();
    for line in output.lines().skip(1) {
        let Some(captures) = SNAP_LIST_PATTERN.captures(line) else {
            continue;
        };
        entries.push(ParsedSnapEntry {
            name: captures[1].to_string(),
            version: captures[2].to_string(),
            rev: captures[3].to_string(),
            tracking: captures[4].to_string(),
            publisher: captures[5].to_string(),
        });
    }
    entries
}

async fn snap_file_size(name: &str, rev: &str) -> u64 {
    if !validate_package_name(PackageSource::Snap, name)
        || !rev.bytes().all(|byte| byte.is_ascii_digit())
    {
        return 0;
    }
    let path = PathBuf::from("/var/lib/snapd/snaps").join(format!("{name}_{rev}.snap"));
    tokio::fs::metadata(path)
        .await
        .ok()
        .filter(|metadata| metadata.is_file())
        .map(|metadata| metadata.len())
        .unwrap_or(0)
}

fn is_snap_runtime(name: &str) -> bool {
    SNAP_RUNTIME_PATTERN.is_match(name)
}

pub async fn get_apt_cache_info() -> AptCacheInfo {
    let Ok(mut entries) = tokio::fs::read_dir("/var/cache/apt/archives").await else {
        return AptCacheInfo::default();
    };
    let mut deb_files = Vec::new();
    while let Ok(Some(entry)) = entries.next_entry().await {
        if entry.file_name().to_string_lossy().ends_with(".deb") {
            deb_files.push(entry.path());
        }
    }
    let sizes = map_concurrent(deb_files, 16, |path| async move {
        tokio::fs::metadata(path)
            .await
            .ok()
            .filter(|metadata| metadata.is_file())
            .map(|metadata| metadata.len())
            .unwrap_or(0)
    })
    .await;
    AptCacheInfo {
        file_count: sizes.len() as u64,
        size_bytes: sizes.into_iter().sum(),
    }
}

pub fn parse_apt_removal_simulation(output: &str) -> Vec<String> {
    let mut removed = HashSet::new();
    for line in output.lines() {
        let mut fields = line.split_whitespace();
        let action = fields.next();
        if matches!(action, Some("Remv" | "Purg"))
            && let Some(name) = fields.next()
        {
            removed.insert(name.to_string());
        }
    }
    let mut removed: Vec<String> = removed.into_iter().collect();
    removed.sort();
    removed
}

pub async fn run_preview_simulation(names: &[String]) -> Result<Vec<String>> {
    let result = run_successful(
        Path::new("/usr/bin/apt-get"),
        &apt_simulation_args(names),
        CommandOptions::default().with_max_buffer(16 * 1024 * 1024),
    )
    .await?;
    Ok(parse_apt_removal_simulation(&result.stdout))
}

pub fn apt_simulation_args(names: &[String]) -> Vec<String> {
    let mut args = vec!["-s".to_string()];
    args.extend(apt_purge_args(names));
    args
}

pub fn apt_purge_args(names: &[String]) -> Vec<String> {
    let mut args = vec!["--auto-remove".to_string(), "purge".to_string()];
    args.extend(names.iter().cloned());
    args
}

pub async fn execute_apt_clean(on_log: Option<OutputCallback>) -> Result<()> {
    if !command_exists("/usr/bin/apt-get").await {
        return Err(crate::Error::message(
            "APT ist für die Cache-Bereinigung nicht verfügbar.",
        ));
    }
    let mut options = CommandOptions::default().with_timeout(Duration::from_secs(5 * 60));
    if let Some(callback) = on_log {
        options = options
            .on_stdout({
                let callback = callback.clone();
                move |chunk| callback(chunk.clone())
            })
            .on_stderr(move |chunk| callback(chunk.clone()));
    }
    let result = run_successful(
        Path::new("/usr/bin/pkexec"),
        &[
            "/usr/bin/env".to_string(),
            "DEBIAN_FRONTEND=noninteractive".to_string(),
            "/usr/bin/apt-get".to_string(),
            "clean".to_string(),
        ],
        options,
    )
    .await;
    if let Err(error) = result {
        if crate::command::is_pkexec_cancelled(&error) {
            return Err(crate::Error::message(
                "Die Administratoranfrage wurde abgebrochen.",
            ));
        }
        return Err(error);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_sizes() {
        assert_eq!(parse_size("1,5 GiB"), 1_610_612_736);
        assert_eq!(parse_size("512 MB"), 512_000_000);
        assert_eq!(parse_size("2 KiB"), 2048);
        assert_eq!(parse_size("unbekannt"), 0);
    }

    #[test]
    fn parses_flatpak_rows() {
        let packages = parse_flatpak_list_output(
            "org.example.App\tExample App\t1.2.3\tx86_64\t1,5 GiB\tSystem\tA useful app\n",
        );
        assert_eq!(packages.len(), 1);
        assert_eq!(packages[0].id, "flatpak:org.example.App");
        assert_eq!(packages[0].display_name, "Example App");
        assert_eq!(packages[0].size_bytes, 1_610_612_736);
    }

    #[test]
    fn parses_snap_rows() {
        let entries = parse_snap_list_output(
            "Name Version Rev Tracking Publisher Notes\nfirefox 140.0 1234 latest/stable mozilla✓ -\n",
        );
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].name, "firefox");
        assert_eq!(entries[0].rev, "1234");
    }

    #[test]
    fn parses_apt_simulation() {
        let removed = parse_apt_removal_simulation(
            "Remv old-package [1.0]\nPurg other-package [2.0]\nRemv old-package [1.0]\n",
        );
        assert_eq!(removed, vec!["old-package", "other-package"]);
    }
}
