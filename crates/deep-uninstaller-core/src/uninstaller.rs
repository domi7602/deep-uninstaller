use crate::{
    Result,
    autoremove::AutoremoveService,
    command::{CommandOptions, command_exists, is_pkexec_cancelled, run_successful},
    leftovers::{remove_leftovers_default, scan_leftovers_default},
    models::*,
    packages::{PackageService, apt_purge_args, run_preview_simulation},
    preview::{create_removal_preview_id, is_removal_preview_id},
    protection::{base_package_name, is_protected_package, validate_package_ids},
    repositories::{RepositoryService, ScanOptions},
    residues::ResidueService,
};
use serde_json::json;
use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::sync::Mutex as AsyncMutex;

pub type ProgressEmitter = Arc<dyn Fn(UninstallProgress) + Send + Sync + 'static>;

pub struct UninstallerService {
    packages: Arc<PackageService>,
    repositories: Arc<RepositoryService>,
    residues: Arc<ResidueService>,
    autoremove: Arc<AutoremoveService>,
    in_progress: AtomicBool,
    preview_lock: AsyncMutex<()>,
}

impl UninstallerService {
    pub fn new(
        packages: Arc<PackageService>,
        repositories: Arc<RepositoryService>,
        residues: Arc<ResidueService>,
        autoremove: Arc<AutoremoveService>,
    ) -> Self {
        Self {
            packages,
            repositories,
            residues,
            autoremove,
            in_progress: AtomicBool::new(false),
            preview_lock: AsyncMutex::new(()),
        }
    }

    pub fn is_in_progress(&self) -> bool {
        self.in_progress.load(Ordering::Acquire)
    }

    pub async fn preview_uninstall(
        &self,
        package_ids: &[String],
        force: bool,
    ) -> Result<UninstallPreview> {
        let _guard = self.preview_lock.lock().await;
        let valid_ids = validate_package_ids(package_ids, 25)?;
        let package_list = self.packages.list(force).await?;
        let by_id: HashMap<&str, &InstalledPackage> = package_list
            .packages
            .iter()
            .map(|package| (package.id.as_str(), package))
            .collect();
        let by_name: HashMap<&str, &InstalledPackage> = package_list
            .packages
            .iter()
            .filter(|package| package.source == PackageSource::Apt)
            .map(|package| (package.name.as_str(), package))
            .collect();
        let mut targets = Vec::with_capacity(valid_ids.len());
        for id in &valid_ids {
            let package = by_id.get(id.as_str()).ok_or_else(|| {
                crate::Error::message(format!("Das Paket {id} ist nicht mehr installiert."))
            })?;
            targets.push((*package).clone());
        }

        let mut warnings = Vec::new();
        let mut commands = Vec::new();
        let mut removed_packages: HashSet<String> =
            targets.iter().map(|package| package.name.clone()).collect();
        let mut apt_removals = Vec::new();
        let mut blocked = false;

        let protected_targets: Vec<&InstalledPackage> = targets
            .iter()
            .filter(|package| package.is_protected)
            .collect();
        if !protected_targets.is_empty() {
            blocked = true;
            warnings.push(format!(
                "Geschützte Systempakete können nicht deinstalliert werden: {}.",
                protected_targets
                    .iter()
                    .map(|package| package.name.as_str())
                    .collect::<Vec<_>>()
                    .join(", ")
            ));
        }

        let apt_targets: Vec<&InstalledPackage> = targets
            .iter()
            .filter(|package| package.source == PackageSource::Apt)
            .collect();
        if !apt_targets.is_empty() {
            let names: Vec<String> = apt_targets
                .iter()
                .map(|package| package.name.clone())
                .collect();
            match run_preview_simulation(&names).await {
                Ok(removals) => {
                    for name in &removals {
                        removed_packages.insert(name.clone());
                        let dependency = by_name.get(name.as_str());
                        let protected = dependency.is_some_and(|package| package.is_protected)
                            || is_protected_package(
                                name,
                                PackageSource::Apt,
                                dependency.is_some_and(|package| package.is_essential),
                                None,
                            );
                        if protected {
                            blocked = true;
                            warnings.push(format!("Die Simulation würde das geschützte Paket {name} entfernen. Der Vorgang wird abgebrochen."));
                        }
                    }
                    apt_removals = removals;
                }
                Err(error) => {
                    blocked = true;
                    warnings.push(format!("APT-Simulation fehlgeschlagen: {error}"));
                }
            }
            commands.push(format!(
                "pkexec env DEBIAN_FRONTEND=noninteractive /usr/bin/apt-get -y {}",
                apt_purge_args(&names).join(" ")
            ));
            warnings.push("Systemweite Konfigurationsdateien werden mit purge entfernt. Nicht mehr benötigte Abhängigkeiten werden automatisch bereinigt.".to_string());
        }

        let flatpak_targets: Vec<&InstalledPackage> = targets
            .iter()
            .filter(|package| package.source == PackageSource::Flatpak)
            .collect();
        if !flatpak_targets.is_empty() {
            commands.push(format!(
                "/usr/bin/flatpak uninstall -y {}",
                flatpak_targets
                    .iter()
                    .map(|package| package.name.as_str())
                    .collect::<Vec<_>>()
                    .join(" ")
            ));
            warnings.push("Flatpak-Anwendungen werden entfernt; gefundene Sandbox-Daten unter ~/.var/app können unten ausgewählt werden.".to_string());
        }

        let snap_targets: Vec<&InstalledPackage> = targets
            .iter()
            .filter(|package| package.source == PackageSource::Snap)
            .collect();
        if !snap_targets.is_empty() {
            commands.push(format!(
                "pkexec /usr/bin/snap remove --purge {}",
                snap_targets
                    .iter()
                    .map(|package| package.name.as_str())
                    .collect::<Vec<_>>()
                    .join(" ")
            ));
            warnings.push(
                "Snap-Pakete werden einschließlich ihrer Daten und Snapshots entfernt.".to_string(),
            );
        }

        if targets
            .iter()
            .any(|package| package.kind == PackageKind::System)
            && !blocked
        {
            warnings.push("Mindestens ein ausgewähltes Paket ist kein erkennbarer Desktop-Eintrag. Bitte prüfe die Auswahl genau.".to_string());
        }

        let leftovers = if blocked {
            Vec::new()
        } else {
            scan_leftovers_default(&valid_ids, &package_list.packages).await?
        };
        if !leftovers.is_empty() {
            warnings.push(format!("{} mögliche Benutzerdatenverzeichnisse wurden gefunden. Diese werden nur nach ausdrücklicher Auswahl gelöscht.", leftovers.len()));
        }

        let mut repositories = Vec::new();
        if !blocked && !apt_targets.is_empty() {
            match self
                .repositories
                .scan(ScanOptions {
                    installed_packages: Some(
                        package_list
                            .packages
                            .iter()
                            .filter(|package| package.source == PackageSource::Apt)
                            .map(|package| package.name.clone())
                            .collect(),
                    ),
                    ..ScanOptions::default()
                })
                .await
            {
                Ok(scan) => {
                    let selected_names: HashSet<String> = apt_targets
                        .iter()
                        .map(|package| base_package_name(&package.name).to_string())
                        .collect();
                    repositories = scan
                        .repositories
                        .into_iter()
                        .filter(|repo| {
                            repo.used_by
                                .iter()
                                .any(|name| selected_names.contains(name))
                        })
                        .collect();
                    if !repositories.is_empty() {
                        warnings.push("Die ausgewählten Pakete stammen aus Drittanbieter-Paketquellen. Diese können nach der Deinstallation mit entfernt werden, sofern keine anderen Pakete sie benötigen.".to_string());
                    }
                }
                Err(error) => warnings.push(format!(
                    "Paketquellen konnten nicht geprüft werden: {error}"
                )),
            }
        }

        let mut removed_packages: Vec<String> = removed_packages.into_iter().collect();
        removed_packages.sort();
        let mut target_plan = targets
            .iter()
            .map(|package| (&package.id, &package.version, &package.architecture))
            .collect::<Vec<_>>();
        target_plan.sort_by(|first, second| first.0.cmp(second.0));
        let mut apt_plan = apt_removals.clone();
        apt_plan.sort();
        let preview_id = create_removal_preview_id(
            "uninstall",
            &json!({
                "targets": target_plan,
                "aptRemovals": apt_plan,
                "blocked": blocked,
            }),
        );

        Ok(UninstallPreview {
            preview_id,
            package_ids: valid_ids,
            targets,
            removed_packages,
            leftovers,
            repositories,
            commands,
            warnings,
            blocked,
        })
    }

    pub async fn execute_uninstall(
        &self,
        request: UninstallRequest,
        emitter: ProgressEmitter,
    ) -> UninstallExecuteResult {
        if self.in_progress.swap(true, Ordering::AcqRel) {
            return UninstallExecuteResult::Failure {
                message: "Es läuft bereits eine Deinstallation.".to_string(),
                updated_preview: None,
            };
        }
        let logger = Logger::new(emitter);
        let result = self.execute_inner(request, &logger).await;
        self.in_progress.store(false, Ordering::Release);
        match result {
            Ok(result) => result,
            Err(error) => {
                self.invalidate_all();
                logger.error(&error.to_string());
                UninstallExecuteResult::Failure {
                    message: error.to_string(),
                    updated_preview: None,
                }
            }
        }
    }

    async fn execute_inner(
        &self,
        request: UninstallRequest,
        logger: &Logger,
    ) -> Result<UninstallExecuteResult> {
        if !is_removal_preview_id(&request.preview_id) {
            return Err(crate::Error::validation(
                "Bitte öffne und bestätige eine gültige Deinstallationsvorschau.",
            ));
        }
        let package_ids = validate_package_ids(&request.package_ids, 25)?;
        if request.leftover_ids.len() > 200 {
            return Err(crate::Error::validation(
                "Ungültige Auswahl der Benutzerdaten.",
            ));
        }
        if request.repository_ids.len() > 20 {
            return Err(crate::Error::validation(
                "Ungültige Auswahl der Paketquellen.",
            ));
        }

        logger.update(
            "Vorbereitung",
            "Paketliste und Deinstallationsplan werden erneut geprüft …",
            Some(5),
        );
        let preview = self.preview_uninstall(&package_ids, true).await?;
        if preview.blocked || preview.preview_id != request.preview_id {
            return Ok(UninstallExecuteResult::Failure {
                message: if preview.blocked {
                    "Die aktuelle Vorschau ist gesperrt. Die Deinstallation wurde nicht gestartet."
                        .to_string()
                } else {
                    "Die Vorschau hat sich geändert. Prüfe und bestätige die aktualisierte Paketliste erneut.".to_string()
                },
                updated_preview: Some(preview),
            });
        }

        let apt_targets: Vec<&InstalledPackage> = preview
            .targets
            .iter()
            .filter(|package| package.source == PackageSource::Apt)
            .collect();
        let flatpak_targets: Vec<&InstalledPackage> = preview
            .targets
            .iter()
            .filter(|package| package.source == PackageSource::Flatpak)
            .collect();
        let snap_targets: Vec<&InstalledPackage> = preview
            .targets
            .iter()
            .filter(|package| package.source == PackageSource::Snap)
            .collect();
        let mut root_steps = Vec::new();
        let mut completed_steps = Vec::new();

        if !apt_targets.is_empty() {
            let mut args = vec![
                "/usr/bin/env".to_string(),
                "DEBIAN_FRONTEND=noninteractive".to_string(),
                "/usr/bin/apt-get".to_string(),
                "-y".to_string(),
            ];
            args.extend(apt_purge_args(
                &apt_targets
                    .iter()
                    .map(|package| package.name.clone())
                    .collect::<Vec<_>>(),
            ));
            root_steps.push(RootStep {
                step: "APT-Deinstallation",
                running_message: "Pakete und Konfigurationen werden entfernt …",
                start_progress: 15,
                done_progress: 60,
                done_label: "APT-Pakete entfernt".to_string(),
                args,
                timeout: Duration::from_secs(30 * 60),
                invalidate_packages: true,
                invalidate_repositories: true,
            });
        }

        if !request.repository_ids.is_empty() {
            if apt_targets.is_empty() {
                return Err(crate::Error::validation(
                    "Paketquellen können nur zusammen mit APT-Paketen entfernt werden.",
                ));
            }
            let plan = self
                .repositories
                .build_removal_plan(&request.repository_ids)
                .await?;
            if !plan.files.is_empty() || !plan.keyrings.is_empty() {
                let mut args = vec!["-f".to_string(), "--".to_string()];
                args.extend(
                    plan.files
                        .iter()
                        .map(|path| path.to_string_lossy().into_owned()),
                );
                args.extend(
                    plan.keyrings
                        .iter()
                        .map(|path| path.to_string_lossy().into_owned()),
                );
                root_steps.push(RootStep {
                    step: "Paketquellen",
                    running_message: "Drittanbieter-Paketquellen und Schlüssel werden entfernt …",
                    start_progress: 62,
                    done_progress: 70,
                    done_label: format!(
                        "{} Quelldatei(en) und {} Schlüsseldatei(en) entfernt",
                        plan.files.len(),
                        plan.keyrings.len()
                    ),
                    args,
                    timeout: Duration::from_secs(120),
                    invalidate_packages: false,
                    invalidate_repositories: true,
                });
            }
        }

        if !snap_targets.is_empty() {
            let mut args = vec!["remove".to_string(), "--purge".to_string()];
            args.extend(snap_targets.iter().map(|package| package.name.clone()));
            root_steps.push(RootStep {
                step: "Snap-Deinstallation",
                running_message: "Snap-Pakete und Daten werden entfernt …",
                start_progress: 72,
                done_progress: 80,
                done_label: "Snap-Pakete entfernt".to_string(),
                args,
                timeout: Duration::from_secs(15 * 60),
                invalidate_packages: true,
                invalidate_repositories: false,
            });
        }

        if request.clean_cache {
            if !command_exists("/usr/bin/apt-get").await {
                return Err(crate::Error::message(
                    "APT ist für die Cache-Bereinigung nicht verfügbar.",
                ));
            }
            root_steps.push(RootStep {
                step: "Cache-Bereinigung",
                running_message: "Der systemweite APT-Download-Cache wird geleert …",
                start_progress: 81,
                done_progress: 85,
                done_label: "APT-Cache geleert".to_string(),
                args: vec![
                    "/usr/bin/env".to_string(),
                    "DEBIAN_FRONTEND=noninteractive".to_string(),
                    "/usr/bin/apt-get".to_string(),
                    "clean".to_string(),
                ],
                timeout: Duration::from_secs(5 * 60),
                invalidate_packages: false,
                invalidate_repositories: false,
            });
        }

        for step in root_steps {
            self.run_root_step(&step, logger, &mut completed_steps)
                .await?;
        }

        if !flatpak_targets.is_empty() {
            logger.update(
                "Flatpak-Deinstallation",
                "Flatpak-App wird entfernt …",
                Some(88),
            );
            let names: Vec<String> = flatpak_targets
                .iter()
                .map(|package| package.name.clone())
                .collect();
            let mut args = vec!["uninstall".to_string(), "-y".to_string()];
            args.extend(names);
            let emitter = logger.emitter.clone();
            let log = logger.log.clone();
            let options = CommandOptions::default()
                .with_timeout(Duration::from_secs(15 * 60))
                .on_stdout({
                    let emitter = emitter.clone();
                    let log = log.clone();
                    move |chunk| {
                        log.lock().unwrap().append(chunk);
                        emitter(UninstallProgress {
                            state: OperationState::Running,
                            step: "Flatpak-Deinstallation".to_string(),
                            message: "Flatpak-App wird entfernt …".to_string(),
                            log: log.lock().unwrap().snapshot(),
                            progress: Some(91),
                        });
                    }
                })
                .on_stderr({
                    let emitter = emitter.clone();
                    let log = log.clone();
                    move |chunk| {
                        log.lock().unwrap().append(chunk);
                        emitter(UninstallProgress {
                            state: OperationState::Running,
                            step: "Flatpak-Deinstallation".to_string(),
                            message: "Flatpak-App wird entfernt …".to_string(),
                            log: log.lock().unwrap().snapshot(),
                            progress: Some(91),
                        });
                    }
                });
            run_successful("/usr/bin/flatpak", &args, options).await?;
            self.packages.invalidate();
            completed_steps.push("Flatpak-Pakete entfernt".to_string());
        }

        if !request.leftover_ids.is_empty() {
            logger.update(
                "Benutzerdaten",
                "Ausgewählte Datenverzeichnisse werden entfernt …",
                Some(94),
            );
            let callback = {
                let emitter = logger.emitter.clone();
                let log = logger.log.clone();
                move |message: String| {
                    log.lock().unwrap().append(format!("{message}\n"));
                    emitter(UninstallProgress {
                        state: OperationState::Running,
                        step: "Benutzerdaten".to_string(),
                        message: message.clone(),
                        log: log.lock().unwrap().snapshot(),
                        progress: Some(97),
                    });
                }
            };
            remove_leftovers_default(
                &package_ids,
                &request.leftover_ids,
                &preview.targets,
                Some(Arc::new(callback)),
            )
            .await?;
            completed_steps.push("Benutzerdaten bereinigt".to_string());
        }

        self.invalidate_all();
        let count = preview.targets.len();
        let message = format!(
            "{count} {}",
            if count == 1 {
                "Paket wurde"
            } else {
                "Pakete wurden"
            }
        );
        logger.success(&format!("{message} erfolgreich tief deinstalliert."));
        Ok(UninstallExecuteResult::Success {
            message: "Deinstallation abgeschlossen.".to_string(),
        })
    }

    async fn run_root_step(
        &self,
        step: &RootStep,
        logger: &Logger,
        completed_steps: &mut Vec<String>,
    ) -> Result<()> {
        logger.update(step.step, "Administratorrechte werden über pkexec angefordert. Falls ein Systemdialog erscheint, bestätige ihn.", Some(step.start_progress));
        let emitter = logger.emitter.clone();
        let log = logger.log.clone();
        let step_name = step.step.to_string();
        let running_message = step.running_message.to_string();
        let start_progress = step.start_progress;
        let done_progress = step.done_progress;
        let options = CommandOptions::default()
            .with_timeout(step.timeout)
            .with_max_buffer(32 * 1024 * 1024)
            .on_stdout({
                let emitter = emitter.clone();
                let log = log.clone();
                let step_name = step_name.clone();
                let running_message = running_message.clone();
                move |chunk| {
                    log.lock().unwrap().append(chunk);
                    emitter(UninstallProgress {
                        state: OperationState::Running,
                        step: step_name.clone(),
                        message: running_message.clone(),
                        log: log.lock().unwrap().snapshot(),
                        progress: Some((start_progress + 15).min(done_progress.saturating_sub(2))),
                    });
                }
            })
            .on_stderr({
                let emitter = emitter.clone();
                let log = log.clone();
                let step_name = step_name.clone();
                let running_message = running_message.clone();
                move |chunk| {
                    log.lock().unwrap().append(chunk);
                    emitter(UninstallProgress {
                        state: OperationState::Running,
                        step: step_name.clone(),
                        message: running_message.clone(),
                        log: log.lock().unwrap().snapshot(),
                        progress: Some((start_progress + 15).min(done_progress.saturating_sub(2))),
                    });
                }
            });
        let result = run_successful("/usr/bin/pkexec", &step.args, options).await;
        if let Err(error) = result {
            if is_pkexec_cancelled(&error) {
                return Err(crate::Error::message(
                    "Die Administratoranfrage wurde abgebrochen. Es wurde kein Benutzerdatenordner gelöscht.",
                ));
            }
            return Err(error);
        }
        if !completed_steps
            .iter()
            .any(|label| label == &step.done_label)
        {
            completed_steps.push(step.done_label.clone());
        }
        if step.invalidate_packages {
            self.packages.invalidate();
        }
        if step.invalidate_repositories {
            self.repositories.invalidate();
        }
        logger.update(
            step.step,
            &format!("{}.", step.done_label),
            Some(step.done_progress),
        );
        Ok(())
    }

    fn invalidate_all(&self) {
        self.packages.invalidate();
        self.repositories.invalidate();
        self.residues.invalidate();
        self.autoremove.invalidate();
    }
}

struct RootStep {
    step: &'static str,
    running_message: &'static str,
    start_progress: u8,
    done_progress: u8,
    done_label: String,
    args: Vec<String>,
    timeout: Duration,
    invalidate_packages: bool,
    invalidate_repositories: bool,
}

#[derive(Default)]
struct LogState {
    chunks: Vec<String>,
    chars: usize,
}

impl LogState {
    fn append(&mut self, chunk: String) {
        self.chars += chunk.len();
        self.chunks.push(chunk);
        while self.chars > 50_000 && self.chunks.len() > 1 {
            if let Some(removed) = self.chunks.first() {
                self.chars = self.chars.saturating_sub(removed.len());
            }
            self.chunks.remove(0);
        }
    }

    fn snapshot(&self) -> Vec<String> {
        let start = self.chunks.len().saturating_sub(20_000);
        self.chunks[start..].to_vec()
    }
}

struct Logger {
    emitter: ProgressEmitter,
    log: Arc<Mutex<LogState>>,
}

impl Logger {
    fn new(emitter: ProgressEmitter) -> Self {
        Self {
            emitter,
            log: Arc::new(Mutex::new(LogState::default())),
        }
    }

    fn update(&self, step: &str, message: &str, progress: Option<u8>) {
        let log = self.log.lock().unwrap().snapshot();
        (self.emitter)(UninstallProgress {
            state: OperationState::Running,
            step: step.to_string(),
            message: message.to_string(),
            log,
            progress,
        });
    }

    fn success(&self, message: &str) {
        let log = self.log.lock().unwrap().snapshot();
        (self.emitter)(UninstallProgress {
            state: OperationState::Success,
            step: "Abgeschlossen".to_string(),
            message: message.to_string(),
            log,
            progress: Some(100),
        });
    }

    fn error(&self, message: &str) {
        let log = self.log.lock().unwrap().snapshot();
        (self.emitter)(UninstallProgress {
            state: OperationState::Error,
            step: "Fehler".to_string(),
            message: message.to_string(),
            log,
            progress: None,
        });
    }
}
