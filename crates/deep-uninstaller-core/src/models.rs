use crate::Error;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Ord, PartialOrd, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PackageSource {
    Apt,
    Flatpak,
    Snap,
}

impl PackageSource {
    pub const ALL: [Self; 3] = [Self::Apt, Self::Flatpak, Self::Snap];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Apt => "apt",
            Self::Flatpak => "flatpak",
            Self::Snap => "snap",
        }
    }
}

impl std::fmt::Display for PackageSource {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.as_str())
    }
}

impl std::str::FromStr for PackageSource {
    type Err = Error;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value {
            "apt" => Ok(Self::Apt),
            "flatpak" => Ok(Self::Flatpak),
            "snap" => Ok(Self::Snap),
            _ => Err(crate::Error::validation(format!(
                "Unbekannte Paketquelle: {value}"
            ))),
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PackageKind {
    Application,
    Library,
    System,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LeftoverKind {
    Config,
    Data,
    Cache,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledPackage {
    pub id: String,
    pub source: PackageSource,
    pub name: String,
    pub display_name: String,
    pub description: String,
    pub version: String,
    pub architecture: String,
    pub size_bytes: u64,
    pub section: String,
    pub homepage: String,
    pub kind: PackageKind,
    pub is_mint_standard: bool,
    pub is_manual: bool,
    pub is_essential: bool,
    pub is_protected: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon_path: Option<PathBuf>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub installed_at: Option<String>,
}

#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AptCacheInfo {
    pub file_count: u64,
    pub size_bytes: u64,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageListResult {
    pub packages: Vec<InstalledPackage>,
    pub available_sources: std::collections::BTreeMap<PackageSource, bool>,
    pub scanned_at: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LeftoverCandidate {
    pub id: String,
    pub package_id: String,
    pub path: PathBuf,
    pub label: String,
    pub kind: LeftoverKind,
    pub size_bytes: u64,
    pub shared: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryCandidate {
    pub id: String,
    pub label: String,
    pub file: PathBuf,
    pub uris: Vec<String>,
    pub suites: Vec<String>,
    pub components: Vec<String>,
    pub keyrings: Vec<PathBuf>,
    pub shared_keyrings: Vec<PathBuf>,
    pub used_by: Vec<String>,
    pub removable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blocked_reason: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryScanResult {
    pub repositories: Vec<RepositoryCandidate>,
    pub source_count: usize,
    pub scanned_at: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryRemovalResult {
    pub removed_files: Vec<PathBuf>,
    pub removed_keyrings: Vec<PathBuf>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigResidue {
    pub id: String,
    pub name: String,
    pub version: String,
    pub summary: String,
    pub files: Vec<PathBuf>,
    pub file_count: u64,
    pub size_bytes: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResidueScanResult {
    pub residues: Vec<ConfigResidue>,
    pub scanned_at: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResiduePurgeResult {
    pub removed: Vec<String>,
    pub freed_bytes: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UninstallPreview {
    pub preview_id: String,
    pub package_ids: Vec<String>,
    pub targets: Vec<InstalledPackage>,
    pub removed_packages: Vec<String>,
    pub leftovers: Vec<LeftoverCandidate>,
    pub repositories: Vec<RepositoryCandidate>,
    pub commands: Vec<String>,
    pub warnings: Vec<String>,
    pub blocked: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UninstallRequest {
    pub preview_id: String,
    pub package_ids: Vec<String>,
    pub leftover_ids: Vec<String>,
    pub repository_ids: Vec<String>,
    pub clean_cache: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "success", rename_all = "camelCase")]
pub enum UninstallExecuteResult {
    #[serde(rename = "true")]
    Success { message: String },
    #[serde(rename = "false")]
    Failure {
        message: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        updated_preview: Option<UninstallPreview>,
    },
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OperationState {
    Running,
    Success,
    Error,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UninstallProgress {
    pub state: OperationState,
    pub step: String,
    pub message: String,
    pub log: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub progress: Option<u8>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoremoveCandidate {
    pub name: String,
    pub version: String,
    pub size_bytes: u64,
    pub summary: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoremoveScanResult {
    pub preview_id: String,
    pub packages: Vec<AutoremoveCandidate>,
    pub total_bytes: u64,
    pub blocked: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blocked_reason: Option<String>,
    pub scanned_at: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoremoveRemovalResult {
    pub removed: Vec<String>,
    pub freed_bytes: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum AutoremoveExecuteResult {
    Removed(AutoremoveRemovalResult),
    UpdatedScan { updated_scan: AutoremoveScanResult },
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemInfo {
    pub platform: String,
    pub arch: String,
    pub os_name: String,
    pub os_version: String,
    pub desktop: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalInstallPreview {
    pub id: String,
    pub name: String,
    pub archive_path: PathBuf,
    pub archive_name: String,
    pub sha256: String,
    pub file_count: u64,
    pub total_bytes: u64,
    pub entrypoint_relative: PathBuf,
    pub target_dir: PathBuf,
    pub desktop_entry: PathBuf,
    pub manifest_path: PathBuf,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon_relative: Option<PathBuf>,
    pub warnings: Vec<String>,
    pub blocked: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub block_reason: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalApp {
    pub id: String,
    pub name: String,
    pub installed_at: String,
    pub target_dir: PathBuf,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub desktop_entry: Option<PathBuf>,
    pub entrypoint: PathBuf,
    pub source_archive: String,
    pub sha256: String,
    pub file_count: u64,
    pub total_bytes: u64,
    pub available: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalAppListResult {
    pub apps: Vec<LocalApp>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalInstallResult {
    pub app: LocalApp,
    pub message: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalAppRemovalResult {
    pub id: String,
    pub name: String,
    pub freed_bytes: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalInstallProgress {
    pub state: OperationState,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub progress: Option<u8>,
}
