import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mock } from 'node:test'
import type { InstalledPackage } from '../src/shared/types'
import { executeAutoremove, listAutoremove } from '../src/main/autoremove-service'
import * as commands from '../src/main/command-runner'
import { parseDesktopEntryMainSection } from '../src/main/desktop-metadata-service'
import { removeLeftovers, scanLeftovers } from '../src/main/leftover-service'
import * as packages from '../src/main/package-service'
import { isProtectedPackage, parsePackageId, validatePackageName } from '../src/main/protected-packages'
import * as repositories from '../src/main/repository-service'
import { executeUninstall, previewUninstall } from '../src/main/uninstaller-service'

const { parseAptRemovalSimulation, parseFlatpakListOutput, parseSize, parseSnapListOutput } = packages

let checks = 0

function ok(condition: unknown, message: string): void {
  assert.ok(condition, message)
  checks += 1
}

function equal<T>(actual: T, expected: T, message: string): void {
  assert.deepEqual(actual, expected, message)
  checks += 1
}

function makePackage(partial: Partial<InstalledPackage> & Pick<InstalledPackage, 'id' | 'source' | 'name' | 'kind'>): InstalledPackage {
  return {
    displayName: partial.name,
    description: '',
    version: '1.0',
    architecture: 'amd64',
    sizeBytes: 1024,
    section: 'utils',
    homepage: '',
    isMintStandard: false,
    isManual: true,
    isEssential: false,
    isProtected: false,
    ...partial
  }
}

async function checkRemovalPreviews(): Promise<void> {
  const app = makePackage({ id: 'apt:preview-test-app', source: 'apt', name: 'preview-test-app', kind: 'system' })
  const firstDependency = 'libpreview-test:amd64'
  const nextDependency = 'libpreview-test:i386'
  let simulation = [`Purg ${app.name} [1.0]`, `Purg ${firstDependency} [1.0]`]
  const aptCommands: string[][] = []
  const adminCommands: string[][] = []

  mock.method(packages, 'listPackages', async () => ({
    packages: [app],
    availableSources: { apt: true, flatpak: false, snap: false },
    scannedAt: new Date().toISOString()
  }))
  mock.method(repositories, 'scanRepositories', async () => ({
    repositories: [],
    sourceCount: 0,
    scannedAt: new Date().toISOString()
  }))
  mock.method(commands, 'commandExists', async (command: string) => command === '/usr/bin/apt-get')
  mock.method(commands, 'runSuccessful', async (command: string, args: string[]) => {
    const result = { code: 0, stdout: '', stderr: '', timedOut: false }
    if (command === '/usr/bin/apt-get' && args[0] === '-s') {
      aptCommands.push(args)
      return { ...result, stdout: simulation.join('\n') }
    }
    if (command === '/usr/bin/pkexec') {
      adminCommands.push(args)
      return result
    }
    throw new Error(`Unerwarteter Befehl im Vorschautest: ${command}`)
  })

  try {
    const reportProgress = () => {}
    const preview = await previewUninstall([app.id])
    equal(aptCommands[0], ['-s', '--auto-remove', 'purge', app.name], 'Deinstallation: APT wird nur simuliert')
    const request = {
      previewId: preview.previewId,
      packageIds: preview.packageIds,
      leftoverIds: [],
      repositoryIds: [],
      cleanCache: false
    }

    simulation = [`Purg ${app.name} [1.0]`, `Purg ${nextDependency} [1.0]`]
    const changed = await executeUninstall(request, reportProgress)
    assert(!changed.success && changed.updatedPreview, 'Geänderte Abhängigkeiten erfordern eine neue Vorschau.')
    equal(changed.updatedPreview.removedPackages, [nextDependency, app.name], 'Die Vorschau zeigt die aktuelle Paketliste')
    equal(adminCommands, [], 'Die alte Bestätigung darf keinen Administratorbefehl auslösen')

    simulation.reverse()
    const confirmedRequest = { ...request, previewId: changed.updatedPreview.previewId }
    const confirmed = await executeUninstall(confirmedRequest, reportProgress)
    ok(confirmed.success, 'Eine andere Reihenfolge allein erfordert keine Neubestätigung.')
    equal(adminCommands, [
      ['/usr/bin/env', 'DEBIAN_FRONTEND=noninteractive', '/usr/bin/apt-get', '-y', '--auto-remove', 'purge', app.name]
    ], 'Eine erneut bestätigte Vorschau erlaubt genau eine Deinstallation')

    adminCommands.length = 0
    const missing = await executeUninstall({ ...confirmedRequest, previewId: '' }, reportProgress)
    ok(!missing.success, 'Ohne gültige Vorschau ist keine Deinstallation möglich.')
    simulation.push('Purg bash [5.2]')
    const blocked = await executeUninstall(confirmedRequest, reportProgress)
    ok(!blocked.success && blocked.updatedPreview?.blocked, 'Neu betroffene geschützte Pakete sperren den Plan.')
    equal(adminCommands, [], 'Weder fehlende noch gesperrte Vorschauen starten Administratorbefehle')

    simulation = [`Purg ${firstDependency} [1.0]`]
    const orphaned = await listAutoremove(true)
    equal(aptCommands.at(-1), ['-s', 'autoremove', '--purge'], 'Autoremove: Die Simulation verwendet ebenfalls --purge')

    simulation = [`Purg ${nextDependency} [1.0]`]
    const updated = await executeAutoremove(orphaned.previewId)
    assert('updatedScan' in updated, 'Bei veränderten Abhängigkeiten muss erneut bestätigt werden.')
    equal(updated.updatedScan.packages.map((pkg) => pkg.name), [nextDependency], 'Autoremove zeigt die aktualisierte Liste')
    equal(adminCommands, [], 'Autoremove mit alter Bestätigung startet keinen Administratorbefehl')

    const removed = await executeAutoremove(updated.updatedScan.previewId)
    ok('removed' in removed && removed.removed.includes(nextDependency), 'Autoremove startet nach neuer Bestätigung.')
    equal(adminCommands, [
      ['/usr/bin/env', 'DEBIAN_FRONTEND=noninteractive', '/usr/bin/apt-get', '-y', 'autoremove', '--purge']
    ], 'Autoremove nutzt die Argumente der bestätigten Simulation')

    adminCommands.length = 0
    simulation = []
    const empty = await executeAutoremove(updated.updatedScan.previewId)
    ok('updatedScan' in empty && empty.updatedScan.packages.length === 0, 'Eine jetzt leere Liste wird als neue Vorschau angezeigt.')
    equal(adminCommands, [], 'Eine leer gewordene Liste startet keine Bereinigung')
  } finally {
    mock.restoreAll()
  }
}

async function main(): Promise<void> {
  // 1. Geschützte Pakete & Validierung
  for (const critical of [
    'network-manager',
    'polkitd',
    'policykit-1',
    'lightdm',
    'slick-greeter',
    'linux-firmware',
    'ca-certificates',
    'gpg',
    'dbus-user-session',
    'linux-image-6.8.0-45-generic'
  ]) {
    ok(isProtectedPackage(critical, 'apt', false), `protected: ${critical} muss geschützt sein`)
  }
  ok(isProtectedPackage('custom-pkg', 'apt', true), 'protected: essential muss geschützt sein')
  ok(isProtectedPackage('custom-pkg', 'apt', false, 'required'), 'protected: priority=required muss geschützt sein')
  ok(!isProtectedPackage('vlc', 'apt', false, 'optional'), 'protected: vlc darf nicht geschützt sein')
  ok(!isProtectedPackage('org.videolan.VLC', 'flatpak', false), 'protected: Flatpak-App darf nicht geschützt sein')
  ok(validatePackageName('apt', 'libstdc++6:amd64'), 'validate: gültiger APT-Multiarch-Name')
  ok(!validatePackageName('apt', '-bad-name'), 'validate: führendes Minus blockiert')
  equal(parsePackageId('flatpak:org.mozilla.firefox'), { source: 'flatpak', name: 'org.mozilla.firefox' }, 'parsePackageId: Flatpak')
  equal(parsePackageId('apt:../passwd'), null, 'parsePackageId: Traversal blockiert')

  // 2. Größen- und Listenparser
  equal(parseSize('512 B'), 512, 'parseSize: Bytes')
  equal(parseSize('128 bytes'), 128, 'parseSize: bytes')
  equal(parseSize('2,5 KiB'), 2560, 'parseSize: Komma-KiB')
  equal(parseSize('10\u00a0MB'), 10_000_000, 'parseSize: NBSP MB')
  equal(parseSize('1.5 GiB'), Math.round(1.5 * 1024 ** 3), 'parseSize: GiB')
  equal(parseSize('?'), 0, 'parseSize: unbekannt')

  const flatpaks = parseFlatpakListOutput(
    [
      'org.mozilla.firefox\tFirefox\t133.0\tx86_64\t280,5 MB\tsystem\tFast, Private & Safe Web Browser',
      'org.example.Minimal\tMinimal\t\t\t10 MiB\tuser\t'
    ].join('\n')
  )
  equal(flatpaks.length, 2, 'flatpak: zwei Einträge geparst')
  const ff = flatpaks.find((p) => p.name === 'org.mozilla.firefox')
  ok(ff && ff.architecture === 'x86_64' && ff.sizeBytes === 280_500_000, 'flatpak: Architektur und Größe')
  const minimal = flatpaks.find((p) => p.name === 'org.example.Minimal')
  ok(minimal && minimal.description.includes('user'), 'flatpak: Fallback-Beschreibung')

  const snaps = parseSnapListOutput(
    [
      'Name       Version    Rev    Tracking       Publisher   Notes',
      'firefox    133.0-1    5134   latest/stable  mozilla**   -',
      'core22     20240904   1663   latest/stable  canonical** base'
    ].join('\n')
  )
  equal(snaps.length, 2, 'snap: zwei Einträge geparst')
  equal(snaps[0], {
    name: 'firefox',
    version: '133.0-1',
    rev: '5134',
    tracking: 'latest/stable',
    publisher: 'mozilla**'
  }, 'snap: Felder inkl. Revision')

  // 3. Autoremove-Simulationsparser
  const autoremove = parseAptRemovalSimulation(
    [
      'Reading package lists...',
      'Remv libunused1 [1.2.3]',
      'Purg libold-config [0.9] (old configuration)',
      'Remv libunused1 [1.2.3]',
      '0 upgraded, 0 newly installed, 2 to remove and 0 not upgraded.'
    ].join('\n')
  )
  equal(autoremove, ['libunused1', 'libold-config'], 'autoremove: Remv und Purg dedupliziert')

  // 3b. Desktop-Entry-Parser darf [Desktop Action]-Abschnitte nicht in [Desktop Entry] übernehmen
  const parsedDesktop = parseDesktopEntryMainSection(
    [
      '[Desktop Entry]',
      'Type=Application',
      'Name=Google Chrome',
      'Comment[de]=Im Internet surfen',
      'Icon=google-chrome',
      '',
      '[Desktop Action new-window]',
      'Name=New Window',
      'Name[de]=Neues Fenster',
      'Icon=other-icon'
    ].join('\n')
  )
  equal(
    parsedDesktop,
    {
      name: 'Google Chrome',
      comment: 'Im Internet surfen',
      icon: 'google-chrome',
      noDisplay: false
    },
    'desktop: Hauptabschnitt ignoriert [Desktop Action]-Name'
  )

  // 4. Leftover-Scan (APT XDG, Flatpak, Symlink-Schutz, Post-Purge-Regression)
  const root = mkdtempSync(join(tmpdir(), 'deep-uninstaller-leftover-'))
  try {
    const home = join(root, 'home')
    const outside = join(root, 'outside')
    const customConfig = join(home, '.custom-config')
    mkdirSync(join(customConfig, 'vlc'), { recursive: true })
    mkdirSync(join(home, '.cache', 'vlc'), { recursive: true })
    mkdirSync(join(home, '.local', 'share', 'vlc'), { recursive: true })
    mkdirSync(join(home, '.local', 'state', 'vlc'), { recursive: true })
    mkdirSync(join(home, '.var', 'app', 'org.videolan.VLC'), { recursive: true })
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(customConfig, 'vlc', 'vlcrc'), 'config')
    writeFileSync(join(home, '.local', 'state', 'vlc', 'state.db'), 'state')
    writeFileSync(join(home, '.var', 'app', 'org.videolan.VLC', 'data.bin'), 'flatpak-data')
    writeFileSync(join(outside, 'secret.txt'), 'keep-me')
    // Symlink im .config-Pfad darf nicht akzeptiert oder gelöscht werden
    symlinkSync(outside, join(home, '.config-escape'))
    mkdirSync(join(home, '.config'), { recursive: true })
    symlinkSync(outside, join(home, '.config', 'evilpkg'))

    const vlcPkg = makePackage({ id: 'apt:vlc', source: 'apt', name: 'vlc', kind: 'application' })
    const fpPkg = makePackage({ id: 'flatpak:org.videolan.VLC', source: 'flatpak', name: 'org.videolan.VLC', kind: 'application' })
    const evilPkg = makePackage({ id: 'apt:evilpkg', source: 'apt', name: 'evilpkg', kind: 'application' })

    const scanEnv = { XDG_CONFIG_HOME: customConfig }
    const candidates = await scanLeftovers(
      [vlcPkg.id, fpPkg.id, evilPkg.id],
      [vlcPkg, fpPkg, evilPkg],
      { homeDir: home, env: scanEnv }
    )

    ok(candidates.some((c) => c.path === join(customConfig, 'vlc')), 'leftover: benutzerdefiniertes XDG_CONFIG_HOME erkannt')
    ok(candidates.some((c) => c.path === join(home, '.local', 'state', 'vlc')), 'leftover: .local/state erkannt')
    ok(candidates.some((c) => c.path === join(home, '.var', 'app', 'org.videolan.VLC')), 'leftover: Flatpak ~/.var/app erkannt')
    ok(!candidates.some((c) => c.packageId === evilPkg.id), 'leftover: Symlink-Ziel außerhalb Home abgelehnt')

    // Regressionstest: Auch wenn die Pakete bereits gepurgt sind (nur targets aus Vorschau übergeben),
    // müssen ausgewählte Leftover-Ordner zuverlässig gelöscht werden, abgewählte jedoch erhalten bleiben.
    const toDelete = candidates
      .filter((c) => c.path.endsWith('/.local/state/vlc') || c.path.endsWith('/org.videolan.VLC'))
      .map((c) => c.id)
    equal(toDelete.length, 2, 'leftover: genau zwei Ziel-IDs ausgewählt')

    await removeLeftovers(
      [vlcPkg.id, fpPkg.id],
      toDelete,
      [vlcPkg, fpPkg],
      undefined,
      { homeDir: home, env: scanEnv }
    )

    ok(!existsSync(join(home, '.local', 'state', 'vlc')), 'leftover: ausgewählter APT-State-Ordner gelöscht')
    ok(!existsSync(join(home, '.var', 'app', 'org.videolan.VLC')), 'leftover: ausgewählter Flatpak-Ordner gelöscht')
    ok(existsSync(join(customConfig, 'vlc')), 'leftover: nicht ausgewählter Config-Ordner bleibt erhalten')
    ok(existsSync(join(outside, 'secret.txt')), 'leftover: externes Symlink-Ziel bleibt unberührt')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }

  await checkRemovalPreviews()

  console.log(`\nOK – ${checks} Uninstaller-Prüfungen bestanden.`)
}

main().catch((error) => {
  console.error('FEHLER:', error)
  process.exit(1)
})
