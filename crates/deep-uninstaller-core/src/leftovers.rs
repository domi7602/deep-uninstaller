use crate::{
    Result,
    command::{CommandOptions, OutputCallback, map_concurrent, run_successful},
    models::{InstalledPackage, LeftoverCandidate, LeftoverKind, PackageSource},
    protection::{base_package_name, validate_package_name},
};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    path::{Component, Path, PathBuf},
};

#[derive(Clone, Copy)]
struct CandidateTemplate {
    path: &'static str,
    kind: LeftoverKind,
    shared: bool,
    note: Option<&'static str>,
}

fn known_paths(base: &str) -> &'static [CandidateTemplate] {
    match base {
        "firefox" | "firefox-esr" => &[
            CandidateTemplate {
                path: ".mozilla",
                kind: LeftoverKind::Data,
                shared: true,
                note: Some("Enthält alle Firefox-Profile."),
            },
            CandidateTemplate {
                path: ".cache/mozilla",
                kind: LeftoverKind::Cache,
                shared: false,
                note: None,
            },
        ],
        "chromium" | "chromium-browser" => &[
            CandidateTemplate {
                path: ".config/chromium",
                kind: LeftoverKind::Config,
                shared: false,
                note: None,
            },
            CandidateTemplate {
                path: ".cache/chromium",
                kind: LeftoverKind::Cache,
                shared: false,
                note: None,
            },
        ],
        "google-chrome-stable" => &[
            CandidateTemplate {
                path: ".config/google-chrome",
                kind: LeftoverKind::Config,
                shared: false,
                note: None,
            },
            CandidateTemplate {
                path: ".cache/google-chrome",
                kind: LeftoverKind::Cache,
                shared: false,
                note: None,
            },
        ],
        "steam" => &[
            CandidateTemplate {
                path: ".steam",
                kind: LeftoverKind::Data,
                shared: true,
                note: Some("Enthält Steam-Konfiguration und möglicherweise Spielstände."),
            },
            CandidateTemplate {
                path: ".local/share/Steam",
                kind: LeftoverKind::Data,
                shared: true,
                note: Some("Enthält Bibliotheksdaten und möglicherweise Spiele."),
            },
        ],
        "discord" => &[
            CandidateTemplate {
                path: ".config/discord",
                kind: LeftoverKind::Config,
                shared: false,
                note: None,
            },
            CandidateTemplate {
                path: ".cache/discord",
                kind: LeftoverKind::Cache,
                shared: false,
                note: None,
            },
        ],
        "spotify-client" => &[
            CandidateTemplate {
                path: ".config/spotify",
                kind: LeftoverKind::Config,
                shared: false,
                note: None,
            },
            CandidateTemplate {
                path: ".cache/spotify",
                kind: LeftoverKind::Cache,
                shared: false,
                note: None,
            },
        ],
        "code" => &[
            CandidateTemplate {
                path: ".config/Code",
                kind: LeftoverKind::Config,
                shared: false,
                note: None,
            },
            CandidateTemplate {
                path: ".vscode",
                kind: LeftoverKind::Data,
                shared: true,
                note: Some("Enthält Erweiterungen und benutzerdefinierte Daten."),
            },
        ],
        "slack" => &[
            CandidateTemplate {
                path: ".config/Slack",
                kind: LeftoverKind::Config,
                shared: false,
                note: None,
            },
            CandidateTemplate {
                path: ".cache/Slack",
                kind: LeftoverKind::Cache,
                shared: false,
                note: None,
            },
        ],
        "zoom" => &[
            CandidateTemplate {
                path: ".config/zoom",
                kind: LeftoverKind::Config,
                shared: false,
                note: None,
            },
            CandidateTemplate {
                path: ".zoom",
                kind: LeftoverKind::Data,
                shared: false,
                note: Some("Kann Meeting-Aufzeichnungen enthalten."),
            },
        ],
        "thunderbird" => &[
            CandidateTemplate {
                path: ".thunderbird",
                kind: LeftoverKind::Data,
                shared: true,
                note: Some("Enthält E-Mail-Konten und lokale Postfächer."),
            },
            CandidateTemplate {
                path: ".cache/thunderbird",
                kind: LeftoverKind::Cache,
                shared: false,
                note: None,
            },
        ],
        "vlc" => &[
            CandidateTemplate {
                path: ".config/vlc",
                kind: LeftoverKind::Config,
                shared: false,
                note: None,
            },
            CandidateTemplate {
                path: ".cache/vlc",
                kind: LeftoverKind::Cache,
                shared: false,
                note: None,
            },
        ],
        "gimp" => &[
            CandidateTemplate {
                path: ".config/GIMP",
                kind: LeftoverKind::Config,
                shared: true,
                note: Some("Enthält GIMP-Einstellungen und zuletzt geöffnete Projekte."),
            },
            CandidateTemplate {
                path: ".cache/GIMP",
                kind: LeftoverKind::Cache,
                shared: false,
                note: None,
            },
        ],
        "libreoffice" => &[CandidateTemplate {
            path: ".config/libreoffice",
            kind: LeftoverKind::Config,
            shared: true,
            note: Some("Enthält LibreOffice-Benutzereinstellungen."),
        }],
        _ => &[],
    }
}

#[derive(Clone)]
struct PendingLeftover {
    package_id: String,
    path: PathBuf,
    label: String,
    kind: LeftoverKind,
    shared: bool,
    note: Option<String>,
}

pub async fn scan_leftovers(
    package_ids: &[String],
    packages: &[InstalledPackage],
    home_dir: &Path,
    env: &HashMap<String, String>,
) -> Result<Vec<LeftoverCandidate>> {
    let selected: HashSet<&str> = package_ids.iter().map(String::as_str).collect();
    let config_rel = resolve_xdg_relative(home_dir, env.get("XDG_CONFIG_HOME"), ".config");
    let cache_rel = resolve_xdg_relative(home_dir, env.get("XDG_CACHE_HOME"), ".cache");
    let data_rel = resolve_xdg_relative(home_dir, env.get("XDG_DATA_HOME"), ".local/share");
    let state_rel = resolve_xdg_relative(home_dir, env.get("XDG_STATE_HOME"), ".local/state");
    let mut pending: HashMap<String, PendingLeftover> = HashMap::new();

    for package in packages {
        if !selected.contains(package.id.as_str()) {
            continue;
        }
        let mut candidates: Vec<CandidateTemplate> = Vec::new();
        match package.source {
            PackageSource::Apt if package.kind == crate::models::PackageKind::Application => {
                let base = base_package_name(&package.name);
                if !validate_package_name(PackageSource::Apt, base) {
                    continue;
                }
                candidates.extend_from_slice(known_paths(base));
                candidates.extend([
                    CandidateTemplate {
                        path: "XDG_CONFIG",
                        kind: LeftoverKind::Config,
                        shared: false,
                        note: None,
                    },
                    CandidateTemplate {
                        path: "XDG_CACHE",
                        kind: LeftoverKind::Cache,
                        shared: false,
                        note: None,
                    },
                    CandidateTemplate {
                        path: "XDG_DATA",
                        kind: LeftoverKind::Data,
                        shared: false,
                        note: None,
                    },
                    CandidateTemplate {
                        path: "XDG_STATE",
                        kind: LeftoverKind::Data,
                        shared: false,
                        note: None,
                    },
                ]);
            }
            PackageSource::Flatpak => {
                if !validate_package_name(PackageSource::Flatpak, &package.name) {
                    continue;
                }
                candidates.push(CandidateTemplate {
                    path: "FLATPAK",
                    kind: LeftoverKind::Data,
                    shared: false,
                    note: Some("Flatpak-Benutzerdaten und Einstellungen (Sandbox)."),
                });
            }
            _ => continue,
        }

        for template in candidates {
            let relative = match template.path {
                "XDG_CONFIG" => config_rel.join(base_package_name(&package.name)),
                "XDG_CACHE" => cache_rel.join(base_package_name(&package.name)),
                "XDG_DATA" => data_rel.join(base_package_name(&package.name)),
                "XDG_STATE" => state_rel.join(base_package_name(&package.name)),
                "FLATPAK" => PathBuf::from(".var/app").join(&package.name),
                path => PathBuf::from(path),
            };
            let Some(target_path) = safe_home_path(home_dir, &relative) else {
                continue;
            };
            let id = leftover_id(&package.id, &target_path);
            pending.entry(id).or_insert(PendingLeftover {
                package_id: package.id.clone(),
                path: target_path,
                label: relative.to_string_lossy().into_owned(),
                kind: template.kind,
                shared: template.shared,
                note: template.note.map(str::to_string),
            });
        }
    }

    let measured = map_concurrent(pending.into_iter().collect(), 8, |(id, entry)| async move {
        if !is_safe_existing_path(home_dir, &entry.path).await {
            return None;
        }
        Some(LeftoverCandidate {
            id,
            package_id: entry.package_id,
            path: entry.path.clone(),
            label: entry.label,
            kind: entry.kind,
            size_bytes: measure_path(&entry.path).await,
            shared: entry.shared,
            note: entry.note,
        })
    })
    .await;

    let mut leftovers: Vec<LeftoverCandidate> = measured.into_iter().flatten().collect();
    leftovers.sort_by_key(|entry| std::cmp::Reverse(entry.size_bytes));
    Ok(leftovers)
}

pub async fn scan_leftovers_default(
    package_ids: &[String],
    packages: &[InstalledPackage],
) -> Result<Vec<LeftoverCandidate>> {
    let home = dirs::home_dir().ok_or_else(|| {
        crate::Error::message("Das Home-Verzeichnis konnte nicht bestimmt werden.")
    })?;
    let env = std::env::vars().collect();
    scan_leftovers(package_ids, packages, &home, &env).await
}

pub async fn remove_leftovers(
    package_ids: &[String],
    leftover_ids: &[String],
    packages: &[InstalledPackage],
    home_dir: &Path,
    env: &HashMap<String, String>,
    on_log: Option<OutputCallback>,
) -> Result<()> {
    let selected_packages: HashSet<&str> = package_ids.iter().map(String::as_str).collect();
    let selected_leftovers: HashSet<&str> = leftover_ids.iter().map(String::as_str).collect();
    let candidates = scan_leftovers(package_ids, packages, home_dir, env).await?;

    for candidate in candidates {
        if !selected_leftovers.contains(candidate.id.as_str())
            || !selected_packages.contains(candidate.package_id.as_str())
        {
            continue;
        }
        if !is_safe_existing_path(home_dir, &candidate.path).await {
            return Err(crate::Error::message(format!(
                "Sicherheitsabbruch: {} ist kein sicherer Ordner im Home-Verzeichnis.",
                candidate.path.display()
            )));
        }
        if let Some(callback) = &on_log {
            callback(format!(
                "Entferne Benutzerdaten: {}\n",
                candidate.path.display()
            ));
        }
        let metadata = tokio::fs::symlink_metadata(&candidate.path).await?;
        if metadata.is_dir() {
            tokio::fs::remove_dir_all(&candidate.path).await?;
        } else {
            tokio::fs::remove_file(&candidate.path).await?;
        }
    }
    Ok(())
}

pub async fn remove_leftovers_default(
    package_ids: &[String],
    leftover_ids: &[String],
    packages: &[InstalledPackage],
    on_log: Option<OutputCallback>,
) -> Result<()> {
    let home = dirs::home_dir().ok_or_else(|| {
        crate::Error::message("Das Home-Verzeichnis konnte nicht bestimmt werden.")
    })?;
    let env = std::env::vars().collect();
    remove_leftovers(package_ids, leftover_ids, packages, &home, &env, on_log).await
}

fn resolve_xdg_relative(home: &Path, value: Option<&String>, fallback: &str) -> PathBuf {
    let Some(value) = value else {
        return PathBuf::from(fallback);
    };
    let resolved = Path::new(value);
    if !resolved.is_absolute() {
        return PathBuf::from(fallback);
    }
    let Ok(relative) = resolved.strip_prefix(home) else {
        return PathBuf::from(fallback);
    };
    if relative.as_os_str().is_empty() || contains_parent_dir(relative) {
        return PathBuf::from(fallback);
    }
    relative.to_path_buf()
}

fn contains_parent_dir(path: &Path) -> bool {
    path.components().any(|component| {
        matches!(
            component,
            Component::ParentDir | Component::RootDir | Component::Prefix(_)
        )
    })
}

fn safe_home_path(home: &Path, candidate: &Path) -> Option<PathBuf> {
    if candidate.is_absolute() || contains_parent_dir(candidate) {
        return None;
    }
    let target = home.join(candidate);
    let relative = target.strip_prefix(home).ok()?;
    if relative.as_os_str().is_empty() || contains_parent_dir(relative) {
        return None;
    }
    Some(target)
}

fn leftover_id(package_id: &str, path: &Path) -> String {
    let digest = Sha256::digest(path.to_string_lossy().as_bytes());
    format!("{package_id}:{}", hex::encode(&digest[..8]))
}

async fn is_safe_existing_path(home: &Path, path: &Path) -> bool {
    let (Ok(real_home), Ok(real_target)) = (
        tokio::fs::canonicalize(home).await,
        tokio::fs::canonicalize(path).await,
    ) else {
        return false;
    };
    let Ok(relative) = real_target.strip_prefix(&real_home) else {
        return false;
    };
    if relative.as_os_str().is_empty() {
        return false;
    }

    let Ok(lexical_relative) = path.strip_prefix(home) else {
        return false;
    };
    let mut current = home.to_path_buf();
    for component in lexical_relative.components() {
        current.push(component.as_os_str());
        let Ok(metadata) = tokio::fs::symlink_metadata(&current).await else {
            return false;
        };
        if metadata.file_type().is_symlink() {
            return false;
        }
    }
    true
}

async fn measure_path(path: &Path) -> u64 {
    let path = path.to_string_lossy().into_owned();
    let Ok(result) = run_successful(
        "/usr/bin/du",
        &["-sb".to_string(), "--".to_string(), path],
        CommandOptions::default()
            .with_timeout(std::time::Duration::from_secs(30))
            .with_max_buffer(1024 * 1024),
    )
    .await
    else {
        return 0;
    };
    result
        .stdout
        .split('\t')
        .next()
        .and_then(|value| value.trim().parse().ok())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::PackageKind;
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT_HOME: AtomicU64 = AtomicU64::new(0);

    fn temp_home() -> PathBuf {
        let nonce = NEXT_HOME.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "deep-uninstaller-leftover-{}-{nonce}",
            std::process::id()
        ));
        std::fs::create_dir_all(&path).unwrap();
        path
    }

    fn package() -> InstalledPackage {
        InstalledPackage {
            id: "apt:firefox".to_string(),
            source: PackageSource::Apt,
            name: "firefox".to_string(),
            display_name: "Firefox".to_string(),
            description: String::new(),
            version: "1".to_string(),
            architecture: "amd64".to_string(),
            size_bytes: 0,
            section: "web".to_string(),
            homepage: String::new(),
            kind: PackageKind::Application,
            is_mint_standard: true,
            is_manual: true,
            is_essential: false,
            is_protected: false,
            icon_path: None,
            installed_at: None,
        }
    }

    #[tokio::test]
    async fn scans_and_removes_only_selected_home_paths() {
        let home = temp_home();
        tokio::fs::create_dir_all(home.join(".config/firefox"))
            .await
            .unwrap();
        tokio::fs::write(home.join(".config/firefox/profile.ini"), "test")
            .await
            .unwrap();
        let env = HashMap::new();
        let candidates = scan_leftovers(&["apt:firefox".to_string()], &[package()], &home, &env)
            .await
            .unwrap();
        assert!(
            candidates
                .iter()
                .any(|candidate| candidate.label == ".config/firefox")
        );

        remove_leftovers(
            &["apt:firefox".to_string()],
            &[candidates[0].id.clone()],
            &[package()],
            &home,
            &env,
            None,
        )
        .await
        .unwrap();
        assert!(!home.join(".config/firefox").exists());
        tokio::fs::remove_dir_all(home).await.unwrap();
    }

    #[tokio::test]
    async fn rejects_symlink_escape() {
        let home = temp_home();
        let outside = temp_home();
        tokio::fs::create_dir_all(home.join(".config"))
            .await
            .unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, home.join(".config/firefox")).unwrap();
        let env = HashMap::new();
        let candidates = scan_leftovers(&["apt:firefox".to_string()], &[package()], &home, &env)
            .await
            .unwrap();
        assert!(
            !candidates
                .iter()
                .any(|candidate| candidate.label == ".config/firefox")
        );
        tokio::fs::remove_dir_all(home).await.unwrap();
        tokio::fs::remove_dir_all(outside).await.unwrap();
    }
}
