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

export interface UninstallPreview {
  packageIds: string[]
  targets: InstalledPackage[]
  removedPackages: string[]
  leftovers: LeftoverCandidate[]
  commands: string[]
  warnings: string[]
  blocked: boolean
}

export interface UninstallRequest {
  packageIds: string[]
  leftoverIds: string[]
  cleanCache: boolean
}

export type UninstallProgress = {
  state: 'running' | 'success' | 'error'
  step: string
  message: string
  log: string[]
  progress?: number
}

export interface SystemInfo {
  platform: string
  arch: string
  osName: string
  osVersion: string
  desktop: string
}

export interface DesktopApi {
  listPackages: () => Promise<PackageListResult>
  previewUninstall: (packageIds: string[]) => Promise<UninstallPreview>
  executeUninstall: (request: UninstallRequest) => Promise<{ success: boolean; message: string }>
  getSystemInfo: () => Promise<SystemInfo>
  onUninstallProgress: (
    callback: (event: UninstallProgress) => void
  ) => () => void
}
