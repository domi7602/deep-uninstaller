use crate::{
    Result,
    command::{CommandOptions, OutputCallback, command_exists, run_successful},
    models::{RepositoryCandidate, RepositoryRemovalResult, RepositoryScanResult},
    system::utc_now,
};
use regex::Regex;
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    path::{Component, Path, PathBuf},
    sync::LazyLock,
    time::{Duration, Instant},
};
use tokio::sync::Mutex;
use url::Url;

const CACHE_TTL: Duration = Duration::from_secs(60);

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SourcePaths {
    pub main_file: PathBuf,
    pub sources_dir: PathBuf,
    pub keyring_dirs: Vec<PathBuf>,
}

impl Default for SourcePaths {
    fn default() -> Self {
        Self {
            main_file: PathBuf::from("/etc/apt/sources.list"),
            sources_dir: PathBuf::from("/etc/apt/sources.list.d"),
            keyring_dirs: vec![
                PathBuf::from("/usr/share/keyrings"),
                PathBuf::from("/etc/apt/keyrings"),
            ],
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SourceFormat {
    List,
    Deb822,
}

#[derive(Clone, Debug)]
pub struct RawSourceEntry {
    pub file: PathBuf,
    pub format: SourceFormat,
    pub source_type: String,
    pub uri: String,
    pub suites: Vec<String>,
    pub components: Vec<String>,
    pub keyrings: Vec<PathBuf>,
    pub official: bool,
}

#[derive(Clone, Debug, Default)]
pub struct ScanOptions {
    pub policy_output: Option<String>,
    pub installed_packages: Option<Vec<String>>,
    pub force: bool,
}

#[derive(Clone)]
struct Cached<T> {
    value: T,
    expires_at: Instant,
}

#[derive(Default)]
struct CacheState {
    scan: Option<Cached<RepositoryScanResult>>,
    origins: Option<Cached<HashMap<String, Vec<String>>>>,
}

pub struct RepositoryService {
    paths: SourcePaths,
    state: Mutex<CacheState>,
}

impl RepositoryService {
    pub fn new(paths: SourcePaths) -> Self {
        Self {
            paths,
            state: Mutex::new(CacheState::default()),
        }
    }

    pub fn invalidate(&self) {
        if let Ok(mut state) = self.state.try_lock() {
            *state = CacheState::default();
        }
    }

    pub async fn scan(&self, options: ScanOptions) -> Result<RepositoryScanResult> {
        let custom = options.policy_output.is_some() || self.paths != SourcePaths::default();
        let mut state = self.state.lock().await;
        if options.force {
            state.scan = None;
            state.origins = None;
        } else if !custom
            && let Some(cached) = &state.scan
            && cached.expires_at > Instant::now()
        {
            return Ok(cached.value.clone());
        }

        let entries = load_source_entries(&self.paths).await;
        let has_third_party = entries.iter().any(|entry| !entry.official);
        let origins = if has_third_party {
            self.load_installed_origins(&options, &mut state).await?
        } else {
            HashMap::new()
        };
        let result = build_scan(&entries, &self.paths, &origins);
        if !custom {
            state.scan = Some(Cached {
                value: result.clone(),
                expires_at: Instant::now() + CACHE_TTL,
            });
        }
        Ok(result)
    }

    async fn load_installed_origins(
        &self,
        options: &ScanOptions,
        state: &mut CacheState,
    ) -> Result<HashMap<String, Vec<String>>> {
        if let Some(output) = &options.policy_output {
            return Ok(parse_policy_output(output));
        }
        if let Some(cached) = &state.origins
            && cached.expires_at > Instant::now()
        {
            return Ok(cached.value.clone());
        }

        let names = if let Some(names) = &options.installed_packages {
            names.clone()
        } else {
            if !command_exists("/usr/bin/dpkg-query").await {
                return Ok(HashMap::new());
            }
            let field = |name: &str| format!("{}{{{}}}", "$", name);
            let query_format = format!("{}\n", field("binary:Package"));
            let query = run_successful(
                Path::new("/usr/bin/dpkg-query"),
                &["-W".to_string(), format!("-f={query_format}")],
                CommandOptions::default().with_max_buffer(16 * 1024 * 1024),
            )
            .await?;
            query.stdout.lines().map(str::to_string).collect()
        };
        let packages = unique(
            names
                .iter()
                .map(|name| name.split(':').next().unwrap_or(name).to_string())
                .collect(),
        );
        if packages.is_empty() {
            return Ok(HashMap::new());
        }

        let policy = run_successful(
            Path::new("/usr/bin/apt-cache"),
            &std::iter::once("policy".to_string())
                .chain(packages)
                .collect::<Vec<_>>(),
            CommandOptions::default()
                .with_timeout(Duration::from_secs(180))
                .with_max_buffer(64 * 1024 * 1024),
        )
        .await?;
        let result = parse_policy_output(&policy.stdout);
        state.origins = Some(Cached {
            value: result.clone(),
            expires_at: Instant::now() + CACHE_TTL,
        });
        Ok(result)
    }

    pub async fn build_removal_plan(&self, ids: &[String]) -> Result<RepositoryRemovalPlan> {
        let valid_ids = validate_repository_ids(ids)?;
        let entries = load_source_entries(&self.paths).await;
        let scan = build_scan(&entries, &self.paths, &HashMap::new());
        let by_id: HashMap<String, RepositoryCandidate> = scan
            .repositories
            .into_iter()
            .map(|repo| (repo.id.clone(), repo))
            .collect();
        let mut chosen = Vec::new();
        for id in valid_ids {
            let repo = by_id.get(&id).ok_or_else(|| crate::Error::message("Eine ausgewählte Paketquelle existiert nicht mehr. Bitte liste die Quellen neu."))?;
            if !repo.removable {
                return Err(crate::Error::message(format!(
                    "Paketquelle {} kann nicht automatisch entfernt werden: {}",
                    repo.label,
                    repo.blocked_reason
                        .as_deref()
                        .unwrap_or("unbekannter Grund")
                )));
            }
            if !is_allowed_source_file(&repo.file, &self.paths) {
                return Err(crate::Error::message(format!(
                    "Sicherheitsabbruch: {} ist kein erlaubter Quellpfad.",
                    repo.file.display()
                )));
            }
            chosen.push(repo.clone());
        }

        let files_to_delete: HashSet<PathBuf> =
            chosen.iter().map(|repo| repo.file.clone()).collect();
        let refs = keyring_references(&entries);
        let keyring_candidates = unique(
            chosen
                .iter()
                .flat_map(|repo| repo.keyrings.clone())
                .collect(),
        );
        let keyrings: Vec<PathBuf> = keyring_candidates
            .into_iter()
            .filter(|keyring| {
                if !keyring.is_absolute() {
                    return false;
                }
                let allowed = self
                    .paths
                    .keyring_dirs
                    .iter()
                    .any(|dir| keyring.parent() == Some(dir.as_path()));
                if !allowed {
                    return false;
                }
                let remaining_refs = refs
                    .get(keyring)
                    .into_iter()
                    .flatten()
                    .filter(|file| !files_to_delete.contains(*file))
                    .count();
                remaining_refs == 0
            })
            .collect();

        let mut files = Vec::new();
        for file in files_to_delete {
            if path_exists(&file).await {
                files.push(file);
            }
        }
        let mut existing_keyrings = Vec::new();
        for keyring in keyrings {
            if path_exists(&keyring).await {
                existing_keyrings.push(keyring);
            }
        }
        files.sort();
        existing_keyrings.sort();
        Ok(RepositoryRemovalPlan {
            files,
            keyrings: existing_keyrings,
            repositories: chosen,
        })
    }

    pub async fn remove(
        &self,
        ids: &[String],
        on_log: Option<OutputCallback>,
    ) -> Result<RepositoryRemovalResult> {
        let plan = self.build_removal_plan(ids).await?;
        if plan.files.is_empty() && plan.keyrings.is_empty() {
            return Ok(RepositoryRemovalResult::default());
        }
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
        if let Some(callback) = &on_log {
            callback(format!("pkexec /usr/bin/rm {}\n", args.join(" ")));
        }
        let mut options = CommandOptions::default().with_timeout(Duration::from_secs(120));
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
        if let Some(callback) = on_log {
            callback(format!(
                "{} Paketquelldatei(en) und {} Schlüsseldatei(en) entfernt.\n",
                plan.files.len(),
                plan.keyrings.len()
            ));
        }
        Ok(RepositoryRemovalResult {
            removed_files: plan.files,
            removed_keyrings: plan.keyrings,
        })
    }
}

#[derive(Clone, Debug)]
pub struct RepositoryRemovalPlan {
    pub files: Vec<PathBuf>,
    pub keyrings: Vec<PathBuf>,
    pub repositories: Vec<RepositoryCandidate>,
}

static LIST_PATTERN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(deb(?:-src)?)\s+(?:\[([^\]]*)\]\s+)?(\S+)\s+(.+)$")
        .expect("Paketquellen-Regex muss gültig sein")
});
static SIGNED_BY_PATTERN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?:^|\s)signed-by=(?:"([^"]+)"|'([^']+)'|([^\s]+))"#)
        .expect("signed-by-Regex muss gültig sein")
});
static POLICY_HEADER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(\S+):$").expect("Policy-Header-Regex muss gültig sein"));
static POLICY_INSTALLED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s+Installed:\s+(.*)$").expect("Installed-Regex muss gültig sein")
});
static POLICY_ORIGIN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s+\d+\s+(https?://\S+)").expect("Herkunfts-Regex muss gültig sein")
});
static REPOSITORY_ID: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^repo:[a-f0-9]{16}$").expect("Paketquellen-ID-Regex muss gültig sein")
});

pub fn parse_list_content(file: PathBuf, content: &str) -> Vec<RawSourceEntry> {
    let mut entries = Vec::new();
    for raw_line in content.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let Some(captures) = LIST_PATTERN.captures(line) else {
            continue;
        };
        let fields: Vec<&str> = captures[4].split_whitespace().collect();
        if fields.is_empty() {
            continue;
        }
        entries.push(RawSourceEntry {
            file: file.clone(),
            format: SourceFormat::List,
            source_type: captures[1].to_string(),
            uri: captures[3].to_string(),
            suites: vec![fields[0].to_string()],
            components: fields[1..].iter().map(|value| value.to_string()).collect(),
            keyrings: parse_signed_by(captures.get(2).map(|value| value.as_str())),
            official: false,
        });
    }
    entries
}

pub fn parse_deb822_content(file: PathBuf, content: &str) -> Vec<RawSourceEntry> {
    let mut entries = Vec::new();
    for stanza in stanzas(content) {
        let mut fields: HashMap<String, String> = HashMap::new();
        let mut current_key = String::new();
        for raw_line in stanza.lines() {
            if raw_line.trim().is_empty() {
                continue;
            }
            if (raw_line.starts_with(' ') || raw_line.starts_with('\t')) && !current_key.is_empty()
            {
                if let Some(value) = fields.get_mut(&current_key) {
                    value.push(' ');
                    value.push_str(raw_line.trim());
                }
                continue;
            }
            let Some((key, value)) = raw_line.split_once(':') else {
                continue;
            };
            let key = key.trim().to_ascii_lowercase();
            if key.is_empty() {
                continue;
            }
            current_key = key.clone();
            fields.insert(key, value.trim().to_string());
        }

        let source_type = fields
            .get("types")
            .or_else(|| fields.get("type"))
            .cloned()
            .unwrap_or_default();
        let enabled = fields
            .get("enabled")
            .map(|value| value.to_ascii_lowercase())
            .as_deref()
            != Some("no");
        if !source_type.split_whitespace().any(|value| value == "deb") || !enabled {
            continue;
        }
        let uris: Vec<String> = unique(
            fields
                .get("uris")
                .or_else(|| fields.get("uri"))
                .map(|value| value.split_whitespace().collect())
                .unwrap_or_default(),
        )
        .into_iter()
        .map(str::to_string)
        .collect();
        let suites: Vec<String> = fields
            .get("suites")
            .map(|value| value.split_whitespace().map(str::to_string).collect())
            .unwrap_or_default();
        let components: Vec<String> = fields
            .get("components")
            .map(|value| value.split_whitespace().map(str::to_string).collect())
            .unwrap_or_default();
        let keyrings: Vec<PathBuf> = unique(
            fields
                .get("signed-by")
                .map(|value| {
                    value
                        .split([',', ' ', '\t'])
                        .filter(|value| !value.is_empty())
                        .collect()
                })
                .unwrap_or_default(),
        )
        .into_iter()
        .filter(|value| Path::new(value).is_absolute())
        .map(PathBuf::from)
        .collect();

        for uri in uris {
            entries.push(RawSourceEntry {
                file: file.clone(),
                format: SourceFormat::Deb822,
                source_type: "deb".to_string(),
                uri,
                suites: suites.clone(),
                components: components.clone(),
                keyrings: keyrings.clone(),
                official: false,
            });
        }
    }
    entries
}

fn stanzas(content: &str) -> Vec<&str> {
    let mut stanzas = Vec::new();
    let mut start = 0;
    let mut offset = 0;
    for line in content.split_inclusive('\n') {
        if line.trim().is_empty() {
            if offset > start {
                stanzas.push(&content[start..offset]);
            }
            start = offset + line.len();
        }
        offset += line.len();
    }
    if start < content.len() {
        stanzas.push(&content[start..]);
    }
    stanzas
}

pub fn parse_source_content(file: PathBuf, content: &str) -> Vec<RawSourceEntry> {
    if has_extension(&file, "sources") {
        parse_deb822_content(file, content)
    } else {
        parse_list_content(file, content)
    }
}

pub fn parse_policy_output(output: &str) -> HashMap<String, Vec<String>> {
    let mut result: HashMap<String, Vec<String>> = HashMap::new();
    let mut package: Option<String> = None;
    let mut installed = false;
    let mut in_installed_version = false;

    for line in output.lines() {
        if let Some(captures) = POLICY_HEADER.captures(line) {
            package = Some(captures[1].to_string());
            installed = false;
            in_installed_version = false;
            continue;
        }
        let Some(current_package) = &package else {
            continue;
        };
        if let Some(captures) = POLICY_INSTALLED.captures(line) {
            installed = !captures[1]
                .trim()
                .to_ascii_lowercase()
                .starts_with("(none)");
            continue;
        }
        if !installed {
            continue;
        }
        if line.trim_start().starts_with("***") {
            in_installed_version = true;
            continue;
        }
        if is_version_line(line) {
            in_installed_version = false;
            continue;
        }
        if !in_installed_version {
            continue;
        }
        if let Some(captures) = POLICY_ORIGIN.captures(line) {
            let origins = result.entry(current_package.clone()).or_default();
            let origin = captures[1].to_string();
            if !origins.contains(&origin) {
                origins.push(origin);
            }
        }
    }
    result
}

fn is_version_line(line: &str) -> bool {
    let spaces = line
        .chars()
        .take_while(|character| *character == ' ')
        .count();
    (1..=6).contains(&spaces)
        && line
            .chars()
            .nth(spaces)
            .is_some_and(|character| !character.is_whitespace())
}

async fn load_source_entries(paths: &SourcePaths) -> Vec<RawSourceEntry> {
    let mut entries = Vec::new();
    if let Ok(content) = tokio::fs::read_to_string(&paths.main_file).await {
        entries.extend(parse_source_content(paths.main_file.clone(), &content));
    }

    let mut files = Vec::new();
    if let Ok(mut directory) = tokio::fs::read_dir(&paths.sources_dir).await {
        while let Ok(Some(entry)) = directory.next_entry().await {
            let path = entry.path();
            if has_extension(&path, "list") || has_extension(&path, "sources") {
                files.push(path);
            }
        }
    }
    files.sort();
    for file in files {
        if let Ok(content) = tokio::fs::read_to_string(&file).await {
            entries.extend(parse_source_content(file, &content));
        }
    }

    for entry in &mut entries {
        entry.official = entry.file == paths.main_file
            || entry
                .file
                .file_name()
                .is_some_and(|name| name == "official-package-repositories.list")
            || host_of(&entry.uri).is_some_and(|host| is_official_host(&host));
    }
    entries
}

fn parse_signed_by(options: Option<&str>) -> Vec<PathBuf> {
    let Some(options) = options else {
        return Vec::new();
    };
    let Some(captures) = SIGNED_BY_PATTERN.captures(options) else {
        return Vec::new();
    };
    let raw = captures
        .get(1)
        .or_else(|| captures.get(2))
        .or_else(|| captures.get(3))
        .map(|value| value.as_str())
        .unwrap_or("");
    unique(
        raw.split([',', ' ', '\t'])
            .filter(|value| !value.is_empty())
            .map(|value| value.trim_matches(['\'', '"']).to_string())
            .collect(),
    )
    .into_iter()
    .filter(|value| Path::new(value).is_absolute())
    .map(PathBuf::from)
    .collect()
}

fn host_of(uri: &str) -> Option<String> {
    Url::parse(uri).ok()?.host_str().map(str::to_string)
}

fn is_official_host(host: &str) -> bool {
    let host = host.to_ascii_lowercase();
    ["ubuntu.com", "linuxmint.com", "canonical.com"]
        .iter()
        .any(|domain| host == *domain || host.ends_with(&format!(".{domain}")))
}

fn build_scan(
    entries: &[RawSourceEntry],
    paths: &SourcePaths,
    origins: &HashMap<String, Vec<String>>,
) -> RepositoryScanResult {
    let mut by_file: HashMap<PathBuf, Vec<&RawSourceEntry>> = HashMap::new();
    for entry in entries {
        by_file.entry(entry.file.clone()).or_default().push(entry);
    }
    let refs = keyring_references(entries);
    let mut repositories = Vec::new();

    for (file, file_entries) in by_file {
        let third_party: Vec<&RawSourceEntry> = file_entries
            .iter()
            .copied()
            .filter(|entry| !entry.official)
            .collect();
        if third_party.is_empty() {
            continue;
        }
        let has_official_entries = file_entries.iter().any(|entry| entry.official);
        let uris = unique(third_party.iter().map(|entry| entry.uri.clone()).collect());
        let suites = unique(
            third_party
                .iter()
                .flat_map(|entry| entry.suites.clone())
                .collect(),
        );
        let components = unique(
            third_party
                .iter()
                .flat_map(|entry| entry.components.clone())
                .collect(),
        );
        let keyrings = unique(
            third_party
                .iter()
                .flat_map(|entry| entry.keyrings.clone())
                .collect(),
        );
        let hosts = unique(
            uris.iter()
                .map(|uri| host_of(uri).unwrap_or_else(|| uri.clone()))
                .collect(),
        );
        let shared_keyrings: Vec<PathBuf> = keyrings
            .iter()
            .filter(|keyring| {
                refs.get(*keyring)
                    .is_some_and(|files| files.iter().any(|ref_file| ref_file != &file))
            })
            .cloned()
            .collect();

        let mut removable = true;
        let mut blocked_reason = None;
        if !is_allowed_source_file(&file, paths) {
            removable = false;
            blocked_reason = Some("Die Datei liegt nicht in /etc/apt/sources.list.d und wird nicht automatisch gelöscht.".to_string());
        } else if has_official_entries {
            removable = false;
            blocked_reason = Some(
                "Die Datei enthält auch offizielle Quellen. Bitte entferne den Eintrag manuell."
                    .to_string(),
            );
        }

        let used_by = used_by_repository(&uris, origins);
        repositories.push(RepositoryCandidate {
            id: format!(
                "repo:{}",
                &hex::encode(Sha256::digest(file.to_string_lossy().as_bytes()))[..16]
            ),
            label: hosts.join(", "),
            file,
            uris,
            suites,
            components,
            keyrings,
            shared_keyrings,
            used_by,
            removable,
            blocked_reason,
        });
    }

    repositories.sort_by_key(|first| first.label.to_lowercase());
    RepositoryScanResult {
        repositories,
        source_count: entries.len(),
        scanned_at: utc_now(),
    }
}

fn used_by_repository(uris: &[String], origins: &HashMap<String, Vec<String>>) -> Vec<String> {
    let mut used = Vec::new();
    for (package, origin_list) in origins {
        if origin_list.iter().any(|origin| {
            uris.iter()
                .any(|uri| origin_matches_repository(origin, uri))
        }) {
            used.push(package.clone());
        }
    }
    used.sort();
    used
}

fn origin_matches_repository(origin: &str, uri: &str) -> bool {
    let origin = origin.trim().trim_end_matches('/');
    let uri = uri.trim().trim_end_matches('/');
    origin == uri || origin.starts_with(&format!("{uri}/"))
}

fn keyring_references(entries: &[RawSourceEntry]) -> HashMap<PathBuf, HashSet<PathBuf>> {
    let mut refs: HashMap<PathBuf, HashSet<PathBuf>> = HashMap::new();
    for entry in entries {
        for keyring in &entry.keyrings {
            refs.entry(keyring.clone())
                .or_default()
                .insert(entry.file.clone());
        }
    }
    refs
}

fn is_allowed_source_file(file: &Path, paths: &SourcePaths) -> bool {
    file.is_absolute()
        && !contains_parent_dir(file)
        && file.parent() == Some(paths.sources_dir.as_path())
        && (has_extension(file, "list") || has_extension(file, "sources"))
}

fn contains_parent_dir(path: &Path) -> bool {
    path.components()
        .any(|component| matches!(component, Component::ParentDir | Component::Prefix(_)))
}

fn validate_repository_ids(ids: &[String]) -> Result<Vec<String>> {
    if ids.is_empty() || ids.len() > 20 {
        return Err(crate::Error::validation(
            "Bitte wähle zwischen einer und 20 Paketquellen aus.",
        ));
    }
    let mut unique_ids = Vec::new();
    for id in ids {
        if !REPOSITORY_ID.is_match(id) {
            return Err(crate::Error::validation(format!(
                "Ungültige Paketquellen-Kennung: {id}"
            )));
        }
        if !unique_ids.contains(id) {
            unique_ids.push(id.clone());
        }
    }
    Ok(unique_ids)
}

async fn path_exists(path: &Path) -> bool {
    tokio::fs::symlink_metadata(path).await.is_ok()
}

fn unique<T: std::hash::Hash + Eq + Clone>(values: Vec<T>) -> Vec<T> {
    let mut seen = HashSet::new();
    let mut result = Vec::with_capacity(values.len());
    for value in values {
        if seen.insert(value.clone()) {
            result.push(value);
        }
    }
    result
}

fn has_extension(path: &Path, extension: &str) -> bool {
    path.extension()
        .and_then(|value| value.to_str())
        .is_some_and(|value| value.eq_ignore_ascii_case(extension))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_list_and_deb822_sources() {
        let list = parse_list_content(
            PathBuf::from("/etc/apt/sources.list.d/example.list"),
            "deb [signed-by=/usr/share/keyrings/example.gpg] https://example.com/linux stable main
",
        );
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].uri, "https://example.com/linux");
        assert_eq!(
            list[0].keyrings,
            vec![PathBuf::from("/usr/share/keyrings/example.gpg")]
        );

        let deb822 = parse_deb822_content(
            PathBuf::from("/etc/apt/sources.list.d/example.sources"),
            "Types: deb
URIs: https://example.com/linux
Suites: stable
Components: main
Signed-By: /etc/apt/keyrings/example.gpg
",
        );
        assert_eq!(deb822.len(), 1);
        assert_eq!(deb822[0].suites, vec!["stable"]);
    }

    #[test]
    fn reads_only_installed_policy_origins() {
        let output = "firefox:amd64:
  Installed: 1.0
  Candidate: 2.0
  Version table:
 *** 1.0 500
        500 https://example.com/linux stable/main amd64 Packages
        100 /var/lib/dpkg/status
     2.0 500
        500 https://other.example/linux stable/main amd64 Packages
";
        let origins = parse_policy_output(output);
        assert_eq!(
            origins.get("firefox:amd64").unwrap(),
            &vec!["https://example.com/linux".to_string()]
        );
    }

    #[test]
    fn detects_official_hosts() {
        assert!(is_official_host("archive.ubuntu.com"));
        assert!(is_official_host("packages.linuxmint.com"));
        assert!(!is_official_host("example.com"));
    }
}
