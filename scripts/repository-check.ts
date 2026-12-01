import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildRepositoryRemovalPlan,
  parseDeb822Content,
  parseListContent,
  parsePolicyOutput,
  scanRepositories
} from '../src/main/repository-service'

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
  // 1. Einzeilen-Format mit signed-by
  const listEntries = parseListContent(
    '/etc/apt/sources.list.d/cloudflare-client.list',
    'deb [arch=amd64 signed-by=/usr/share/keyrings/cloudflare-warp-archive-keyring.gpg] https://pkg.cloudflareclient.com/ noble main'
  )
  equal(listEntries.length, 1, 'list: ein Eintrag')
  equal(listEntries[0].uri, 'https://pkg.cloudflareclient.com/', 'list: URI')
  equal(listEntries[0].suites, ['noble'], 'list: Suite')
  equal(listEntries[0].components, ['main'], 'list: Komponente')
  equal(
    listEntries[0].keyrings,
    ['/usr/share/keyrings/cloudflare-warp-archive-keyring.gpg'],
    'list: Schlüssel'
  )

  // 1b. Einzeilen-Format mit in Anführungszeichen gesetztem signed-by
  const quotedListEntries = parseListContent(
    '/etc/apt/sources.list.d/quoted.list',
    'deb [arch=amd64 signed-by="/usr/share/keyrings/example.gpg"] https://pkg.example.com/ noble main'
  )
  equal(
    quotedListEntries[0]?.keyrings,
    ['/usr/share/keyrings/example.gpg'],
    'list: Schlüssel in Anführungszeichen'
  )

  // 2. deb822-Format
  const deb822 = parseDeb822Content(
    '/etc/apt/sources.list.d/docker.sources',
    'Types: deb\nURIs: https://download.docker.com/linux/ubuntu\nSuites: noble\nComponents: stable\nSigned-By: /etc/apt/keyrings/docker.asc\n'
  )
  equal(deb822.length, 1, 'deb822: ein Eintrag')
  equal(deb822[0].components, ['stable'], 'deb822: Komponente')
  equal(deb822[0].keyrings, ['/etc/apt/keyrings/docker.asc'], 'deb822: Schlüssel')

  // 3. apt-cache policy: nur installierte Version zählt
  const policy = parsePolicyOutput(
    [
      'foo:',
      '  Installed: 1.0',
      '  Candidate: 1.0',
      '  Version table:',
      ' *** 1.0 500',
      '        500 https://pkg.example.com stable/main amd64 Packages',
      '        100 /var/lib/dpkg/status',
      'bar:',
      '  Installed: (none)',
      '  Candidate: 2.0',
      '  Version table:',
      '     2.0 500',
      '        500 https://pkg.example.com stable/main amd64 Packages',
      'warpinator:',
      '  Installed: 2.0.4+zena',
      '  Candidate: 2.0.4+zena',
      '  Version table:',
      ' *** 2.0.4+zena 500',
      '        500 http://linux-mint.froonix.org zena/backport amd64 Packages',
      '        100 /var/lib/dpkg/status'
    ].join('\n')
  )
  equal(policy.get('foo'), ['https://pkg.example.com'], 'policy: installierte Herkunft')
  equal(policy.has('bar'), false, 'policy: Kandidat ohne Installation ignoriert')
  equal(policy.get('warpinator'), ['http://linux-mint.froonix.org'], 'policy: Mint-Mirror')

  // 4. Scan in Sandbox
  const root = await mkdtemp(join(tmpdir(), 'deep-uninstaller-repo-'))
  const sourcesDir = join(root, 'sources.list.d')
  const keyringDir = join(root, 'keyrings')
  await mkdir(sourcesDir, { recursive: true })
  await mkdir(keyringDir, { recursive: true })
  const mainFile = join(root, 'sources.list')
  await writeFile(mainFile, '')
  const keyring = join(keyringDir, 'example.gpg')
  await writeFile(keyring, 'dummy')
  await writeFile(
    join(sourcesDir, 'thirdparty.list'),
    `deb [signed-by=${keyring}] https://pkg.example.com/ stable main\n`
  )
  await writeFile(
    join(sourcesDir, 'shared.list'),
    `deb [signed-by=${keyring}] https://repo.example.org/ stable main\n`
  )
  await writeFile(
    join(sourcesDir, 'official-package-repositories.list'),
    'deb http://archive.ubuntu.com/ubuntu noble main\n'
  )
  await writeFile(
    join(sourcesDir, 'mixed.list'),
    'deb http://archive.ubuntu.com/ubuntu noble main\ndeb https://extra.example.net/ stable main\n'
  )

  const paths = { mainFile, sourcesDir, keyringDirs: [keyringDir] }
  const scan = await scanRepositories({ paths, policyOutput: policyText(policy) })
  ok(scan.sourceCount >= 5, 'scan: alle Einträge gezählt')
  const thirdParty = scan.repositories.find((repo) => repo.file.endsWith('thirdparty.list'))
  const shared = scan.repositories.find((repo) => repo.file.endsWith('shared.list'))
  const mixed = scan.repositories.find((repo) => repo.file.endsWith('mixed.list'))
  ok(thirdParty, 'scan: Drittanbieter gefunden')
  ok(shared, 'scan: zweite Drittanbieter-Quelle gefunden')
  ok(mixed, 'scan: gemischte Datei gefunden')
  ok(!scan.repositories.some((repo) => repo.file.endsWith('official-package-repositories.list')), 'scan: offizielle Datei ausgeblendet')
  equal(thirdParty?.usedBy, ['foo'], 'scan: Nutzung nur durch installiertes Paket')
  equal(thirdParty?.removable, true, 'scan: reine Drittanbieter-Datei entfernbar')
  equal(thirdParty?.sharedKeyrings, [keyring], 'scan: geteilter Schlüssel erkannt')
  equal(mixed?.removable, false, 'scan: gemischte Datei gesperrt')
  ok(mixed?.blockedReason?.includes('offizielle'), 'scan: Grund für Sperre')

  // 5. Löschplan: geteilter Schlüssel bleibt zuerst erhalten
  const planShared = await buildRepositoryRemovalPlan([thirdParty!.id], paths)
  equal(planShared.files, [join(sourcesDir, 'thirdparty.list')], 'plan: Quelldatei')
  equal(planShared.keyrings, [], 'plan: geteilter Schlüssel bleibt')

  // 6. Nach Entfernen der zweiten Quelle darf der Schlüssel mit
  await rm(join(sourcesDir, 'shared.list'))
  const scan2 = await scanRepositories({ paths, policyOutput: policyText(policy), force: true })
  const thirdParty2 = scan2.repositories.find((repo) => repo.file.endsWith('thirdparty.list'))
  equal(thirdParty2?.sharedKeyrings, [], 'scan2: Schlüssel nicht mehr geteilt')
  const planSolo = await buildRepositoryRemovalPlan([thirdParty2!.id], paths)
  equal(planSolo.keyrings, [keyring], 'plan2: Schlüssel wird mit entfernt')

  // 7. IDs sind strikt validiert
  await assert.rejects(() => buildRepositoryRemovalPlan(['repo:../../etc/passwd'], paths), /Ungültige/)
  await assert.rejects(() => buildRepositoryRemovalPlan([], paths), /zwischen einer und 20/)
  checks += 2

  await rm(root, { recursive: true, force: true })

  // 8. Echter Systemzustand (nur lesend)
  const real = await scanRepositories({ force: true })
  ok(real.sourceCount > 0, 'system: Quelldateien gelesen')
  ok(
    !real.repositories.some((repo) => repo.file.endsWith('official-package-repositories.list')),
    'system: offizielle Mint-Quellen ausgeblendet'
  )
  const cloudflare = real.repositories.find((repo) => repo.file.endsWith('cloudflare-client.list'))
  if (cloudflare) {
    ok(cloudflare.removable, 'system: Cloudflare-Quelle entfernbar')
    equal(cloudflare.usedBy, [], 'system: Cloudflare-Quelle ungenutzt')
    ok(
      cloudflare.keyrings.includes('/usr/share/keyrings/cloudflare-warp-archive-keyring.gpg'),
      'system: Cloudflare-Schlüssel erkannt'
    )
  }

  console.log(`\nOK – ${checks} Prüfungen bestanden.`)
}

function policyText(policy: Map<string, string[]>): string {
  const lines: string[] = []
  for (const [pkg, origins] of policy) {
    lines.push(`${pkg}:`, '  Installed: 1.0', '  Candidate: 1.0', '  Version table:', ' *** 1.0 500')
    for (const origin of origins) lines.push(`        500 ${origin} stable/main amd64 Packages`)
    lines.push('        100 /var/lib/dpkg/status')
  }
  return lines.join('\n')
}

main().catch((error) => {
  console.error('FEHLER:', error)
  process.exit(1)
})
