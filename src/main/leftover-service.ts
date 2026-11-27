import { createHash } from 'node:crypto'
import { lstat, realpath, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type { InstalledPackage, LeftoverCandidate, LeftoverKind } from '../shared/types'
import { basePackageName } from './protected-packages'
import { runSuccessful } from './command-runner'

const knownPaths: Record<
  string,
  Array<{ path: string; kind: LeftoverKind; shared?: boolean; note?: string }>
> = {
  firefox: [
    { path: '.mozilla', kind: 'data', shared: true, note: 'Enthält alle Firefox-Profile.' },
    { path: '.cache/mozilla', kind: 'cache' }
  ],
  'firefox-esr': [
    { path: '.mozilla', kind: 'data', shared: true, note: 'Enthält alle Firefox-Profile.' },
    { path: '.cache/mozilla', kind: 'cache' }
  ],
  chromium: [
    { path: '.config/chromium', kind: 'config' },
    { path: '.cache/chromium', kind: 'cache' }
  ],
  'chromium-browser': [
    { path: '.config/chromium', kind: 'config' },
    { path: '.cache/chromium', kind: 'cache' }
  ],
  'google-chrome-stable': [
    { path: '.config/google-chrome', kind: 'config' },
    { path: '.cache/google-chrome', kind: 'cache' }
  ],
  steam: [
    { path: '.steam', kind: 'data', shared: true, note: 'Enthält Steam-Konfiguration und möglicherweise Spielstände.' },
    { path: '.local/share/Steam', kind: 'data', shared: true, note: 'Enthält Bibliotheksdaten und möglicherweise Spiele.' }
  ],
  discord: [
    { path: '.config/discord', kind: 'config' },
    { path: '.cache/discord', kind: 'cache' }
  ],
  'spotify-client': [
    { path: '.config/spotify', kind: 'config' },
    { path: '.cache/spotify', kind: 'cache' }
  ],
  code: [
    { path: '.config/Code', kind: 'config' },
    { path: '.vscode', kind: 'data', shared: true, note: 'Enthält Erweiterungen und benutzerdefinierte Daten.' }
  ],
  slack: [
    { path: '.config/Slack', kind: 'config' },
    { path: '.cache/Slack', kind: 'cache' }
  ],
  zoom: [
    { path: '.config/zoom', kind: 'config' },
    { path: '.zoom', kind: 'data', note: 'Kann Meeting-Aufzeichnungen enthalten.' }
  ],
  thunderbird: [
    { path: '.thunderbird', kind: 'data', shared: true, note: 'Enthält E-Mail-Konten und lokale Postfächer.' },
    { path: '.cache/thunderbird', kind: 'cache' }
  ],
  vlc: [
    { path: '.config/vlc', kind: 'config' },
    { path: '.cache/vlc', kind: 'cache' }
  ],
  gimp: [
    { path: '.config/GIMP', kind: 'config', shared: true, note: 'Enthält GIMP-Einstellungen und zuletzt geöffnete Projekte.' },
    { path: '.cache/GIMP', kind: 'cache' }
  ],
  libreoffice: [
    { path: '.config/libreoffice', kind: 'config', shared: true, note: 'Enthält LibreOffice-Benutzereinstellungen.' }
  ]
}

function safeHomePath(home: string, candidate: string): string | null {
  const target = resolve(home, candidate)
  const rel = relative(home, target)
  if (!rel || rel.startsWith(`..${sep}`) || rel === '..' || isAbsolute(rel)) return null
  return target
}

function leftoverId(packageId: string, path: string): string {
  return `${packageId}:${createHash('sha256').update(path).digest('hex').slice(0, 16)}`
}

async function isSafeExistingPath(home: string, path: string): Promise<boolean> {
  try {
    const [realHome, realTarget] = await Promise.all([realpath(home), realpath(path)])
    const rel = relative(realHome, realTarget)
    if (!rel || rel.startsWith(`..${sep}`) || rel === '..' || isAbsolute(rel)) return false

    let current = home
    const parts = relative(home, path).split(sep)
    for (const part of parts) {
      current = resolve(current, part)
      const stat = await lstat(current)
      if (stat.isSymbolicLink()) return false
    }
    return true
  } catch {
    return false
  }
}

async function measurePath(path: string): Promise<number> {
  try {
    const result = await runSuccessful('/usr/bin/du', ['-sb', '--', path], {
      timeoutMs: 30_000,
      maxBufferBytes: 1024 * 1024
    })
    return Number.parseInt(result.stdout.split('\t')[0], 10) || 0
  } catch {
    return 0
  }
}

export async function scanLeftovers(
  packageIds: string[],
  packages: InstalledPackage[]
): Promise<LeftoverCandidate[]> {
  const selected = new Set(packageIds)
  const home = homedir()
  const found = new Map<string, LeftoverCandidate>()

  for (const pkg of packages) {
    if (!selected.has(pkg.id) || pkg.source !== 'apt' || pkg.kind !== 'application') continue
    const base = basePackageName(pkg.name)
    const candidates = [
      ...(knownPaths[base] ?? []),
      { path: `.config/${base}`, kind: 'config' as const },
      { path: `.cache/${base}`, kind: 'cache' as const },
      { path: `.local/share/${base}`, kind: 'data' as const }
    ]

    for (const candidate of candidates) {
      const path = safeHomePath(home, candidate.path)
      if (!path) continue
      const id = leftoverId(pkg.id, path)
      if (found.has(id)) continue
      try {
        if (!(await isSafeExistingPath(home, path))) continue
        found.set(id, {
          id,
          packageId: pkg.id,
          path,
          label: candidate.path,
          kind: candidate.kind,
          sizeBytes: await measurePath(path),
          shared: candidate.shared ?? false,
          note: candidate.note
        })
      } catch {
        // Nicht vorhandene Datenverzeichnisse werden nicht als Rest ausgewiesen.
      }
    }
  }

  return [...found.values()].sort((a, b) => b.sizeBytes - a.sizeBytes)
}

export async function removeLeftovers(
  packageIds: string[],
  leftoverIds: string[],
  packages: InstalledPackage[],
  onLog?: (message: string) => void
): Promise<void> {
  const selectedPackages = new Set(packageIds)
  const selectedLeftovers = new Set(leftoverIds)
  const candidates = await scanLeftovers(packageIds, packages)

  for (const candidate of candidates) {
    if (!selectedLeftovers.has(candidate.id) || !selectedPackages.has(candidate.packageId)) continue
    if (!(await isSafeExistingPath(homedir(), candidate.path))) {
      throw new Error(`Sicherheitsabbruch: ${candidate.path} ist kein sicherer Ordner im Home-Verzeichnis.`)
    }
    onLog?.(`Entferne Benutzerdaten: ${candidate.path}`)
    await rm(candidate.path, { recursive: true, force: true })
  }
}
