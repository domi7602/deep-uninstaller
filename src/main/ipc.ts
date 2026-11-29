import { ipcMain } from 'electron'
import type { UninstallRequest } from '../shared/types'
import { getSystemInfo, listPackages } from './package-service'
import { executeUninstall, previewUninstall } from './uninstaller-service'
import { removeRepositories, scanRepositories } from './repository-service'
import { listConfigResidues, purgeConfigResidues } from './residue-service'

export function registerIpcHandlers(): void {
  ipcMain.handle('packages:list', async () => listPackages())
  ipcMain.handle('system:info', async () => getSystemInfo())
  ipcMain.handle('uninstall:preview', async (_event, packageIds: string[]) => previewUninstall(packageIds))
  ipcMain.handle('repositories:list', async () => scanRepositories())
  ipcMain.handle('repositories:remove', async (_event, ids: string[]) => removeRepositories(ids))
  ipcMain.handle('residues:list', async () => listConfigResidues())
  ipcMain.handle('residues:purge', async (_event, ids: string[]) => purgeConfigResidues(ids))

  ipcMain.handle(
    'uninstall:execute',
    async (event, request: UninstallRequest) =>
      executeUninstall(request, (progress) => {
        event.sender.send('uninstall:progress', progress)
      })
  )
}
