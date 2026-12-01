use crate::{
    Result,
    command::{CommandOptions, command_exists, run_successful},
    models::{
        LocalApp, LocalAppListResult, LocalAppRemovalResult, LocalInstallPreview,
        LocalInstallProgress, LocalInstallResult, OperationState,
    },
    system::utc_now,
};
use regex::Regex;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{
        Arc, LazyLock,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::{
    fs::File,
    io::{AsyncReadExt, AsyncWriteExt},
    sync::Mutex,
};
use unicode_normalization::{UnicodeNormalization, char::is_combining_mark};
use walkdir::WalkDir;

const MAX_ARCHIVE_BYTES: u64 = 512 * 1024 * 1024;
const MAX_UNPACKED_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const MAX_ENTRIES: usize = 50_000;
const PREVIEW_TTL: Duration = Duration::from_secs(10 * 60);

pub type LocalProgressEmitter = Arc<dyn Fn(LocalInstallProgress) + Send + Sync + 'static>;

static LOCAL_ID: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^local-[a-f0-9]{16}$").expect("Lokale-App-ID-Regex muss gültig sein")
});
static ARCHIVE_PATTERN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\.(tar\.gz|tgz|tar\.xz|txz|tar\.zst|tzst)$")
        .expect("Archiv-Regex muss gültig sein")
});
static TAR_LISTING: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"^([-bcdlpsh])[rwxStTs-]{9}\s+\d+/\d+\s+(\d+)\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}\s+(.*)$",
    )
    .expect("Tar-Listenregex muss gültig sein")
});
static WINDOWS_DRIVE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z]:").expect("Laufwerksregex muss gültig sein"));
static INSTALL_SCRIPT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(install|setup)\.sh$").expect("Installationsskript-Regex muss gültig sein")
});

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TarEntryType {
    File,
    Directory,
}

#[derive(Clone, Debug)]
pub struct TarEntry {
    pub path: PathBuf,
    pub entry_type: TarEntryType,
    pub size_bytes: u64,
    pub executable: bool,
}

#[derive(Default)]
struct InstallState {
    staging: Option<PathBuf>,
    installed_target: bool,
    wrote_desktop: bool,
    wrote_manifest: bool,
}

#[derive(Clone)]
struct CachedPreview {
    id: String,
    name: String,
    archive_path: PathBuf,
    archive_name: String,
    sha256: String,
    strip_components: usize,
    entrypoint_relative: PathBuf,
    icon_relative: Option<PathBuf>,
    target_dir: PathBuf,
    desktop_entry: PathBuf,
    manifest_path: PathBuf,
    file_count: u64,
    total_bytes: u64,
    staged_dir: Option<PathBuf>,
    expires_at: Instant,
}

#[derive(Clone, Debug)]
struct ManagedPaths {
    root: PathBuf,
    applications: PathBuf,
    manifests: PathBuf,
}

impl ManagedPaths {
    fn resolve() -> Result<Self> {
        let home = std::env::var_os("DEEP_UNINSTALLER_LOCAL_HOME")
            .map(PathBuf::from)
            .or_else(dirs::home_dir)
            .ok_or_else(|| {
                crate::Error::message("Das Home-Verzeichnis konnte nicht bestimmt werden.")
            })?;
        if !home.is_absolute() {
            return Err(crate::Error::message(
                "Der lokale Installationsbereich ist ungültig.",
            ));
        }
        Ok(Self {
            root: home.join(".local/opt/deep-uninstaller-apps"),
            applications: home.join(".local/share/applications"),
            manifests: home.join(".local/state/deep-uninstaller/local-apps"),
        })
    }
}

#[derive(Default)]
pub struct LocalInstallerService {
    preview_cache: Mutex<HashMap<String, CachedPreview>>,
    operation_in_progress: AtomicBool,
}

impl LocalInstallerService {
    pub fn is_in_progress(&self) -> bool {
        self.operation_in_progress.load(Ordering::Acquire)
    }

    pub fn cleanup_staging_sync(&self) {
        if let Ok(mut cache) = self.preview_cache.try_lock() {
            for (_, preview) in cache.drain() {
                if let Some(path) = preview.staged_dir {
                    let _ = std::fs::remove_dir_all(path);
                }
            }
        }
    }

    pub async fn preview(&self, archive_path: &Path) -> Result<LocalInstallPreview> {
        if !archive_path.is_absolute() {
            return Err(crate::Error::validation(
                "Bitte wähle ein lokales Archiv (.tar.gz, .tar.xz oder .tar.zst) aus.",
            ));
        }
        if !is_supported_archive(archive_path) {
            return Err(crate::Error::validation(
                "Diese Version unterstützt tar.gz-, tar.xz- und tar.zst-Archive.",
            ));
        }
        let archive_stat = tokio::fs::metadata(archive_path).await?;
        if !archive_stat.is_file() {
            return Err(crate::Error::validation(
                "Der ausgewählte Pfad ist keine Datei.",
            ));
        }
        if archive_stat.len() > MAX_ARCHIVE_BYTES {
            return Err(crate::Error::validation(
                "Das Archiv ist größer als 512 MiB.",
            ));
        }
        assert_decompressor_available(archive_path).await?;

        let archive = archive_path.to_string_lossy().into_owned();
        let listing = run_successful(
            "/usr/bin/tar",
            &[
                "-tvaf".to_string(),
                archive,
                "--numeric-owner".to_string(),
                "--quoting-style=escape".to_string(),
            ],
            CommandOptions::default()
                .with_timeout(Duration::from_secs(2 * 60))
                .with_max_buffer(32 * 1024 * 1024),
        )
        .await?;
        let entries = parse_tar_listing(&listing.stdout)?;
        let total_bytes = entries.iter().map(|entry| entry.size_bytes).sum::<u64>();
        if total_bytes > MAX_UNPACKED_BYTES {
            return Err(crate::Error::validation(
                "Das entpackte Archiv ist größer als 2 GiB.",
            ));
        }
        let strip_components = strip_root(&entries);
        let sha256 = hash_file(archive_path).await?;
        let id = format!("local-{}", &sha256[..16]);
        let initial_name = archive_display_name(archive_path);
        let slug = slugify(&initial_name);
        let inspected = inspect_archive(archive_path, &entries, strip_components, &slug).await?;
        let final_slug = slugify(&inspected.name);
        let paths = ManagedPaths::resolve()?;
        let suffix = sha256[..8].to_string();
        let file_count = entries
            .iter()
            .filter(|entry| {
                entry.entry_type == TarEntryType::File
                    && !relative_entry_path(entry, strip_components)
                        .as_os_str()
                        .is_empty()
            })
            .count() as u64;
        let preview = LocalInstallPreview {
            id: id.clone(),
            name: inspected.name,
            archive_path: archive_path.to_path_buf(),
            archive_name: archive_path
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned(),
            sha256,
            file_count,
            total_bytes,
            entrypoint_relative: inspected.entrypoint_relative.clone().unwrap_or_default(),
            target_dir: paths.root.join(format!("{final_slug}-{suffix}")),
            desktop_entry: paths
                .applications
                .join(format!("deep-uninstaller-{final_slug}-{suffix}.desktop")),
            manifest_path: paths.manifests.join(format!("{id}.json")),
            icon_relative: inspected.icon_relative.clone(),
            warnings: inspected.warnings,
            blocked: inspected.block_reason.is_some(),
            block_reason: inspected.block_reason,
        };

        let mut stale = Vec::new();
        {
            let mut cache = self.preview_cache.lock().await;
            cache.retain(|cached_id, cached| {
                let keep = cached.expires_at > Instant::now() && cached_id != &id;
                if !keep && let Some(path) = cached.staged_dir.clone() {
                    stale.push(path);
                }
                keep
            });
            if let Some(entrypoint) = inspected.entrypoint_relative {
                cache.insert(
                    id.clone(),
                    CachedPreview {
                        id,
                        name: preview.name.clone(),
                        archive_path: preview.archive_path.clone(),
                        archive_name: preview.archive_name.clone(),
                        sha256: preview.sha256.clone(),
                        strip_components,
                        entrypoint_relative: entrypoint,
                        icon_relative: preview.icon_relative.clone(),
                        target_dir: preview.target_dir.clone(),
                        desktop_entry: preview.desktop_entry.clone(),
                        manifest_path: preview.manifest_path.clone(),
                        file_count,
                        total_bytes,
                        staged_dir: inspected.staged_dir,
                        expires_at: Instant::now() + PREVIEW_TTL,
                    },
                );
            }
        }
        for path in stale {
            let _ = tokio::fs::remove_dir_all(path).await;
        }
        Ok(preview)
    }

    pub async fn install(
        &self,
        preview_id: &str,
        emitter: LocalProgressEmitter,
    ) -> Result<LocalInstallResult> {
        if self.operation_in_progress.swap(true, Ordering::AcqRel) {
            return Err(crate::Error::message(
                "Es läuft bereits eine lokale Installation.",
            ));
        }
        let result = self.install_inner(preview_id, emitter).await;
        self.operation_in_progress.store(false, Ordering::Release);
        result
    }

    async fn install_inner(
        &self,
        preview_id: &str,
        emitter: LocalProgressEmitter,
    ) -> Result<LocalInstallResult> {
        if !LOCAL_ID.is_match(preview_id) {
            return Err(crate::Error::validation("Ungültige Installationsvorschau."));
        }
        let cached = {
            let mut cache = self.preview_cache.lock().await;
            let preview = cache.get(preview_id).cloned().ok_or_else(|| {
                crate::Error::message(
                    "Die Installationsvorschau ist abgelaufen. Bitte das Archiv erneut auswählen.",
                )
            })?;
            if preview.expires_at <= Instant::now() {
                cache.remove(preview_id);
                return Err(crate::Error::message(
                    "Die Installationsvorschau ist abgelaufen. Bitte das Archiv erneut auswählen.",
                ));
            }
            preview
        };
        let paths = ManagedPaths::resolve()?;
        let mut install_state = InstallState::default();
        let result = self
            .install_cached(&cached, &paths, &emitter, &mut install_state)
            .await;
        if result.is_err() {
            if install_state.wrote_manifest {
                let _ = tokio::fs::remove_file(&cached.manifest_path).await;
            }
            if install_state.wrote_desktop {
                let _ = tokio::fs::remove_file(&cached.desktop_entry).await;
            }
            if install_state.installed_target {
                let _ = tokio::fs::remove_dir_all(&cached.target_dir).await;
            }
            emitter(LocalInstallProgress {
                state: OperationState::Error,
                message: result
                    .as_ref()
                    .err()
                    .map(ToString::to_string)
                    .unwrap_or_default(),
                progress: None,
            });
        }
        if let Some(path) = install_state.staging {
            let _ = tokio::fs::remove_dir_all(path).await;
        }
        self.preview_cache.lock().await.remove(preview_id);
        result
    }

    async fn install_cached(
        &self,
        cached: &CachedPreview,
        paths: &ManagedPaths,
        emitter: &LocalProgressEmitter,
        state: &mut InstallState,
    ) -> Result<LocalInstallResult> {
        emitter(LocalInstallProgress {
            state: OperationState::Running,
            message: "Archiv wird erneut geprüft …".to_string(),
            progress: Some(10),
        });
        if hash_file(&cached.archive_path).await? != cached.sha256 {
            return Err(crate::Error::message(
                "Das Archiv wurde seit der Vorschau verändert. Bitte erneut auswählen.",
            ));
        }
        if path_exists(&cached.target_dir).await || path_exists(&cached.desktop_entry).await {
            return Err(crate::Error::message(
                "Diese portable App ist bereits installiert.",
            ));
        }

        tokio::fs::create_dir_all(&paths.root).await?;
        tokio::fs::create_dir_all(&paths.applications).await?;
        tokio::fs::create_dir_all(&paths.manifests).await?;

        if let Some(staged_dir) = &cached.staged_dir
            && path_exists(staged_dir).await
        {
            emitter(LocalInstallProgress {
                state: OperationState::Running,
                message: "Geprüfte Dateien werden übernommen …".to_string(),
                progress: Some(45),
            });
            assert_no_links(staged_dir).await?;
            if !read_signature(&staged_dir.join(&cached.entrypoint_relative))
                .await?
                .elf
            {
                return Err(crate::Error::message(
                    "Der erkannte Startpunkt ist kein ausführbares Linux-Programm.",
                ));
            }
            match tokio::fs::rename(staged_dir, &cached.target_dir).await {
                Ok(()) => {
                    state.installed_target = true;
                }
                Err(error) if error.raw_os_error() == Some(18) => {
                    let temp = tempfile::Builder::new()
                        .prefix(".staging-")
                        .tempdir_in(&paths.root)?;
                    let temp_path = temp.path().to_path_buf();
                    copy_tree(staged_dir, &temp_path).await?;
                    assert_no_links(&temp_path).await?;
                    emitter(LocalInstallProgress {
                        state: OperationState::Running,
                        message: "Portable App wird installiert …".to_string(),
                        progress: Some(70),
                    });
                    tokio::fs::rename(&temp_path, &cached.target_dir).await?;
                    state.staging = None;
                    state.installed_target = true;
                }
                Err(error) => return Err(error.into()),
            }
        }

        if !state.installed_target {
            let temp = tempfile::Builder::new()
                .prefix(".staging-")
                .tempdir_in(&paths.root)?;
            let temp_path = temp.path().to_path_buf();
            state.staging = Some(temp_path.clone());
            emitter(LocalInstallProgress {
                state: OperationState::Running,
                message: "Dateien werden sicher entpackt …".to_string(),
                progress: Some(35),
            });
            extract_archive(&cached.archive_path, &temp_path, cached.strip_components).await?;
            assert_no_links(&temp_path).await?;
            if !read_signature(&temp_path.join(&cached.entrypoint_relative))
                .await?
                .elf
            {
                return Err(crate::Error::message(
                    "Der erkannte Startpunkt ist kein ausführbares Linux-Programm.",
                ));
            }
            emitter(LocalInstallProgress {
                state: OperationState::Running,
                message: "Portable App wird installiert …".to_string(),
                progress: Some(65),
            });
            tokio::fs::rename(&temp_path, &cached.target_dir).await?;
            state.staging = None;
            state.installed_target = true;
        }

        let entrypoint = cached.target_dir.join(&cached.entrypoint_relative);
        let icon = cached
            .icon_relative
            .as_ref()
            .map(|path| cached.target_dir.join(path));
        let desktop_content = [
            "[Desktop Entry]".to_string(),
            "Type=Application".to_string(),
            format!("Name={}", desktop_value(&cached.name)),
            "Comment=Portable Installation mit Deep Uninstaller".to_string(),
            format!("Exec={}", desktop_exec(&entrypoint.to_string_lossy())),
        ]
        .into_iter()
        .chain(icon.map(|path| format!("Icon={}", desktop_value(&path.to_string_lossy()))))
        .chain([
            "Terminal=false".to_string(),
            "Categories=Utility;".to_string(),
            "StartupNotify=true".to_string(),
            String::new(),
        ])
        .collect::<Vec<_>>()
        .join("\n");
        write_atomic(&cached.desktop_entry, &desktop_content).await?;
        state.wrote_desktop = true;

        let app = LocalApp {
            id: cached.id.clone(),
            name: cached.name.clone(),
            installed_at: utc_now(),
            target_dir: cached.target_dir.clone(),
            desktop_entry: Some(cached.desktop_entry.clone()),
            entrypoint,
            source_archive: cached.archive_name.clone(),
            sha256: cached.sha256.clone(),
            file_count: cached.file_count,
            total_bytes: cached.total_bytes,
            available: true,
        };
        write_atomic(
            &cached.manifest_path,
            &format!("{}\n", serde_json::to_string_pretty(&app)?),
        )
        .await?;
        state.wrote_manifest = true;
        refresh_desktop_database(&paths.applications).await;
        emitter(LocalInstallProgress {
            state: OperationState::Success,
            message: format!("{} wurde installiert.", cached.name),
            progress: Some(100),
        });
        Ok(LocalInstallResult {
            app,
            message: "Portable App installiert.".to_string(),
        })
    }

    pub async fn list(&self) -> Result<LocalAppListResult> {
        let paths = ManagedPaths::resolve()?;
        let Ok(mut directory) = tokio::fs::read_dir(&paths.manifests).await else {
            return Ok(LocalAppListResult { apps: Vec::new() });
        };
        let mut apps = Vec::new();
        while let Ok(Some(entry)) = directory.next_entry().await {
            let path = entry.path();
            if !path.to_string_lossy().ends_with(".json") {
                continue;
            }
            let id = path
                .file_stem()
                .and_then(|stem| stem.to_str())
                .unwrap_or("");
            if !LOCAL_ID.is_match(id) {
                continue;
            }
            let Ok(content) = tokio::fs::read_to_string(&path).await else {
                continue;
            };
            let Ok(mut app) = validate_manifest(&content, id, &paths) else {
                continue;
            };
            app.available = path_exists(&app.target_dir).await;
            apps.push(app);
        }
        apps.sort_by_key(|first| first.name.to_lowercase());
        Ok(LocalAppListResult { apps })
    }

    pub async fn resolve_folder(&self, id: &str) -> Result<PathBuf> {
        if !LOCAL_ID.is_match(id) {
            return Err(crate::Error::validation("Ungültige lokale App-Kennung."));
        }
        let paths = ManagedPaths::resolve()?;
        let manifest_path = paths.manifests.join(format!("{id}.json"));
        let app = validate_manifest(&tokio::fs::read_to_string(manifest_path).await?, id, &paths)?;
        let metadata = tokio::fs::symlink_metadata(&app.target_dir).await?;
        if !metadata.is_dir() || metadata.file_type().is_symlink() {
            return Err(crate::Error::message(
                "Der Programmordner existiert nicht mehr.",
            ));
        }
        Ok(app.target_dir)
    }

    pub async fn remove(&self, id: &str) -> Result<LocalAppRemovalResult> {
        if !LOCAL_ID.is_match(id) {
            return Err(crate::Error::validation("Ungültige lokale App-Kennung."));
        }
        let paths = ManagedPaths::resolve()?;
        let manifest_path = paths.manifests.join(format!("{id}.json"));
        let app = validate_manifest(
            &tokio::fs::read_to_string(&manifest_path).await?,
            id,
            &paths,
        )?;
        tokio::fs::remove_dir_all(&app.target_dir).await?;
        if let Some(desktop_entry) = app.desktop_entry {
            let _ = tokio::fs::remove_file(desktop_entry).await;
        }
        tokio::fs::remove_file(manifest_path).await?;
        refresh_desktop_database(&paths.applications).await;
        Ok(LocalAppRemovalResult {
            id: app.id,
            name: app.name,
            freed_bytes: app.total_bytes,
        })
    }
}

struct InspectedArchive {
    name: String,
    entrypoint_relative: Option<PathBuf>,
    icon_relative: Option<PathBuf>,
    warnings: Vec<String>,
    block_reason: Option<String>,
    staged_dir: Option<PathBuf>,
}

async fn inspect_archive(
    archive_path: &Path,
    entries: &[TarEntry],
    strip_components: usize,
    slug: &str,
) -> Result<InspectedArchive> {
    let preview_root = tempfile::Builder::new()
        .prefix("deep-local-preview-")
        .tempdir()?;
    let preview_path = preview_root.path().to_path_buf();
    let mut warnings = Vec::new();
    extract_archive(archive_path, &preview_path, strip_components).await?;
    assert_no_links(&preview_path).await?;

    let relative_entries = entries
        .iter()
        .map(|entry| (entry, relative_entry_path(entry, strip_components)))
        .filter(|(_, path)| !path.as_os_str().is_empty())
        .collect::<Vec<_>>();
    let files = relative_entries
        .iter()
        .filter(|(entry, _)| entry.entry_type == TarEntryType::File)
        .map(|(_, path)| path.clone())
        .collect::<Vec<_>>();
    let file_paths: std::collections::HashSet<PathBuf> = files.iter().cloned().collect();
    let desktop_files = files
        .iter()
        .filter(|path| path.to_string_lossy().to_lowercase().ends_with(".desktop"))
        .cloned()
        .collect::<Vec<_>>();
    let mut name = archive_display_name(archive_path);
    let mut desktop_icon = None;
    let mut candidates = std::collections::HashSet::new();

    for desktop_file in desktop_files {
        match tokio::fs::read_to_string(preview_path.join(&desktop_file)).await {
            Ok(content) => {
                let values = parse_desktop_file(&content);
                if let Some(desktop_name) = values.get("Name[de]").or_else(|| values.get("Name")) {
                    name = desktop_name.clone();
                }
                if let Some(executable) = values
                    .get("Exec")
                    .and_then(|value| desktop_executable(value))
                    && let Some(normalized) = normalize_relative_path(&executable)
                    && file_paths.contains(&normalized)
                {
                    candidates.insert(normalized);
                }
                if let Some(icon) = values
                    .get("Icon")
                    .and_then(|value| normalize_relative_path(value))
                    && file_paths.contains(&icon)
                {
                    desktop_icon = Some(icon);
                }
            }
            Err(_) => warnings.push(
                "Eine .desktop-Datei konnte nicht gelesen werden und wurde ignoriert.".to_string(),
            ),
        }
    }

    for file in &files {
        if file
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.eq_ignore_ascii_case("apprun"))
        {
            candidates.insert(file.clone());
        }
        if let Some(entry) = entries
            .iter()
            .find(|entry| relative_entry_path(entry, strip_components) == *file)
            && entry.executable
        {
            candidates.insert(file.clone());
        }
    }

    let mut sorted_candidates = candidates.into_iter().collect::<Vec<_>>();
    sorted_candidates.sort_by(|first, second| {
        candidate_score(second, slug)
            .cmp(&candidate_score(first, slug))
            .then_with(|| first.cmp(second))
    });
    let mut entrypoint_relative = None;
    let mut script_candidate = false;
    for candidate in sorted_candidates {
        let signature = read_signature(&preview_path.join(&candidate)).await?;
        if signature.elf {
            entrypoint_relative = Some(candidate);
            break;
        }
        if signature.script {
            script_candidate = true;
        }
    }

    if files.iter().any(|path| {
        path.file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| {
                INSTALL_SCRIPT.is_match(name)
                    || matches!(
                        name,
                        "configure" | "make" | "Makefile" | "CMakeLists.txt" | "meson.build"
                    )
            })
    }) {
        warnings.push(
            "Installationsskripte oder Quellcode-Befehle werden nicht automatisch ausgeführt."
                .to_string(),
        );
    }

    let mut icon_relative = desktop_icon;
    if icon_relative.is_none() {
        icon_relative = files
            .iter()
            .find(|path| {
                path.file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(|name| {
                        name.eq_ignore_ascii_case("icon.png")
                            || name.eq_ignore_ascii_case("icon.svg")
                            || name.to_lowercase().ends_with(".png")
                    })
            })
            .cloned();
    }

    let block_reason = if entrypoint_relative.is_none() {
        if script_candidate {
            Some("Das Archiv enthält nur ausführbare Skripte. Diese Version startet keine Skripte automatisch.".to_string())
        } else if files.iter().any(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| {
                    matches!(
                        name,
                        "Makefile" | "configure" | "CMakeLists.txt" | "meson.build"
                    )
                })
        }) {
            Some("Das Archiv sieht nach Quellcode aus. Für diese Version wird ein fertiges ausführbares Programm benötigt.".to_string())
        } else {
            Some("Kein fertiges ausführbares Linux-Programm wurde im Archiv erkannt.".to_string())
        }
    } else {
        None
    };
    let staged_dir = if entrypoint_relative.is_some() {
        Some(preview_root.keep())
    } else {
        None
    };
    Ok(InspectedArchive {
        name,
        entrypoint_relative,
        icon_relative,
        warnings,
        block_reason,
        staged_dir,
    })
}

pub fn is_supported_archive(path: &Path) -> bool {
    ARCHIVE_PATTERN.is_match(&path.to_string_lossy())
}

async fn assert_decompressor_available(archive_path: &Path) -> Result<()> {
    if !command_exists("/usr/bin/tar").await {
        return Err(crate::Error::message("tar ist nicht installiert."));
    }
    let value = archive_path.to_string_lossy().to_lowercase();
    if (value.ends_with(".tar.xz") || value.ends_with(".txz"))
        && !command_exists("/usr/bin/xz").await
    {
        return Err(crate::Error::message(
            "Für .tar.xz-Archive wird xz (/usr/bin/xz) benötigt.",
        ));
    }
    if (value.ends_with(".tar.zst") || value.ends_with(".tzst"))
        && !command_exists("/usr/bin/zstd").await
    {
        return Err(crate::Error::message(
            "Für .tar.zst-Archive wird zstd (/usr/bin/zstd) benötigt.",
        ));
    }
    if (value.ends_with(".tar.gz") || value.ends_with(".tgz"))
        && !command_exists("/usr/bin/gzip").await
    {
        return Err(crate::Error::message(
            "Für .tar.gz-Archive wird gzip (/usr/bin/gzip) benötigt.",
        ));
    }
    Ok(())
}

pub fn parse_tar_listing(output: &str) -> Result<Vec<TarEntry>> {
    let mut entries = Vec::new();
    for line in output.lines() {
        if line.trim().is_empty() {
            continue;
        }
        let captures = TAR_LISTING.captures(line).ok_or_else(|| {
            crate::Error::message(
                "Das Archiv konnte nicht sicher gelesen werden (unbekanntes tar-Format).",
            )
        })?;
        let entry_type = match &captures[1] {
            "-" => TarEntryType::File,
            "d" => TarEntryType::Directory,
            _ => {
                return Err(crate::Error::message(
                    "Das Archiv enthält Symlinks, Hardlinks oder Sonderdateien. Diese werden aus Sicherheitsgründen nicht unterstützt.",
                ));
            }
        };
        let raw_path = captures[3].trim_end_matches('/');
        if raw_path.is_empty()
            || raw_path.contains('\\')
            || raw_path.starts_with('/')
            || WINDOWS_DRIVE.is_match(raw_path)
        {
            return Err(crate::Error::message(
                "Das Archiv enthält einen ungültigen oder absoluten Dateipfad.",
            ));
        }
        let parts = raw_path.split('/').collect::<Vec<_>>();
        if parts.contains(&"..") {
            return Err(crate::Error::message(
                "Das Archiv enthält einen Pfad außerhalb des Zielordners.",
            ));
        }
        let normalized_parts = parts
            .into_iter()
            .filter(|part| !part.is_empty() && *part != ".")
            .collect::<Vec<_>>();
        if normalized_parts.is_empty() {
            continue;
        }
        let size_bytes = captures[2].parse::<u64>().unwrap_or(0);
        entries.push(TarEntry {
            path: PathBuf::from(normalized_parts.join("/")),
            entry_type,
            size_bytes: if entry_type == TarEntryType::Directory {
                0
            } else {
                size_bytes
            },
            executable: line[1..10].contains('x'),
        });
        if entries.len() > MAX_ENTRIES {
            return Err(crate::Error::message(
                "Das Archiv enthält mehr als 50.000 Einträge.",
            ));
        }
    }
    if entries.is_empty() {
        return Err(crate::Error::message("Das Archiv ist leer."));
    }
    Ok(entries)
}

fn strip_root(entries: &[TarEntry]) -> usize {
    let roots = entries
        .iter()
        .filter_map(|entry| entry.path.components().next())
        .collect::<std::collections::HashSet<_>>();
    if roots.len() != 1 {
        return 0;
    }
    let has_nested = entries
        .iter()
        .any(|entry| entry.path.components().count() > 1);
    if has_nested { 1 } else { 0 }
}

fn relative_entry_path(entry: &TarEntry, strip_components: usize) -> PathBuf {
    entry
        .path
        .components()
        .skip(strip_components)
        .map(|component| component.as_os_str())
        .collect()
}

fn normalize_relative_path(path: &str) -> Option<PathBuf> {
    if path.is_empty()
        || path.contains('\\')
        || Path::new(path).is_absolute()
        || WINDOWS_DRIVE.is_match(path)
    {
        return None;
    }
    let parts = path
        .split('/')
        .filter(|part| !part.is_empty() && *part != ".")
        .collect::<Vec<_>>();
    if parts.is_empty() || parts.contains(&"..") {
        return None;
    }
    Some(PathBuf::from(parts.join("/")))
}

fn parse_desktop_file(content: &str) -> HashMap<String, String> {
    let mut values = HashMap::new();
    let mut in_main_section = false;
    for line in content.lines() {
        if line.starts_with('[') {
            in_main_section = line.trim() == "[Desktop Entry]";
            continue;
        }
        if !in_main_section || !line.contains('=') || line.starts_with('#') {
            continue;
        }
        if let Some((key, value)) = line.split_once('=') {
            values.insert(key.trim().to_string(), value.trim().to_string());
        }
    }
    values
}

fn desktop_executable(value: &str) -> Option<String> {
    let tokens = shell_words::split(value).ok()?;
    if tokens.is_empty() {
        return None;
    }
    let mut index = 0;
    if Path::new(&tokens[0])
        .file_name()
        .and_then(|name| name.to_str())
        == Some("env")
    {
        index = 1;
        while index < tokens.len() && tokens[index].contains('=') {
            index += 1;
        }
    }
    tokens.get(index).cloned()
}

async fn read_signature(path: &Path) -> Result<Signature> {
    let mut file = File::open(path).await?;
    let mut buffer = [0_u8; 4];
    let bytes_read = file.read(&mut buffer).await?;
    Ok(Signature {
        elf: bytes_read == 4 && buffer == [0x7f, b'E', b'L', b'F'],
        script: bytes_read >= 2 && buffer[0] == b'#' && buffer[1] == b'!',
    })
}

struct Signature {
    elf: bool,
    script: bool,
}

fn slugify(value: &str) -> String {
    let mut slug = String::new();
    let mut previous_dash = true;
    for character in value.nfkd() {
        if is_combining_mark(character) {
            continue;
        }
        if character.is_ascii_alphanumeric() {
            slug.push(character.to_ascii_lowercase());
            previous_dash = false;
        } else if !previous_dash {
            slug.push('-');
            previous_dash = true;
        }
    }
    let trimmed = slug.trim_matches('-');
    if trimmed.len() > 60 {
        trimmed[..60].trim_end_matches('-')
    } else {
        trimmed
    }
    .to_string()
}

fn archive_display_name(archive_path: &Path) -> String {
    let name = archive_path
        .file_name()
        .unwrap_or_default()
        .to_string_lossy();
    let without_extension = ARCHIVE_PATTERN.replace(&name, "");
    let replaced = without_extension.replace(['-', '_'], " ");
    let trimmed = replaced.split_whitespace().collect::<Vec<_>>().join(" ");
    if trimmed.is_empty() {
        "Portable App".to_string()
    } else {
        trimmed
    }
}

fn candidate_score(path: &Path, slug: &str) -> i32 {
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("")
        .to_lowercase();
    let value = path.to_string_lossy();
    let mut score = 0;
    if value == "AppRun" {
        score += 100;
    }
    if name == "apprun" {
        score += 80;
    }
    if name.contains(slug) {
        score += 50;
    }
    if Path::new(&name).extension().is_none() {
        score += 20;
    }
    if value.contains("/bin/") {
        score += 10;
    }
    if !value.contains('/') {
        score += 10;
    }
    if matches!(name.as_str(), "install" | "setup" | "configure" | "make") {
        score -= 100;
    }
    score
}

async fn assert_no_links(root: &Path) -> Result<()> {
    for entry in WalkDir::new(root).follow_links(false) {
        let entry = entry.map_err(|error| crate::Error::message(error.to_string()))?;
        if entry.file_type().is_symlink() {
            return Err(crate::Error::message(
                "Das Archiv enthält einen Symlink. Die Installation wurde abgebrochen.",
            ));
        }
    }
    Ok(())
}

async fn extract_archive(
    archive_path: &Path,
    destination: &Path,
    strip_components: usize,
) -> Result<()> {
    let mut args = vec![
        "-xaf".to_string(),
        archive_path.to_string_lossy().into_owned(),
        "-C".to_string(),
        destination.to_string_lossy().into_owned(),
        "--no-same-owner".to_string(),
        "--no-same-permissions".to_string(),
    ];
    if strip_components > 0 {
        args.push(format!("--strip-components={strip_components}"));
    }
    run_successful(
        "/usr/bin/tar",
        &args,
        CommandOptions::default().with_timeout(Duration::from_secs(5 * 60)),
    )
    .await?;
    Ok(())
}

fn desktop_value(value: &str) -> String {
    value.replace('\\', "\\\\").replace(['\r', '\n'], "\\n")
}

pub fn desktop_exec(value: &str) -> String {
    let mut escaped = String::new();
    for character in value.chars() {
        if matches!(character, '"' | '\\' | '\u{60}' | '$') {
            escaped.push('\\');
        }
        escaped.push(character);
    }
    format!("\"{}\"", escaped.replace('%', "%%"))
}

async fn hash_file(path: &Path) -> Result<String> {
    let mut file = File::open(path).await?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0_u8; 64 * 1024];
    loop {
        let count = file.read(&mut buffer).await?;
        if count == 0 {
            break;
        }
        hasher.update(&buffer[..count]);
    }
    Ok(hex::encode(hasher.finalize()))
}

async fn write_atomic(path: &Path, content: &str) -> Result<()> {
    if let Some(parent) = path.parent() {
        tokio::fs::create_dir_all(parent).await?;
    }
    static NONCE: AtomicU64 = AtomicU64::new(0);
    let temporary = path.with_file_name(format!(
        ".{}.{}.{}.tmp",
        path.file_name().unwrap_or_default().to_string_lossy(),
        std::process::id(),
        NONCE.fetch_add(1, Ordering::Relaxed)
    ));
    let mut options = tokio::fs::OpenOptions::new();
    options.create(true).write(true).truncate(true).mode(0o644);
    let mut file = options.open(&temporary).await?;
    file.write_all(content.as_bytes()).await?;
    file.flush().await?;
    drop(file);
    tokio::fs::rename(temporary, path).await?;
    Ok(())
}

async fn refresh_desktop_database(applications_dir: &Path) {
    if command_exists("/usr/bin/update-desktop-database").await {
        let _ = run_successful(
            "/usr/bin/update-desktop-database",
            &[applications_dir.to_string_lossy().into_owned()],
            CommandOptions::default().with_timeout(Duration::from_secs(30)),
        )
        .await;
    }
}

fn validate_manifest(content: &str, expected_id: &str, paths: &ManagedPaths) -> Result<LocalApp> {
    let app: LocalApp = serde_json::from_str(content)?;
    if app.id != expected_id
        || !LOCAL_ID.is_match(expected_id)
        || !is_within(&paths.root, &app.target_dir)
        || !is_within(&app.target_dir, &app.entrypoint)
    {
        return Err(crate::Error::message(
            "Ein Installationspfad liegt außerhalb der verwalteten Bereiche.",
        ));
    }
    if let Some(desktop_entry) = &app.desktop_entry
        && (!is_within(&paths.applications, desktop_entry)
            || !desktop_entry
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with("deep-uninstaller-")))
    {
        return Err(crate::Error::message(
            "Der Desktop-Starter liegt außerhalb des verwalteten Bereichs.",
        ));
    }
    Ok(app)
}

fn is_within(parent: &Path, child: &Path) -> bool {
    let parent = normalized_path(parent);
    let child = normalized_path(child);
    child.starts_with(&parent) && child != parent
}

fn normalized_path(path: &Path) -> PathBuf {
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                let _ = normalized.pop();
            }
            component => normalized.push(component.as_os_str()),
        }
    }
    normalized
}

async fn path_exists(path: &Path) -> bool {
    tokio::fs::symlink_metadata(path).await.is_ok()
}

async fn copy_tree(source: &Path, destination: &Path) -> Result<()> {
    tokio::fs::create_dir_all(destination).await?;
    let mut entries = tokio::fs::read_dir(source).await?;
    while let Some(entry) = entries.next_entry().await? {
        let target = destination.join(entry.file_name());
        let file_type = entry.file_type().await?;
        if file_type.is_dir() {
            Box::pin(copy_tree(&entry.path(), &target)).await?;
        } else if file_type.is_file() {
            tokio::fs::copy(entry.path(), target).await?;
        } else {
            return Err(crate::Error::message(
                "Das Archiv enthält einen nicht unterstützten Dateityp.",
            ));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_supported_archives() {
        assert!(is_supported_archive(Path::new("/tmp/app.tar.gz")));
        assert!(is_supported_archive(Path::new("/tmp/app.TGZ")));
        assert!(!is_supported_archive(Path::new("/tmp/app.zip")));
    }

    #[test]
    fn slugifies_names() {
        assert_eq!(slugify("Meine App – Version 2"), "meine-app-version-2");
        assert_eq!(slugify("Über"), "uber");
    }

    #[test]
    fn parses_safe_tar_listing() {
        let entries = parse_tar_listing("-rwxr-xr-x 0/0 1234 2026-01-01 12:00 ./AppRun\n").unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].path, PathBuf::from("AppRun"));
        assert!(entries[0].executable);
    }

    #[test]
    fn rejects_unsafe_tar_entries() {
        assert!(
            parse_tar_listing("lrwxrwxrwx 0/0 0 2026-01-01 12:00 link -> /etc/passwd\n").is_err()
        );
        assert!(parse_tar_listing("-rw-r--r-- 0/0 1 2026-01-01 12:00 ../escape\n").is_err());
    }

    #[test]
    fn escapes_desktop_exec_values() {
        assert_eq!(desktop_exec("/tmp/my app"), "\"/tmp/my app\"");
        assert_eq!(desktop_exec("/tmp/100%"), "\"/tmp/100%%\"");
    }
}
