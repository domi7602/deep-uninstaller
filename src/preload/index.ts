import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type {
  AptCacheInfo,
  AutoremoveExecuteResult,
  AutoremoveScanResult,
  DesktopApi,
  LeftoverCandidate,
  LocalAppListResult,
  LocalAppRemovalResult,
  LocalInstallPreview,
  LocalInstallProgress,
  LocalInstallResult,
  PackageListResult,
  RepositoryRemovalResult,
  RepositoryScanResult,
  ResiduePurgeResult,
  ResidueScanResult,
  SystemInfo,
  UninstallExecuteResult,
  UninstallPreview,
  UninstallProgress,
  UninstallRequest
} from '../shared/types'

const api: DesktopApi = {
  getPathForFile: (file) => webUtils.getPathForFile(file),
  listPackages: (force = false) =>
    ipcRenderer.invoke('packages:list', Boolean(force)) as Promise<PackageListResult>,
  inspectPackageLeftovers: (packageId) =>
    ipcRenderer.invoke('packages:leftovers', packageId) as Promise<LeftoverCandidate[]>,
  getAptCacheInfo: () =>
    ipcRenderer.invoke('apt-cache:info') as Promise<AptCacheInfo>,
  cleanAptCache: () =>
    ipcRenderer.invoke('apt-cache:clean') as Promise<void>,
  previewUninstall: (packageIds) =>
    ipcRenderer.invoke('uninstall:preview', packageIds) as Promise<UninstallPreview>,
  executeUninstall: (request: UninstallRequest) =>
    ipcRenderer.invoke('uninstall:execute', request) as Promise<UninstallExecuteResult>,
  listRepositories: () => ipcRenderer.invoke('repositories:list') as Promise<RepositoryScanResult>,
  removeRepositories: (ids: string[]) =>
    ipcRenderer.invoke('repositories:remove', ids) as Promise<RepositoryRemovalResult>,
  listConfigResidues: () => ipcRenderer.invoke('residues:list') as Promise<ResidueScanResult>,
  purgeConfigResidues: (ids: string[]) =>
    ipcRenderer.invoke('residues:purge', ids) as Promise<ResiduePurgeResult>,
  listAutoremove: (force = false) =>
    ipcRenderer.invoke('autoremove:list', Boolean(force)) as Promise<AutoremoveScanResult>,
  executeAutoremove: (previewId) =>
    ipcRenderer.invoke('autoremove:execute', previewId) as Promise<AutoremoveExecuteResult>,
  getSystemInfo: () => ipcRenderer.invoke('system:info') as Promise<SystemInfo>,
  previewLocalInstall: (archivePath) =>
    ipcRenderer.invoke('local:preview', archivePath) as Promise<LocalInstallPreview>,
  installLocalApp: (previewId) =>
    ipcRenderer.invoke('local:install', previewId) as Promise<LocalInstallResult>,
  listLocalApps: () => ipcRenderer.invoke('local:list') as Promise<LocalAppListResult>,
  removeLocalApp: (id) =>
    ipcRenderer.invoke('local:remove', id) as Promise<LocalAppRemovalResult>,
  openLocalAppFolder: (id) =>
    ipcRenderer.invoke('local:open-folder', id) as Promise<void>,
  onLocalInstallProgress: (callback: (event: LocalInstallProgress) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, progress: LocalInstallProgress): void => callback(progress)
    ipcRenderer.on('local:progress', listener)
    return () => ipcRenderer.removeListener('local:progress', listener)
  },
  onUninstallProgress: (callback: (event: UninstallProgress) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, progress: UninstallProgress): void => callback(progress)
    ipcRenderer.on('uninstall:progress', listener)
    return () => ipcRenderer.removeListener('uninstall:progress', listener)
  }
}

contextBridge.exposeInMainWorld('packageUninstaller', api)
