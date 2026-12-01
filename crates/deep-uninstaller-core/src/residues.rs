use crate::{
    Result,
    command::{CommandOptions, OutputCallback, map_concurrent, run_successful},
    models::{ConfigResidue, PackageSource, ResiduePurgeResult, ResidueScanResult},
    packages::PackageService,
    protection::{is_protected_package, validate_package_name},
    system::{dpkg_default_arch, utc_now},
};
use regex::Regex;
use std::{
    path::{Path, PathBuf},
    sync::LazyLock,
    time::{Duration, Instant},
};
use tokio::sync::Mutex;

const CACHE_TTL: Duration = Duration::from_secs(30);

#[derive(Clone)]
struct Cached {
    value: ResidueScanResult,
    expires_at: Instant,
}

#[derive(Default)]
pub struct ResidueService {
    state: Mutex<Option<Cached>>,
}

impl ResidueService {
    pub fn invalidate(&self) {
        if let Ok(mut state) = self.state.try_lock() {
            *state = None;
        }
    }

    pub async fn list(&self, force: bool) -> Result<ResidueScanResult> {
        let mut state = self.state.lock().await;
        if force {
            *state = None;
        } else if let Some(cached) = &*state
            && cached.expires_at > Instant::now()
        {
            return Ok(cached.value.clone());
        }
        let result = ResidueScanResult {
            residues: self.build_residues().await?,
            scanned_at: utc_now(),
        };
        *state = Some(Cached {
            value: result.clone(),
            expires_at: Instant::now() + CACHE_TTL,
        });
        Ok(result)
    }

    async fn build_residues(&self) -> Result<Vec<ConfigResidue>> {
        let field = |name: &str| format!("{}{{{}}}", "$", name);
        let format = [
            field("binary:Package"),
            field("db:Status-Abbrev"),
            field("Version"),
            field("binary:Summary"),
        ]
        .join("\t");
        let query_format = format!("{format}\n");
        let query = run_successful(
            Path::new("/usr/bin/dpkg-query"),
            &["-W".to_string(), format!("-f={query_format}")],
            CommandOptions::default().with_max_buffer(32 * 1024 * 1024),
        )
        .await?;
        let entries: Vec<ResidueStatusEntry> = parse_residue_status(&query.stdout)
            .into_iter()
            .filter(|entry| {
                entry.status.starts_with("rc")
                    && !is_protected_package(&entry.name, PackageSource::Apt, false, None)
            })
            .collect();

        let mut residues = map_concurrent(entries, 16, |entry| async move {
            let registered = registered_files_of(&entry.name).await;
            let measured = measure_files(&registered).await;
            ConfigResidue {
                id: format!("residue:{}", entry.name),
                name: entry.name,
                version: entry.version,
                summary: if entry.summary.is_empty() {
                    "Keine Beschreibung mehr vorhanden.".to_string()
                } else {
                    entry.summary
                },
                files: measured.files,
                file_count: measured.file_count,
                size_bytes: measured.size_bytes,
            }
        })
        .await;
        residues.sort_by_key(|first| first.name.to_lowercase());
        Ok(residues)
    }

    pub async fn purge(
        &self,
        ids: &[String],
        packages: &PackageService,
        on_log: Option<OutputCallback>,
    ) -> Result<ResiduePurgeResult> {
        let valid_ids = validate_residue_ids(ids)?;
        let scan = self.list(true).await?;
        let by_id = scan
            .residues
            .iter()
            .map(|residue| (residue.id.as_str(), residue))
            .collect::<std::collections::HashMap<_, _>>();
        let mut chosen = Vec::new();
        for id in valid_ids {
            let residue = by_id.get(id.as_str()).ok_or_else(|| {
                crate::Error::message(
                    "Ein ausgewählter Rest existiert nicht mehr. Bitte liste die Reste neu.",
                )
            })?;
            if is_protected_package(&residue.name, PackageSource::Apt, false, None) {
                return Err(crate::Error::message(format!(
                    "Geschützte Paketkonfiguration darf nicht entfernt werden: {}",
                    residue.name
                )));
            }
            chosen.push((*residue).clone());
        }

        let names: Vec<String> = chosen.iter().map(|residue| residue.name.clone()).collect();
        if let Some(callback) = &on_log {
            callback(format!(
                "pkexec /usr/bin/apt-get -y purge {}\n",
                names.join(" ")
            ));
        }
        let mut args = vec![
            "/usr/bin/env".to_string(),
            "DEBIAN_FRONTEND=noninteractive".to_string(),
            "/usr/bin/apt-get".to_string(),
            "-y".to_string(),
            "purge".to_string(),
        ];
        args.extend(names.iter().cloned());
        let mut options = CommandOptions::default()
            .with_timeout(Duration::from_secs(10 * 60))
            .with_max_buffer(16 * 1024 * 1024);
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
        run_successful(Path::new("/usr/bin/pkexec"), &args, options).await?;
        self.invalidate();
        packages.invalidate();
        let freed_bytes = chosen.iter().map(|residue| residue.size_bytes).sum();
        Ok(ResiduePurgeResult {
            removed: names,
            freed_bytes,
        })
    }
}

#[derive(Clone, Debug)]
pub struct ResidueStatusEntry {
    pub name: String,
    pub status: String,
    pub version: String,
    pub summary: String,
}

static RESIDUE_ID: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^residue:[a-z0-9][a-z0-9+.-]*(?::[a-z0-9][a-z0-9-]*)?$")
        .expect("Reste-ID-Regex muss gültig sein")
});

pub fn parse_residue_status(output: &str) -> Vec<ResidueStatusEntry> {
    let mut entries = Vec::new();
    for line in output.lines() {
        if line.trim().is_empty() {
            continue;
        }
        let fields: Vec<&str> = line.splitn(4, '\t').collect();
        if fields.len() < 2 || fields[0].is_empty() {
            continue;
        }
        entries.push(ResidueStatusEntry {
            name: fields[0].to_string(),
            status: fields[1].trim().to_string(),
            version: fields
                .get(2)
                .map(|value| value.trim())
                .filter(|value| !value.is_empty())
                .unwrap_or("—")
                .to_string(),
            summary: fields
                .get(3)
                .map(|value| value.trim())
                .unwrap_or("")
                .to_string(),
        });
    }
    entries
}

pub fn parse_registered_files(output: &str) -> Vec<PathBuf> {
    output
        .lines()
        .map(str::trim)
        .filter(|line| line.starts_with('/') && *line != "/")
        .map(PathBuf::from)
        .collect()
}

pub fn validate_residue_ids(ids: &[String]) -> Result<Vec<String>> {
    if ids.is_empty() || ids.len() > 50 {
        return Err(crate::Error::validation(
            "Bitte wähle zwischen einem und 50 Resten aus.",
        ));
    }
    let mut unique = Vec::new();
    for id in ids {
        if !RESIDUE_ID.is_match(id) {
            return Err(crate::Error::validation(format!(
                "Ungültige Reste-Kennung: {id}"
            )));
        }
        if !unique.contains(id) {
            unique.push(id.clone());
        }
    }
    Ok(unique)
}

async fn registered_files_of(name: &str) -> Vec<PathBuf> {
    if !validate_package_name(PackageSource::Apt, name) {
        return Vec::new();
    }
    let mut candidates = vec![PathBuf::from("/var/lib/dpkg/info").join(format!("{name}.list"))];
    if !name.contains(':') {
        candidates.push(
            PathBuf::from("/var/lib/dpkg/info")
                .join(format!("{name}:{}.list", dpkg_default_arch())),
        );
    }
    for path in candidates {
        if let Ok(content) = tokio::fs::read_to_string(path).await {
            return parse_registered_files(&content);
        }
    }
    if let Ok(result) = run_successful(
        Path::new("/usr/bin/dpkg-query"),
        &["-L".to_string(), name.to_string()],
        CommandOptions::default()
            .with_timeout(Duration::from_secs(30))
            .with_max_buffer(4 * 1024 * 1024),
    )
    .await
    {
        return parse_registered_files(&result.stdout);
    }
    Vec::new()
}

async fn measure_files(paths: &[PathBuf]) -> MeasuredFiles {
    let mut existing = Vec::new();
    let mut size_bytes = 0_u64;
    let mut file_count = 0_u64;
    for path in paths {
        let Ok(metadata) = tokio::fs::symlink_metadata(path).await else {
            continue;
        };
        if !metadata.is_file() && !metadata.file_type().is_symlink() {
            continue;
        }
        file_count += 1;
        size_bytes = size_bytes.saturating_add(metadata.len());
        if existing.len() < 100 {
            existing.push(path.clone());
        }
    }
    MeasuredFiles {
        files: existing,
        file_count,
        size_bytes,
    }
}

struct MeasuredFiles {
    files: Vec<PathBuf>,
    file_count: u64,
    size_bytes: u64,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_residue_status_and_files() {
        let entries = parse_residue_status("old-package\trc\t1.0\tOld package\n");
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].status, "rc");
        assert_eq!(
            parse_registered_files("/etc/old.conf\n/\nrelative\n"),
            vec![PathBuf::from("/etc/old.conf")]
        );
    }

    #[test]
    fn validates_residue_ids() {
        assert!(validate_residue_ids(&["residue:old-package:amd64".to_string()]).is_ok());
        assert!(validate_residue_ids(&["residue:../bad".to_string()]).is_err());
    }
}
