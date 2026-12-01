import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

async function main(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'deep-local-installer-check-'))
  const home = join(root, 'home')
  mkdirSync(home, { recursive: true })
  process.env.DEEP_UNINSTALLER_LOCAL_HOME = home

  const {
    desktopExec,
    installLocalApp,
    listLocalApps,
    previewLocalInstall,
    removeLocalApp
  } = await import('../src/main/local-installer-service')

  let checks = 0
  const check = (condition: unknown, message: string): void => {
    assert(condition, message)
    checks += 1
  }

  function archiveFrom(name: string, source: string, member: string): string {
    const archive = join(root, `${name}.tar.gz`)
    execFileSync('/usr/bin/tar', ['-czf', archive, '-C', source, member])
    return archive
  }

  try {
    const validSource = join(root, 'valid-source')
    const validDir = join(validSource, 'portable-check')
    mkdirSync(validDir, { recursive: true })
    copyFileSync('/usr/bin/true', join(validDir, 'portable-check'))
    chmodSync(join(validDir, 'portable-check'), 0o755)
    writeFileSync(join(validDir, 'portable-check.desktop'), [
      '[Desktop Entry]',
      'Type=Application',
      'Name=Portable Check',
      'Exec=portable-check',
      'Terminal=false',
      ''
    ].join('\n'))
    const validArchive = archiveFrom('valid', validSource, 'portable-check')

    const preview = await previewLocalInstall(validArchive)
    check(!preview.blocked, 'Ein fertiges ELF-Programm muss als portable App erkannt werden.')
    check(preview.name === 'Portable Check', 'Der App-Name muss aus der .desktop-Datei gelesen werden.')
    check(preview.entrypointRelative === 'portable-check', 'Der Startpunkt muss relativ zum Installationsordner angegeben werden.')
    check(preview.targetDir.startsWith(join(home, '.local', 'opt', 'deep-uninstaller-apps')), 'Die Installation muss im verwalteten Home-Ordner liegen.')

    const installed = await installLocalApp(preview.id)
    check(existsSync(installed.app.entrypoint), 'Das installierte Programm muss existieren.')
    check(existsSync(installed.app.desktopEntry!), 'Der Desktop-Starter muss erstellt werden.')
    check(existsSync(preview.manifestPath), 'Das Installationsmanifest muss geschrieben werden.')
    const listed = await listLocalApps()
    check(listed.apps.length === 1 && listed.apps[0].id === preview.id, 'Die installierte App muss in der lokalen Liste erscheinen.')
    const removed = await removeLocalApp(preview.id)
    check(removed.id === preview.id, 'Die lokale App muss anhand ihrer ID entfernt werden können.')
    check(!existsSync(installed.app.targetDir) && !existsSync(installed.app.desktopEntry!), 'Programmordner und Desktop-Starter müssen beim Entfernen gelöscht werden.')
    check((await listLocalApps()).apps.length === 0, 'Nach dem Entfernen darf keine lokale App mehr gelistet werden.')

    const sourceDir = join(root, 'source')
    mkdirSync(sourceDir)
    writeFileSync(join(sourceDir, 'Makefile'), 'all:\n\t@true\n')
    const sourceArchive = archiveFrom('source', sourceDir, 'Makefile')
    const sourcePreview = await previewLocalInstall(sourceArchive)
    check(sourcePreview.blocked && /Quellcode/.test(sourcePreview.blockReason ?? ''), 'Quellcode ohne fertiges Programm muss blockiert werden.')

    const scriptDir = join(root, 'script')
    mkdirSync(scriptDir)
    writeFileSync(join(scriptDir, 'run.sh'), '#!/bin/sh\nexit 0\n')
    chmodSync(join(scriptDir, 'run.sh'), 0o755)
    const scriptArchive = archiveFrom('script', scriptDir, 'run.sh')
    const scriptPreview = await previewLocalInstall(scriptArchive)
    check(scriptPreview.blocked && /Skripte/.test(scriptPreview.blockReason ?? ''), 'Ausführbare Skripte dürfen nicht automatisch gestartet werden.')

    const linkDir = join(root, 'link')
    mkdirSync(linkDir)
    symlinkSync('/usr/bin/true', join(linkDir, 'linked-program'))
    const linkArchive = archiveFrom('link', linkDir, 'linked-program')
    await assert.rejects(() => previewLocalInstall(linkArchive), /Symlinks|Hardlinks/)
    checks += 1

    const traversalSource = join(root, 'traversal-source')
    mkdirSync(traversalSource)
    writeFileSync(join(traversalSource, 'file'), 'x')
    const traversalArchive = join(root, 'traversal.tar.gz')
    execFileSync('/usr/bin/tar', [
      '-czf',
      traversalArchive,
      '-C',
      traversalSource,
      '--transform=s|^file$|../escape|',
      'file'
    ])
    await assert.rejects(() => previewLocalInstall(traversalArchive), /außerhalb|ungültigen|absoluten/)
    checks += 1

    const changedArchive = join(root, 'changed.tar.gz')
    copyFileSync(validArchive, changedArchive)
    const changedPreview = await previewLocalInstall(changedArchive)
    appendFileSync(changedArchive, 'changed-after-preview')
    await assert.rejects(() => installLocalApp(changedPreview.id), /verändert/)
    checks += 1

    await assert.rejects(() => previewLocalInstall(join(root, 'not-an-archive.zip')), /tar\.gz/)
    checks += 1
    await assert.rejects(() => installLocalApp('invalid'), /Ungültige/)
    checks += 1

    // desktopExec muss % gemäß FreeDesktop-Spezifikation als %% maskieren
    check(
      desktopExec('/home/user/100% app/bin$1') === '"/home/user/100%% app/bin\\$1"',
      'desktopExec muss % als %% und $ als \\$ maskieren.'
    )

    // .tar.xz-Archive müssen ebenfalls unterstützt werden
    const xzArchive = join(root, 'portable-xz.tar.xz')
    execFileSync('/usr/bin/tar', ['-cJf', xzArchive, '-C', validSource, 'portable-check'])
    const xzPreview = await previewLocalInstall(xzArchive)
    check(!xzPreview.blocked, 'Ein fertiges ELF-Programm in einem .tar.xz-Archiv muss unterstützt werden.')
    const xzInstalled = await installLocalApp(xzPreview.id)
    check(existsSync(xzInstalled.app.entrypoint), 'Das aus .tar.xz installierte Programm muss existieren.')
    await removeLocalApp(xzPreview.id)
    check(!existsSync(xzInstalled.app.targetDir), 'Die aus .tar.xz installierte App muss sauber entfernt werden können.')

    console.log(`OK – ${checks} lokale Installer-Prüfungen bestanden.`)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

void main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
