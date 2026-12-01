import { createHash } from 'node:crypto'
import { lstat, realpath, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type { InstalledPackage, LeftoverCandidate, LeftoverKind } from '../shared/types'
import { mapConcurrent, runSuccessful } from './command-runner'
import { basePackageName, validatePackageName } from './protected-packages'

export interface LeftoverScanOptions {
  homeDir?: string
  env?: NodeJS.ProcessEnv
}

interface CandidateTemplate {
  path: string
  kind: LeftoverKind
  shared?: boolean
  note?: string
}

const knownPaths: Record<string, CandidateTemplate[]> = {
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

function resolveXdgRelative(
  home: string,
  envValue: string | undefined,
  fallbackRelative: string
): string {
  if (!envValue || !isAbsolute(envValue)) return fallbackRelative
  const resolved = resolve(envValue)
  const rel = relative(home, resolved)
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return fallbackRelative
  }
  return rel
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
  packages: InstalledPackage[],
  options: LeftoverScanOptions = {}
): Promise<LeftoverCandidate[]> {
  const selected = new Set(packageIds)
  const home = options.homeDir ?? homedir()
  const env = options.env ?? process.env
  const configRel = resolveXdgRelative(home, env.XDG_CONFIG_HOME, '.config')
  const cacheRel = resolveXdgRelative(home, env.XDG_CACHE_HOME, '.cache')
  const dataRel = resolveXdgRelative(home, env.XDG_DATA_HOME, '.local/share')
  const stateRel = resolveXdgRelative(home, env.XDG_STATE_HOME, '.local/state')

  const pendingById = new Map<
    string,
    { packageId: string; path: string; label: string; kind: LeftoverKind; shared: boolean; note?: string }
  >()

  for (const pkg of packages) {
    if (!selected.has(pkg.id)) continue
    let candidates: CandidateTemplate[] = []

    if (pkg.source === 'apt' && pkg.kind === 'application') {
      const base = basePackageName(pkg.name)
      if (!validatePackageName('apt', base)) continue
      candidates = [
        ...(knownPaths[base] ?? []),
        { path: `${configRel}/${base}`, kind: 'config' },
        { path: `${cacheRel}/${base}`, kind: 'cache' },
        { path: `${dataRel}/${base}`, kind: 'data' },
        { path: `${stateRel}/${base}`, kind: 'data' }
      ]
    } else if (pkg.source === 'flatpak') {
      if (!validatePackageName('flatpak', pkg.name)) continue
      candidates = [
        {
          path: `.var/app/${pkg.name}`,
          kind: 'data',
          shared: false,
          note: 'Flatpak-Benutzerdaten und Einstellungen (Sandbox).'
        }
      ]
    } else {
      continue
    }

    for (const candidate of candidates) {
      const targetPath = safeHomePath(home, candidate.path)
      if (!targetPath) continue
      const id = leftoverId(pkg.id, targetPath)
      if (pendingById.has(id)) continue
      pendingById.set(id, {
        packageId: pkg.id,
        path: targetPath,
        label: candidate.path,
        kind: candidate.kind,
        shared: candidate.shared ?? false,
        note: candidate.note
      })
    }
  }

  const measured = await mapConcurrent(
    [...pendingById.entries()],
    8,
    async ([id, entry]): Promise<LeftoverCandidate | null> => {
      try {
        if (!(await isSafeExistingPath(home, entry.path))) return null
        return {
          id,
          packageId: entry.packageId,
          path: entry.path,
          label: entry.label,
          kind: entry.kind,
          sizeBytes: await measurePath(entry.path),
          shared: entry.shared,
          note: entry.note
        }
      } catch {
        // Nicht vorhandene Datenverzeichnisse werden nicht als Rest ausgewiesen.
        return null
      }
    }
  )

  return measured
    .filter((entry): entry is LeftoverCandidate => entry !== null)
    .sort((a, b) => b.sizeBytes - a.sizeBytes)
}

export async function removeLeftovers(
  packageIds: string[],
  leftoverIds: string[],
  packages: InstalledPackage[],
  onLog?: (message: string) => void,
  options: LeftoverScanOptions = {}
): Promise<void> {
  const home = options.homeDir ?? homedir()
  const selectedPackages = new Set(packageIds)
  const selectedLeftovers = new Set(leftoverIds)
  const candidates = await scanLeftovers(packageIds, packages, options)

  for (const candidate of candidates) {
    if (!selectedLeftovers.has(candidate.id) || !selectedPackages.has(candidate.packageId)) continue
    if (!(await isSafeExistingPath(home, candidate.path))) {
      throw new Error(`Sicherheitsabbruch: ${candidate.path} ist kein sicherer Ordner im Home-Verzeichnis.`)
    }
    onLog?.(`Entferne Benutzerdaten: ${candidate.path}`)
    await rm(candidate.path, { recursive: true, force: true })
  }
}
