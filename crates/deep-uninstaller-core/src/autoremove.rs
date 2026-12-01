use crate::{
    Result,
    command::{CommandOptions, OutputCallback, is_pkexec_cancelled, run_successful},
    models::{
        AutoremoveCandidate, AutoremoveExecuteResult, AutoremoveRemovalResult,
        AutoremoveScanResult, PackageSource,
    },
    packages::{PackageService, parse_apt_removal_simulation},
    preview::{create_removal_preview_id, is_removal_preview_id},
    protection::{base_package_name, is_protected_package},
    residues::ResidueService,
    system::utc_now,
};
use std::{
    collections::HashMap,
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::sync::Mutex;

const CACHE_TTL: Duration = Duration::from_secs(30);
const AUTOREMOVE_ARGS: [&str; 2] = ["autoremove", "--purge"];

#[derive(Clone)]
struct Cached {
    value: AutoremoveScanResult,
    expires_at: Instant,
}

pub struct AutoremoveService {
    packages: Arc<PackageService>,
    residues: Arc<ResidueService>,
    state: Mutex<Option<Cached>>,
    in_progress: AtomicBool,
}

impl AutoremoveService {
    pub fn new(packages: Arc<PackageService>, residues: Arc<ResidueService>) -> Self {
        Self {
            packages,
            residues,
            state: Mutex::new(None),
            in_progress: AtomicBool::new(false),
        }
    }

    pub fn is_in_progress(&self) -> bool {
        self.in_progress.load(Ordering::Acquire)
    }

    pub fn invalidate(&self) {
        if let Ok(mut state) = self.state.try_lock() {
            *state = None;
        }
    }

    pub async fn list(&self, force: bool) -> Result<AutoremoveScanResult> {
        let mut state = self.state.lock().await;
        if force {
            *state = None;
        } else if let Some(cached) = &*state
            && cached.expires_at > Instant::now()
        {
            return Ok(cached.value.clone());
        }

        if !crate::command::command_exists("/usr/bin/apt-get").await {
            let empty = AutoremoveScanResult {
                preview_id: create_removal_preview_id(
                    "autoremove",
                    &serde_json::json!({ "packages": [], "blocked": false }),
                ),
                packages: Vec::new(),
                total_bytes: 0,
                blocked: false,
                blocked_reason: None,
                scanned_at: utc_now(),
            };
            *state = Some(Cached {
                value: empty.clone(),
                expires_at: Instant::now() + CACHE_TTL,
            });
            return Ok(empty);
        }

        let mut simulation_args = vec!["-s".to_string()];
        simulation_args.extend(AUTOREMOVE_ARGS.iter().map(|value| value.to_string()));
        let (simulation, package_list) = tokio::join!(
            run_successful(
                Path::new("/usr/bin/apt-get"),
                &simulation_args,
                CommandOptions::default()
                    .with_timeout(Duration::from_secs(60))
                    .with_max_buffer(16 * 1024 * 1024),
            ),
            self.packages.list(false)
        );
        let simulation = simulation?;
        let package_list = package_list?;
        let names = parse_apt_removal_simulation(&simulation.stdout);
        let apt_packages: Vec<&crate::models::InstalledPackage> = package_list
            .packages
            .iter()
            .filter(|package| package.source == PackageSource::Apt)
            .collect();
        let by_name: HashMap<&str, &crate::models::InstalledPackage> = apt_packages
            .iter()
            .map(|package| (package.name.as_str(), *package))
            .collect();
        let by_base_name: HashMap<&str, &crate::models::InstalledPackage> = apt_packages
            .iter()
            .map(|package| (base_package_name(&package.name), *package))
            .collect();

        let mut blocked = false;
        let mut blocked_reason = None;
        let mut candidates = Vec::new();
        for name in names {
            let package = by_name
                .get(name.as_str())
                .or_else(|| by_base_name.get(base_package_name(&name)));
            let protected = package.is_some_and(|package| package.is_protected)
                || is_protected_package(
                    &name,
                    PackageSource::Apt,
                    package.is_some_and(|package| package.is_essential),
                    None,
                );
            if protected && !blocked {
                blocked = true;
                blocked_reason = Some(format!(
                    "Die Simulation würde das geschützte Paket {name} entfernen. Die Bereinigung wird sicherheitsbedingt gesperrt."
                ));
            }
            candidates.push(AutoremoveCandidate {
                name,
                version: package
                    .map(|package| package.version.clone())
                    .unwrap_or_else(|| "—".to_string()),
                size_bytes: package.map(|package| package.size_bytes).unwrap_or(0),
                summary: package
                    .map(|package| package.description.clone())
                    .unwrap_or_else(|| {
                        "Nicht mehr benötigte automatische Abhängigkeit".to_string()
                    }),
            });
        }
        candidates.sort_by(|first, second| {
            second
                .size_bytes
                .cmp(&first.size_bytes)
                .then_with(|| first.name.to_lowercase().cmp(&second.name.to_lowercase()))
        });
        let total_bytes = candidates.iter().map(|package| package.size_bytes).sum();
        let preview_plan = candidates
            .iter()
            .map(|package| (&package.name, &package.version))
            .collect::<Vec<_>>();
        let result = AutoremoveScanResult {
            preview_id: create_removal_preview_id(
                "autoremove",
                &serde_json::json!({ "packages": preview_plan, "blocked": blocked }),
            ),
            packages: candidates,
            total_bytes,
            blocked,
            blocked_reason,
            scanned_at: utc_now(),
        };
        *state = Some(Cached {
            value: result.clone(),
            expires_at: Instant::now() + CACHE_TTL,
        });
        Ok(result)
    }

    pub async fn execute(
        &self,
        preview_id: &str,
        on_log: Option<OutputCallback>,
    ) -> Result<AutoremoveExecuteResult> {
        if !is_removal_preview_id(preview_id) {
            return Err(crate::Error::validation(
                "Bitte öffne und bestätige eine gültige Vorschau der verwaisten Abhängigkeiten.",
            ));
        }
        if self.in_progress.swap(true, Ordering::AcqRel) {
            return Err(crate::Error::message(
                "Es läuft bereits eine Bereinigung verwaister Abhängigkeiten.",
            ));
        }
        let result = self.execute_inner(preview_id, on_log).await;
        self.in_progress.store(false, Ordering::Release);
        result
    }

    async fn execute_inner(
        &self,
        preview_id: &str,
        on_log: Option<OutputCallback>,
    ) -> Result<AutoremoveExecuteResult> {
        self.packages.invalidate();
        let scan = self.list(true).await?;
        if scan.blocked || scan.preview_id != preview_id {
            return Ok(AutoremoveExecuteResult::UpdatedScan { updated_scan: scan });
        }
        if scan.packages.is_empty() {
            return Ok(AutoremoveExecuteResult::Removed(AutoremoveRemovalResult {
                removed: Vec::new(),
                freed_bytes: 0,
            }));
        }

        let mut args = vec![
            "/usr/bin/env".to_string(),
            "DEBIAN_FRONTEND=noninteractive".to_string(),
            "/usr/bin/apt-get".to_string(),
            "-y".to_string(),
        ];
        args.extend(AUTOREMOVE_ARGS.iter().map(|value| value.to_string()));
        let mut options = CommandOptions::default()
            .with_timeout(Duration::from_secs(20 * 60))
            .with_max_buffer(32 * 1024 * 1024);
        if let Some(callback) = &on_log {
            options = options
                .on_stdout({
                    let callback = callback.clone();
                    move |chunk| callback(chunk.clone())
                })
                .on_stderr({
                    let callback = callback.clone();
                    move |chunk| callback(chunk.clone())
                });
        }
        let result = run_successful(Path::new("/usr/bin/pkexec"), &args, options).await;
        if let Err(error) = result {
            if is_pkexec_cancelled(&error) {
                return Err(crate::Error::message(
                    "Die Administratoranfrage wurde abgebrochen.",
                ));
            }
            return Err(error);
        }

        self.invalidate();
        self.packages.invalidate();
        self.residues.invalidate();
        Ok(AutoremoveExecuteResult::Removed(AutoremoveRemovalResult {
            removed: scan
                .packages
                .iter()
                .map(|package| package.name.clone())
                .collect(),
            freed_bytes: scan.total_bytes,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_invalid_preview_ids() {
        assert!(!is_removal_preview_id("short"));
        assert!(is_removal_preview_id(&"a".repeat(64)));
    }
}
