import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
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
const env = { ...process.env, AGENT_DESKTOP_HOME: stateDir }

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
      assert(!reply.error && !reply.result?.exceptionDetails, `Electron: ${method} fehlgeschlagen.`)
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
  child = spawn(executable, launchArgs, { stdio: 'ignore', env: { ...process.env, ELECTRON_RENDERER_URL: '' } })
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
  console.log(`OK (${fromBuild ? 'Projekt-Build' : 'installierte App'}) – Zweierauswahl und Einzel-Vorschau geprüft und abgebrochen. Paketstatus unverändert.`)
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
