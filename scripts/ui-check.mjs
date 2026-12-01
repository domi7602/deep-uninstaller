import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const fromBuild = process.argv.includes('--build')
const appTitle = 'Deep Uninstaller'
const targetPackage = 'google-chrome-stable'
const appPackage = 'deep-uninstaller'
const searchLabel = 'Pakete suchen'
const cancelLabel = 'Abbrechen'
const stateDir = mkdtempSync(join(tmpdir(), 'deep-uninstaller-ui-'))
const profile = join(stateDir, 'profile')
const home = join(stateDir, 'home')
const chromeConfig = join(home, '.config', 'google-chrome')
const localArchive = join(stateDir, 'portable-ui-check.tar.gz')
const localRoot = join(home, '.local', 'opt', 'deep-uninstaller-apps')
mkdirSync(chromeConfig, { recursive: true })
const env = { ...process.env, DEEP_UNINSTALLER_LOCAL_HOME: home, AGENT_DESKTOP_HOME: stateDir }

const sampleSource = join(stateDir, 'sample-source')
const sampleDir = join(sampleSource, 'portable-ui-check')
mkdirSync(sampleDir, { recursive: true })
copyFileSync('/usr/bin/true', join(sampleDir, 'portable-ui-check'))
chmodSync(join(sampleDir, 'portable-ui-check'), 0o755)
writeFileSync(join(sampleDir, 'portable-ui-check.desktop'), [
  '[Desktop Entry]',
  'Type=Application',
  'Name=Portable UI Check',
  'Exec=portable-ui-check',
  'Terminal=false',
  ''
].join('\n'))
execFileSync('/usr/bin/tar', ['-czf', localArchive, '-C', sampleSource, 'portable-ui-check'])

function desktop(command, ...args) {
  const result = spawnSync('agent-desktop', [command, ...args], {
    env, encoding: 'utf8', timeout: 25_000
  })
  if (result.error) throw result.error
  const response = JSON.parse(result.stdout)
  assert(response.ok && result.status === 0,
    `${command}: ${response.error?.code ?? result.status} ${response.error?.message ?? ''}`)
  return response.data
}

function packageStatus(packageName) {
  return execFileSync('dpkg-query', ['-W', '-f=${Status}\n${Version}', packageName], {
    encoding: 'utf8', timeout: 5_000
  })
}

function findPackageRow(tree, packageName) {
  const matchingRows = [...nodes(tree)].filter(node =>
    node.role === 'row' && findNode(node, 'statictext', packageName))
  assert.equal(matchingRows.length, 1, `Die Suche muss genau eine passende Zeile für ${packageName} anzeigen.`)
  return matchingRows[0]
}

function affectedPackages(dialog) {
  // Chromium can flatten the list container; the section headings remain accessible.
  const dialogNodes = [...nodes(dialog)]
  const listStart = dialogNodes.findIndex(node => node.role === 'heading' && node.name === 'Betroffene Pakete')
  assert(listStart >= 0, 'Der Vorschau fehlt der Abschnitt für betroffene Pakete.')
  const listEnd = dialogNodes.findIndex((node, index) => index > listStart && node.role === 'heading')
  return dialogNodes.slice(listStart + 1, listEnd < 0 ? undefined : listEnd)
}

function assertUninstallOptionsUnchecked(dialog) {
  const checkboxes = [...nodes(dialog)].filter(node => node.role === 'checkbox')
  assert(checkboxes.some(node => node.name?.includes(chromeConfig)),
    'Die Vorschau muss den temporären Chrome-Konfigurationsordner als Option anzeigen.')
  const preselected = checkboxes.filter(node => node.states?.includes('checked'))
  assert.deepEqual(preselected.map(node => node.name), [],
    'In der Deinstallationsvorschau darf kein Kästchen vorausgewählt sein.')
}

function* nodes(node) {
  yield node
  for (const child of node.children ?? []) yield* nodes(child)
}

function findNode(tree, role, name) {
  return [...nodes(tree)].find(node => node.role === role && node.name === name)
}

function snapshot(windowId, ...args) {
  const { complete, tree } = desktop('snapshot', '--window-id', windowId,
    '--max-depth', '30', '--timeout-ms', '6500', ...args)
  assert(complete && tree, 'Der Accessibility-Snapshot ist unvollständig.')
  return tree
}

async function waitForApp(child) {
  const portFile = join(profile, 'DevToolsActivePort')
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
    const windows = desktop('list-windows', '--timeout-ms', '2000')
    const window = windows.find(window => window.pid === child.pid && window.title === appTitle)
    if (window && existsSync(portFile)) {
      const port = Number(readFileSync(portFile, 'utf8').split('\n')[0])
      assert(Number.isInteger(port) && port > 0 && port <= 65535, 'Ungültiger Debug-Port.')
      return { windowId: window.id, endpoint: new URL(`http://127.0.0.1:${port}`) }
    }
    await delay(150)
  }
  throw new Error('Die Testinstanz hat kein Fenster mit lokaler Debug-Schnittstelle geöffnet.')
}

async function enterSearch(endpoint, text) {
  // Electron exposes the field through AT-SPI but does not offer semantic text entry.
  const response = await fetch(new URL('/json/list', endpoint), { signal: AbortSignal.timeout(5000) })
  const pages = (await response.json()).filter(page =>
    page.type === 'page' && page.title === appTitle)
  assert.equal(pages.length, 1, 'Die App muss genau eine passende Electron-Seite bereitstellen.')

  const pageUrl = new URL(pages[0].webSocketDebuggerUrl)
  assert.equal(pageUrl.host, endpoint.host)
  const socket = new WebSocket(pageUrl)
  async function send(id, method, params) {
    const signal = AbortSignal.timeout(5000)
    socket.send(JSON.stringify({ id, method, params }))
    for (;;) {
      const [event] = await once(socket, 'message', { signal })
      const reply = JSON.parse(event.data)
      if (reply.id !== id) continue
      assert(!reply.error && !reply.result?.exceptionDetails, `Electron: ${method} fehlgeschlagen: ${JSON.stringify(reply.error ?? reply.result?.exceptionDetails)}`)
      return reply.result
    }
  }

  try {
    await once(socket, 'open', { signal: AbortSignal.timeout(5000) })
    const { result } = await send(1, 'Runtime.evaluate', {
      expression: `(() => {
        const search = document.querySelector('input[aria-label="${searchLabel}"]');
        if (!search) return false;
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(search, '');
        search.dispatchEvent(new Event('input', { bubbles: true }));
        search.focus();
        const title = document.querySelector('.brand h1').getBoundingClientRect();
        const subtitle = document.querySelector('.brand p').getBoundingClientRect();
        return {
          focused: document.activeElement === search,
          stacked: subtitle.top >= title.bottom - 1
        };
      })()`,
      returnByValue: true
    })
    assert.equal(result.value.focused, true, 'Das Suchfeld wurde nicht fokussiert.')
    assert.equal(result.value.stacked, true, 'Titel und Untertitel der Kopfzeile müssen untereinander stehen.')
    await send(2, 'Input.insertText', { text })
  } finally {
    socket.close()
  }
}

async function dropArchive(endpoint, archivePath) {
  const response = await fetch(new URL('/json/list', endpoint), { signal: AbortSignal.timeout(5000) })
  const pages = (await response.json()).filter(page =>
    page.type === 'page' && page.title === appTitle)
  assert.equal(pages.length, 1, 'Die App muss genau eine passende Electron-Seite bereitstellen.')
  const pageUrl = new URL(pages[0].webSocketDebuggerUrl)
  assert.equal(pageUrl.host, endpoint.host)
  const socket = new WebSocket(pageUrl)
  async function send(id, method, params) {
    const signal = AbortSignal.timeout(5000)
    socket.send(JSON.stringify({ id, method, params }))
    for (;;) {
      const [event] = await once(socket, 'message', { signal })
      const reply = JSON.parse(event.data)
      if (reply.id !== id) continue
      assert(!reply.error && !reply.result?.exceptionDetails, `Electron: ${method} fehlgeschlagen: ${JSON.stringify(reply.error ?? reply.result?.exceptionDetails)}`)
      return reply.result
    }
  }
  try {
    await once(socket, 'open', { signal: AbortSignal.timeout(5000) })
    const data = { items: [], files: [archivePath], dragOperationsMask: 1 }
    await send(1, 'Input.dispatchDragEvent', { type: 'dragEnter', x: 200, y: 200, data })
    await send(2, 'Input.dispatchDragEvent', { type: 'dragOver', x: 200, y: 200, data })
    await send(3, 'Input.dispatchDragEvent', { type: 'drop', x: 200, y: 200, data })
  } finally {
    socket.close()
  }
}

let child
try {
  const trackedPackages = [targetPackage, appPackage]
  const before = trackedPackages.map(packageStatus)
  for (const [index, status] of before.entries()) {
    assert.match(status, /^\S+ ok installed\n/, `${trackedPackages[index]} muss installiert sein.`)
  }
  const executable = fromBuild ? (await import('electron')).default : 'deep-uninstaller'
  const launchArgs = [
    `--user-data-dir=${profile}`, '--remote-debugging-port=0', '--force-renderer-accessibility'
  ]
  if (fromBuild) launchArgs.push(fileURLToPath(new URL('..', import.meta.url)))
  child = spawn(executable, launchArgs, {
    stdio: 'ignore',
    env: { ...env, HOME: home, ELECTRON_RENDERER_URL: '' }
  })
  await once(child, 'spawn')
  const { windowId, endpoint } = await waitForApp(child)
  snapshot(windowId, '--wait-for', `textfield:${searchLabel}`, '--wait-timeout', '6500')

  await enterSearch(endpoint, appPackage)
  let results = snapshot(windowId, '--wait-for', `statictext:${appPackage}`, '--wait-timeout', '6500')
  let row = findPackageRow(results, appPackage)
  let checkbox = [...nodes(row)].find(node => node.role === 'checkbox')
  assert(checkbox?.ref_id, 'Die Deep-Uninstaller-Zeile hat kein Auswahlkästchen.')
  desktop('click', checkbox.ref_id)
  let tree = snapshot(windowId, '--wait-for', 'button:Auswahl tief deinstallieren', '--wait-timeout', '6500')

  await enterSearch(endpoint, targetPackage)
  results = snapshot(windowId, '--wait-for', `statictext:${targetPackage}`, '--wait-timeout', '6500')
  row = findPackageRow(results, targetPackage)
  checkbox = [...nodes(row)].find(node => node.role === 'checkbox')
  assert(checkbox?.ref_id, 'Die Chrome-Zeile hat kein Auswahlkästchen.')
  desktop('click', checkbox.ref_id)
  tree = snapshot(windowId)
  const batchButton = findNode(tree, 'button', 'Auswahl tief deinstallieren')
  assert(batchButton?.ref_id, 'Die Mehrfachauswahl hat keine Sammelaktion.')
  desktop('click', batchButton.ref_id)

  let preview = snapshot(windowId, '--wait-for', 'heading:Betroffene Pakete', '--wait-timeout', '20000')
  let dialog = [...nodes(preview)].find(node => node.role === 'dialog')
  assert(dialog, 'Die Mehrfach-Vorschau wurde nicht geöffnet.')
  assert(findNode(dialog, 'heading', '2 Pakete'), 'Der Dialog zeigt nicht die Größe der Auswahl.')
  const batchPackageList = affectedPackages(dialog)
  for (const packageName of trackedPackages) {
    assert(batchPackageList.some(node => node.role === 'statictext' && node.name === packageName),
      `${packageName} fehlt in der gemeinsamen Vorschau.`)
  }
  let confirm = findNode(dialog, 'button', 'Jetzt tief deinstallieren')
  assert(confirm?.states?.includes('disabled'), 'Die Mehrfach-Deinstallation muss ohne Bestätigung gesperrt sein.')
  assertUninstallOptionsUnchecked(dialog)
  let cancel = findNode(dialog, 'button', cancelLabel)
  assert(cancel?.ref_id, 'Die Mehrfach-Vorschau fehlt die Schaltfläche zum Abbrechen.')
  desktop('click', cancel.ref_id)

  let gone = desktop('snapshot', '--window-id', windowId,
    '--wait-for-gone', `button:${cancelLabel}`, '--wait-timeout', '6500').gone
  assert(gone, 'Der Abbrechen-Knopf der Mehrfach-Vorschau blieb sichtbar.')
  tree = snapshot(windowId, '--wait-for', 'button:Auswahl aufheben', '--wait-timeout', '6500')
  const clearButton = findNode(tree, 'button', 'Auswahl aufheben')
  assert(clearButton?.ref_id, 'Die Mehrfachauswahl kann nicht zurückgesetzt werden.')
  desktop('click', clearButton.ref_id)
  gone = desktop('snapshot', '--window-id', windowId,
    '--wait-for-gone', 'button:Auswahl tief deinstallieren', '--wait-timeout', '6500').gone
  assert(gone, 'Die Sammelaktion blieb nach dem Aufheben der Auswahl sichtbar.')

  results = snapshot(windowId, '--wait-for', `statictext:${targetPackage}`, '--wait-timeout', '6500')
  row = findPackageRow(results, targetPackage)
  const previewButton = findNode(row, 'button', 'Deinstallieren')
  assert(previewButton?.ref_id, 'Die Chrome-Zeile hat keinen Vorschauknopf.')
  desktop('click', previewButton.ref_id)

  preview = snapshot(windowId, '--wait-for', 'heading:Betroffene Pakete', '--wait-timeout', '13000')
  dialog = [...nodes(preview)].find(node => node.role === 'dialog')
  assert(dialog, 'Die Einzel-Vorschau wurde nicht geöffnet.')
  const packageList = affectedPackages(dialog)
  assert(packageList.some(node => node.role === 'statictext' && node.name === targetPackage),
    'Chrome fehlt in der Liste der betroffenen Pakete.')
  confirm = findNode(dialog, 'button', 'Jetzt tief deinstallieren')
  assert(confirm?.states?.includes('disabled'), 'Die Deinstallation muss ohne Bestätigung gesperrt sein.')
  assertUninstallOptionsUnchecked(dialog)
  cancel = findNode(dialog, 'button', cancelLabel)
  assert(cancel?.ref_id, 'Die Vorschau fehlt die Schaltfläche zum Abbrechen.')
  desktop('click', cancel.ref_id)

  gone = desktop('snapshot', '--window-id', windowId,
    '--wait-for-gone', `button:${cancelLabel}`, '--wait-timeout', '6500').gone
  assert(gone, 'Der Abbrechen-Knopf blieb sichtbar.')
  const after = snapshot(windowId)
  assert(![...nodes(after)].some(node => node.role === 'dialog'), 'Der Dialog blieb nach Abbrechen geöffnet.')
  assert(findNode(after, 'statictext', targetPackage), 'Die App kehrte nicht zur Chrome-Suche zurück.')
  assert.deepEqual(trackedPackages.map(packageStatus), before,
    'Der Paketstatus oder die Version von Chrome oder Deep Uninstaller hat sich geändert.')
  assert(existsSync(chromeConfig), 'Der temporäre Konfigurationsordner muss nach dem Abbrechen erhalten bleiben.')

  await dropArchive(endpoint, localArchive)
  let localPreview = snapshot(windowId, '--wait-for', 'heading:Erkannter Startpunkt', '--wait-timeout', '20000')
  let localDialog = [...nodes(localPreview)].find(node => node.role === 'dialog')
  assert(localDialog, 'Die portable Installationsvorschau wurde nicht geöffnet.')
  assert(findNode(localDialog, 'statictext', 'Portable UI Check'), 'Der Archivname wurde nicht als App-Name übernommen.')
  const localConfirm = [...nodes(localDialog)].find(node => node.role === 'checkbox')
  assert(localConfirm?.ref_id, 'Die Installationsbestätigung fehlt.')
  desktop('click', localConfirm.ref_id)
  const installButton = findNode(localDialog, 'button', 'Portabel installieren')
  assert(installButton?.ref_id, 'Der Installationsknopf fehlt.')
  desktop('click', installButton.ref_id)
  snapshot(windowId, '--wait-for', 'statictext:Portable App installiert', '--wait-timeout', '20000')
  assert(existsSync(localRoot), 'Der verwaltete portable App-Ordner wurde nicht angelegt.')
  assert(readdirSync(localRoot).some(name => name.startsWith('portable-ui-check-')), 'Die portable App wurde nicht installiert.')
  const doneButton = findNode(snapshot(windowId), 'button', 'Fertig')
  assert(doneButton?.ref_id, 'Der Abschlussknopf der Installation fehlt.')
  desktop('click', doneButton.ref_id)

  tree = snapshot(windowId, '--wait-for', 'button:Lokale Apps', '--wait-timeout', '6500')
  const localAppsButton = [...nodes(tree)].find(node => node.role === 'button' && node.name?.startsWith('Lokale Apps'))
  assert(localAppsButton?.ref_id, 'Der Knopf für lokale Apps fehlt.')
  desktop('click', localAppsButton.ref_id)
  let localAppsTree = snapshot(windowId, '--wait-for', 'statictext:Portable UI Check', '--wait-timeout', '10000')
  let localAppsDialog = [...nodes(localAppsTree)].find(node => node.role === 'dialog')
  assert(localAppsDialog, 'Die Liste der lokalen Apps wurde nicht geöffnet.')
  let removeButton = findNode(localAppsDialog, 'button', 'Entfernen')
  assert(removeButton?.ref_id, 'Die installierte portable App kann nicht entfernt werden.')
  desktop('click', removeButton.ref_id)
  localAppsTree = snapshot(windowId, '--wait-for', 'statictext:Wirklich entfernen?', '--wait-timeout', '6500')
  localAppsDialog = [...nodes(localAppsTree)].find(node => node.role === 'dialog')
  removeButton = findNode(localAppsDialog, 'button', 'Entfernen')
  assert(removeButton?.ref_id, 'Die Entfernungsbestätigung fehlt.')
  desktop('click', removeButton.ref_id)
  snapshot(windowId, '--wait-for', 'statictext:Noch keine portablen Apps installiert', '--wait-timeout', '10000')
  assert(!readdirSync(localRoot).some(name => name.startsWith('portable-ui-check-')), 'Der portable App-Ordner wurde nicht entfernt.')
  const closeLocalApps = findNode(snapshot(windowId), 'button', 'Schließen')
  assert(closeLocalApps?.ref_id, 'Die Liste der lokalen Apps kann nicht geschlossen werden.')
  desktop('click', closeLocalApps.ref_id)

  console.log(`OK (${fromBuild ? 'Projekt-Build' : 'installierte App'}) – Mehrfachauswahl, Einzel-Vorschau und portable tar.gz-Installation/-Entfernung geprüft. Paketstatus unverändert.`)
} finally {
  try {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      child.kill()
      await once(child, 'exit', { signal: AbortSignal.timeout(5000) })
    }
  } finally {
    rmSync(stateDir, { recursive: true })
  }
}
