import assert from 'node:assert/strict'
import {
  listConfigResidues,
  parseRegisteredFiles,
  parseResidueStatus,
  validateResidueIds
} from '../src/main/residue-service'

let checks = 0

function ok(condition: unknown, message: string): void {
  assert.ok(condition, message)
  checks += 1
}

function equal<T>(actual: T, expected: T, message: string): void {
  assert.deepEqual(actual, expected, message)
  checks += 1
}

async function main(): Promise<void> {
  const status = parseResidueStatus(
    [
      'bash\tii \t5.2.21\tGNU Bourne Again SHell',
      'lmstudio-bionic\trc \t1.2.3+7\tDiscover, download, and run LLMs locally',
      'opencode\trc \t2.4.2\t',
      'unbekannt\tun \t0\tUnbekannt'
    ].join('\n')
  )
  equal(status.length, 4, 'status: alle Zeilen gelesen')
  equal(status[1].name, 'lmstudio-bionic', 'status: Name')
  equal(status[1].status, 'rc', 'status: rc erkannt')
  equal(status[2].summary, '', 'status: leere Beschreibung')
  equal(status.filter((entry) => entry.status.startsWith('rc')).length, 2, 'status: zwei rc-Einträge')

  const files = parseRegisteredFiles('/etc/foo.conf\n/usr/share/doc/foo/copyright\n/\nrelativ/pfad\n\n/etc/bar.conf')
  equal(files, ['/etc/foo.conf', '/usr/share/doc/foo/copyright', '/etc/bar.conf'], 'files: absolute Pfade gefiltert')

  equal(validateResidueIds(['residue:foo', 'residue:libfoo:amd64']), ['residue:foo', 'residue:libfoo:amd64'], 'ids: gültig')
  for (const bad of ['residue:../../etc/passwd', 'residue:', 'apt:foo', 'residue:Foo', '']) {
    assert.throws(() => validateResidueIds([bad]), /Ungültige|zwischen einer und 50/)
    checks += 1
  }

  const real = await listConfigResidues(true)
  ok(Array.isArray(real.residues), 'system: Scan liefert Liste')
  for (const residue of real.residues) {
    ok(/^residue:[a-z0-9][a-z0-9+.-]*(?::[a-z0-9][a-z0-9-]*)?$/.test(residue.id), `system: gültige ID für ${residue.name}`)
    ok(residue.files.every((file) => file.startsWith('/')), `system: absolute Dateien für ${residue.name}`)
    ok(residue.fileCount >= residue.files.length, `system: Dateizähler für ${residue.name}`)
  }
  ok(!real.residues.some((residue) => residue.name === 'bash'), 'system: installierte Pakete sind keine Reste')

  console.log(`\nOK – ${checks} Prüfungen bestanden. Aktuell ${real.residues.length} Paketrest(e): ${real.residues.map((residue) => residue.name).join(', ') || 'keine'}`)
}

main().catch((error) => {
  console.error('FEHLER:', error)
  process.exit(1)
})
