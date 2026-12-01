export type PackageSource = 'apt' | 'flatpak' | 'snap'
export type PackageKind = 'application' | 'library' | 'system'
export type LeftoverKind = 'config' | 'data' | 'cache'

export interface InstalledPackage {
  id: string
  source: PackageSource
  name: string
  displayName: string
  description: string
  version: string
  architecture: string
  sizeBytes: number
  section: string
  homepage: string
  kind: PackageKind
  isMintStandard: boolean
  isManual: boolean
  isEssential: boolean
  isProtected: boolean
  iconUrl?: string
  installedAt?: string
}

export interface AptCacheInfo {
  fileCount: number
  sizeBytes: number
}

export interface PackageListResult {
  packages: InstalledPackage[]
  availableSources: Record<PackageSource, boolean>
  scannedAt: string
}

export interface LeftoverCandidate {
  id: string
  packageId: string
  path: string
  label: string
  kind: LeftoverKind
  sizeBytes: number
  shared: boolean
  note?: string
}

/**
 * Eine Drittanbieter-Paketquelle, gruppiert pro Datei in /etc/apt/sources.list.d.
 * Nur Quellen, die nicht zu Ubuntu/Linux Mint gehören, werden geliefert.
 */
export interface RepositoryCandidate {
  id: string
  label: string
  file: string
  uris: string[]
  suites: string[]
  components: string[]
  keyrings: string[]
  /** Schlüssel, die auch von anderen, nicht zu entfernenden Quellen genutzt werden. */
  sharedKeyrings: string[]
  /** Installierte Pakete, deren installierte Version aus dieser Quelle stammt. */
  usedBy: string[]
  removable: boolean
  blockedReason?: string
}

export interface RepositoryScanResult {
  repositories: RepositoryCandidate[]
  sourceCount: number
  scannedAt: string
}

export interface RepositoryRemovalResult {
  removedFiles: string[]
  removedKeyrings: string[]
}

/** Paket im dpkg-Zustand "rc": deinstalliert, aber Eintrag/Konfiguration noch vorhanden. */
export interface ConfigResidue {
  id: string
  name: string
  version: string
  summary: string
  /** Noch vorhandene, vom Paket registrierte Dateien (maximal 100). */
  files: string[]
  fileCount: number
  sizeBytes: number
}

export interface ResidueScanResult {
  residues: ConfigResidue[]
  scannedAt: string
}

export interface ResiduePurgeResult {
  removed: string[]
  freedBytes: number
}

export interface UninstallPreview {
  previewId: string
  packageIds: string[]
  targets: InstalledPackage[]
  removedPackages: string[]
  leftovers: LeftoverCandidate[]
  repositories: RepositoryCandidate[]
  commands: string[]
  warnings: string[]
  blocked: boolean
}

export interface UninstallRequest {
  previewId: string
  packageIds: string[]
  leftoverIds: string[]
  repositoryIds: string[]
  cleanCache: boolean
}

export type UninstallExecuteResult =
  | { success: true; message: string }
  | { success: false; message: string; updatedPreview?: UninstallPreview }

export type UninstallProgress = {
  state: 'running' | 'success' | 'error'
  step: string
  message: string
  log: string[]
  progress?: number
}

export interface AutoremoveCandidate {
  name: string
  version: string
  sizeBytes: number
  summary: string
}

export interface AutoremoveScanResult {
  previewId: string
  packages: AutoremoveCandidate[]
  totalBytes: number
  blocked: boolean
  blockedReason?: string
  scannedAt: string
}

export interface AutoremoveRemovalResult {
  removed: string[]
  freedBytes: number
}

export type AutoremoveExecuteResult =
  | AutoremoveRemovalResult
  | { updatedScan: AutoremoveScanResult }

export interface SystemInfo {
  platform: string
  arch: string
  osName: string
  osVersion: string
  desktop: string
}

export interface LocalInstallPreview {
  id: string
  name: string
  archivePath: string
  archiveName: string
  sha256: string
  fileCount: number
  totalBytes: number
  entrypointRelative: string
  targetDir: string
  desktopEntry: string
  manifestPath: string
  iconRelative?: string
  warnings: string[]
  blocked: boolean
  blockReason?: string
}

export interface LocalApp {
  id: string
  name: string
  installedAt: string
  targetDir: string
  desktopEntry?: string
  entrypoint: string
  sourceArchive: string
  sha256: string
  fileCount: number
  totalBytes: number
  available: boolean
}

export interface LocalAppListResult {
  apps: LocalApp[]
}

export interface LocalInstallResult {
  app: LocalApp
  message: string
}

export interface LocalAppRemovalResult {
  id: string
  name: string
  freedBytes: number
}

export type LocalInstallProgress = {
  state: 'running' | 'success' | 'error'
  message: string
  progress?: number
}

export interface DesktopApi {
  getPathForFile: (file: File) => string
  listPackages: (force?: boolean) => Promise<PackageListResult>
  inspectPackageLeftovers: (packageId: string) => Promise<LeftoverCandidate[]>
  getAptCacheInfo: () => Promise<AptCacheInfo>
  cleanAptCache: () => Promise<void>
  previewUninstall: (packageIds: string[]) => Promise<UninstallPreview>
  executeUninstall: (request: UninstallRequest) => Promise<UninstallExecuteResult>
  listRepositories: () => Promise<RepositoryScanResult>
  removeRepositories: (ids: string[]) => Promise<RepositoryRemovalResult>
  listConfigResidues: () => Promise<ResidueScanResult>
  purgeConfigResidues: (ids: string[]) => Promise<ResiduePurgeResult>
  listAutoremove: (force?: boolean) => Promise<AutoremoveScanResult>
  executeAutoremove: (previewId: string) => Promise<AutoremoveExecuteResult>
  getSystemInfo: () => Promise<SystemInfo>
  previewLocalInstall: (archivePath: string) => Promise<LocalInstallPreview>
  installLocalApp: (previewId: string) => Promise<LocalInstallResult>
  listLocalApps: () => Promise<LocalAppListResult>
  removeLocalApp: (id: string) => Promise<LocalAppRemovalResult>
  openLocalAppFolder: (id: string) => Promise<void>
  onLocalInstallProgress: (
    callback: (event: LocalInstallProgress) => void
  ) => () => void
  onUninstallProgress: (
    callback: (event: UninstallProgress) => void
  ) => () => void
}
