import { app, BrowserWindow, dialog, nativeTheme, protocol, shell } from 'electron'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isAutoremoveInProgress } from './autoremove-service'
import { resolveRegisteredIconPath } from './desktop-metadata-service'
import { registerIpcHandlers } from './ipc'
import { cleanupLocalStagingSync, isLocalInstallInProgress } from './local-installer-service'
import { isUninstallInProgress } from './uninstaller-service'

let mainWindow: BrowserWindow | null = null

function isSafeExternalHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false
    if (!parsed.hostname || parsed.username || parsed.password) return false
    const host = parsed.hostname.toLowerCase()
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') {
      return false
    }
    return true
  } catch {
    return false
  }
}

function anyOperationInProgress(): boolean {
  return isUninstallInProgress() || isLocalInstallInProgress() || isAutoremoveInProgress()
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1320,
    height: 840,
    minWidth: 1040,
    minHeight: 680,
    title: 'Deep Uninstaller',
    backgroundColor: '#0b0e0c',
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false
    }
  })

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternalHttpUrl(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })

  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault())

  if (process.env.ELECTRON_RENDERER_URL) {
    void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }

  mainWindow.on('close', (event) => {
    const uninstalling = isUninstallInProgress()
    const installingLocally = isLocalInstallInProgress()
    const removingAutoremove = isAutoremoveInProgress()
    if (!uninstalling && !installingLocally && !removingAutoremove) return
    event.preventDefault()
    void dialog.showMessageBox(mainWindow!, {
      type: 'warning',
      title: installingLocally
        ? 'Lokale Installation läuft'
        : removingAutoremove
          ? 'Abhängigkeitsbereinigung läuft'
          : 'Deinstallation läuft',
      message: 'Bitte warte, bis der Vorgang abgeschlossen ist.',
      detail: installingLocally
        ? 'Die App bleibt offen, damit alle Dateien und das Installationsmanifest vollständig geschrieben werden.'
        : 'Die App bleibt offen, damit Paketmanager und Protokoll vollständig abschließen können.',
      buttons: ['Verstanden']
    })
  })

  mainWindow.on('closed', () => {
    mainWindow = null
  })
}

if (process.argv.includes('--version')) {
  console.log(`deep-uninstaller ${app.getVersion()}`)
  app.exit(0)
} else if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: 'app-icon',
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true
      }
    }
  ])

  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.focus()
    }
  })

  app.whenReady().then(() => {
    nativeTheme.themeSource = 'system'
    protocol.handle('app-icon', async (request) => {
      try {
        const url = new URL(request.url)
        const token = url.pathname.replace(/^\/+/, '')
        const filePath = resolveRegisteredIconPath(token)
        if (!filePath) return new Response(null, { status: 404 })
        const bytes = await readFile(filePath)
        const contentType = filePath.toLowerCase().endsWith('.svg') ? 'image/svg+xml' : 'image/png'
        return new Response(bytes, {
          headers: {
            'content-type': contentType,
            'cache-control': 'public, max-age=3600'
          }
        })
      } catch {
        return new Response(null, { status: 404 })
      }
    })
    registerIpcHandlers()
    createWindow()

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  })

  app.on('will-quit', () => {
    cleanupLocalStagingSync()
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin' && !anyOperationInProgress()) app.quit()
  })
}
