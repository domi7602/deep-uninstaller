import { app, BrowserWindow, dialog, nativeTheme, shell } from 'electron'
import { join } from 'node:path'
import { registerIpcHandlers } from './ipc'
import { isUninstallInProgress } from './uninstaller-service'
import { isLocalInstallInProgress } from './local-installer-service'

let mainWindow: BrowserWindow | null = null

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 1040,
    minHeight: 680,
    title: 'Deep Uninstaller',
    backgroundColor: '#101311',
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
    if (url.startsWith('https://')) void shell.openExternal(url)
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
    if (!uninstalling && !installingLocally) return
    event.preventDefault()
    void dialog.showMessageBox(mainWindow!, {
      type: 'warning',
      title: installingLocally ? 'Lokale Installation läuft' : 'Deinstallation läuft',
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
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.focus()
    }
  })

  app.whenReady().then(() => {
    nativeTheme.themeSource = 'dark'
    registerIpcHandlers()
    createWindow()

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin' && !isUninstallInProgress() && !isLocalInstallInProgress()) app.quit()
  })
}
