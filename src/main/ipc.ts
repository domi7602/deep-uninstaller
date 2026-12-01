import { ipcMain, shell } from 'electron'
import type { UninstallRequest } from '../shared/types'
import { executeAutoremove, listAutoremove } from './autoremove-service'
import {
  executeAptClean,
  getAptCacheInfo,
  getSystemInfo,
  inspectPackageLeftovers,
  listPackages
} from './package-service'
import { executeUninstall, previewUninstall } from './uninstaller-service'
import { removeRepositories, scanRepositories } from './repository-service'
import { listConfigResidues, purgeConfigResidues } from './residue-service'
import {
  installLocalApp,
  listLocalApps,
  previewLocalInstall,
  removeLocalApp,
  resolveLocalAppFolder
} from './local-installer-service'

export function registerIpcHandlers(): void {
  ipcMain.handle('packages:list', async (_event, force?: boolean) => listPackages(Boolean(force)))
  ipcMain.handle('packages:leftovers', async (_event, packageId: string) =>
    inspectPackageLeftovers(packageId)
  )
  ipcMain.handle('apt-cache:info', async () => getAptCacheInfo())
  ipcMain.handle('apt-cache:clean', async () => executeAptClean())
  ipcMain.handle('system:info', async () => getSystemInfo())
  ipcMain.handle('uninstall:preview', async (_event, packageIds: string[]) => previewUninstall(packageIds))
  ipcMain.handle('repositories:list', async () => scanRepositories())
  ipcMain.handle('repositories:remove', async (_event, ids: string[]) => removeRepositories(ids))
  ipcMain.handle('residues:list', async () => listConfigResidues())
  ipcMain.handle('residues:purge', async (_event, ids: string[]) => purgeConfigResidues(ids))
  ipcMain.handle('autoremove:list', async (_event, force?: boolean) => listAutoremove(Boolean(force)))
  ipcMain.handle('autoremove:execute', async (_event, previewId: string) => executeAutoremove(previewId))
  ipcMain.handle('local:preview', async (_event, archivePath: string) => previewLocalInstall(archivePath))
  ipcMain.handle('local:list', async () => listLocalApps())
  ipcMain.handle('local:remove', async (_event, id: string) => removeLocalApp(id))
  ipcMain.handle('local:open-folder', async (_event, id: string) => {
    const targetDir = await resolveLocalAppFolder(id)
    const openError = await shell.openPath(targetDir)
    if (openError) throw new Error(openError)
  })
  ipcMain.handle('local:install', async (event, previewId: string) =>
    installLocalApp(previewId, (progress) => {
      event.sender.send('local:progress', progress)
    })
  )

  ipcMain.handle(
    'uninstall:execute',
    async (event, request: UninstallRequest) =>
      executeUninstall(request, (progress) => {
        event.sender.send('uninstall:progress', progress)
      })
  )
}
