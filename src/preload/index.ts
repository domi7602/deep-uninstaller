import { contextBridge, ipcRenderer } from 'electron'
import type {
  DesktopApi,
  PackageListResult,
  RepositoryRemovalResult,
  RepositoryScanResult,
  ResiduePurgeResult,
  ResidueScanResult,
  SystemInfo,
  UninstallPreview,
  UninstallProgress,
  UninstallRequest
} from '../shared/types'

const api: DesktopApi = {
  listPackages: () => ipcRenderer.invoke('packages:list') as Promise<PackageListResult>,
  previewUninstall: (packageIds) =>
    ipcRenderer.invoke('uninstall:preview', packageIds) as Promise<UninstallPreview>,
  executeUninstall: (request: UninstallRequest) =>
    ipcRenderer.invoke('uninstall:execute', request) as Promise<{ success: boolean; message: string }>,
  listRepositories: () => ipcRenderer.invoke('repositories:list') as Promise<RepositoryScanResult>,
  removeRepositories: (ids: string[]) =>
    ipcRenderer.invoke('repositories:remove', ids) as Promise<RepositoryRemovalResult>,
  listConfigResidues: () => ipcRenderer.invoke('residues:list') as Promise<ResidueScanResult>,
  purgeConfigResidues: (ids: string[]) =>
    ipcRenderer.invoke('residues:purge', ids) as Promise<ResiduePurgeResult>,
  getSystemInfo: () => ipcRenderer.invoke('system:info') as Promise<SystemInfo>,
  onUninstallProgress: (callback: (event: UninstallProgress) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, progress: UninstallProgress): void => callback(progress)
    ipcRenderer.on('uninstall:progress', listener)
    return () => ipcRenderer.removeListener('uninstall:progress', listener)
  }
}

contextBridge.exposeInMainWorld('packageUninstaller', api)
