import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import os from 'node:os'
import type {
  InstalledPackage,
  PackageListResult,
  PackageSource,
  SystemInfo
} from '../shared/types'
import { commandExists, runCommand, runSuccessful } from './command-runner'
import { basePackageName, isProtectedPackage } from './protected-packages'
import { isMintStandardPackage } from './mint-standard-packages'

let applicationPackageCache: Promise<Set<string>> | undefined

async function detectApplicationPackages(): Promise<Set<string>> {
  if (applicationPackageCache) return applicationPackageCache

  applicationPackageCache = (async () => {
    const result = new Set<string>()
    let files: string[]
    try {
      files = await readdir('/var/lib/dpkg/info')
    } catch {
      return result
    }

    for (const file of files) {
      if (!file.endsWith('.list')) continue
      try {
        const content = await readFile(join('/var/lib/dpkg/info', file), 'utf8')
        if (/\.desktop(?:\r?\n|$)/.test(content)) {
          result.add(basePackageName(file.slice(0, -5)))
        }
      } catch {
        // Ein einzelner nicht lesbarer Eintrag darf die Paketliste nicht blockieren.
      }
    }
    return result
  })()

  return applicationPackageCache
}

function parseSize(value: string): number {
  const normalized = value.trim().replace(',', '.')
  const match = normalized.match(/^([\d.]+)\s*(B|KB|MB|GB|TB|KiB|MiB|GiB|TiB)?$/i)
  if (!match) return 0
  const amount = Number.parseFloat(match[1])
  const unit = (match[2] ?? 'B').toUpperCase()
  const factors: Record<string, number> = {
    B: 1,
    KB: 1000,
    MB: 1000 ** 2,
    GB: 1000 ** 3,
    TB: 1000 ** 4,
    KIB: 1024,
    MIB: 1024 ** 2,
    GIB: 1024 ** 3,
    TIB: 1024 ** 4
  }
  return Math.round(amount * (factors[unit] ?? 1))
}

async function listAptPackages(): Promise<InstalledPackage[]> {
  const format = [
    '${binary:Package}',
    '${db:Status-Abbrev}',
    '${Version}',
    '${Architecture}',
    '${Installed-Size}',
    '${Section}',
    '${Priority}',
    '${Essential}',
    '${binary:Summary}',
    '${Homepage}'
  ].join('\t')

  const aptMarkAvailable = await commandExists('/usr/bin/apt-mark')
  const [query, manualResult, applicationPackages] = await Promise.all([
    runSuccessful('/usr/bin/dpkg-query', ['-W', `-f=${format}\n`], {
      maxBufferBytes: 32 * 1024 * 1024
    }),
    aptMarkAvailable
      ? runSuccessful('/usr/bin/apt-mark', ['showmanual'])
      : Promise.resolve({ code: 0, stdout: '', stderr: '', timedOut: false }),
    detectApplicationPackages()
  ])

  const manual = new Set(manualResult.stdout.split('\n').map((line) => line.trim()).filter(Boolean))
  const packages: InstalledPackage[] = []

  for (const line of query.stdout.split('\n')) {
    if (!line) continue
    const [
      name,
      status,
      version,
      architecture,
      installedSize,
      section,
      priority,
      essential,
      summary,
      homepage
    ] = line.split('\t')

    if (!name || !status.startsWith('ii')) continue
    const base = basePackageName(name)
    const isApplication = applicationPackages.has(base) || /^(games|graphics|mail|sound|video|web)$/.test(section)
    const isLibrary = section === 'libs' || base.startsWith('lib') || base.startsWith('gir1.2-')
    const kind = isApplication ? 'application' : isLibrary ? 'library' : 'system'
    const isEssential = essential.trim().toLowerCase() === 'yes'

    packages.push({
      id: `apt:${name}`,
      source: 'apt',
      name,
      displayName: summary || name,
      description: summary || 'Keine Beschreibung verfügbar.',
      version: version || '—',
      architecture: architecture || '—',
      sizeBytes: Math.max(0, Number.parseInt(installedSize, 10) || 0) * 1024,
      section: section || '—',
      homepage: homepage || '',
      kind,
      isMintStandard: isMintStandardPackage(name, 'apt'),
      isManual: manual.has(name) || manual.has(base),
      isEssential,
      isProtected: isProtectedPackage(name, 'apt', isEssential, priority)
    })
  }

  return packages.sort((a, b) => a.displayName.localeCompare(b.displayName, 'de'))
}

async function listFlatpakPackages(): Promise<InstalledPackage[]> {
  if (!(await commandExists('/usr/bin/flatpak'))) return []

  const result = await runSuccessful('/usr/bin/flatpak', [
    'list',
    '--app',
    '--columns=application,name,version,installation'
  ])
  const packages: InstalledPackage[] = []

  for (const line of result.stdout.split('\n')) {
    if (!line.trim()) continue
    const [name, displayName, version, installation] = line.split('\t')
    if (!name) continue

    let sizeBytes = 0
    let description = ''
    try {
      const [sizeResult, infoResult] = await Promise.all([
        runSuccessful('/usr/bin/flatpak', ['info', '--show-size', name]),
        runSuccessful('/usr/bin/flatpak', ['info', name])
      ])
      sizeBytes = parseSize(sizeResult.stdout)
      description =
        infoResult.stdout
          .split('\n')
          .find((entry) => entry.toLowerCase().startsWith('description:'))
          ?.slice('description:'.length)
          .trim() || `Flatpak-Anwendung aus ${installation || 'System'}`
    } catch {
      description = 'Flatpak-Anwendung'
    }

    packages.push({
      id: `flatpak:${name}`,
      source: 'flatpak',
      name,
      displayName: displayName || name,
      description,
      version: version || '—',
      architecture: '—',
      sizeBytes,
      section: 'Flatpak',
      homepage: '',
      kind: 'application',
      isMintStandard: false,
      isManual: true,
      isEssential: false,
      isProtected: isProtectedPackage(name, 'flatpak', false)
    })
  }

  return packages.sort((a, b) => a.displayName.localeCompare(b.displayName, 'de'))
}

async function listSnapPackages(): Promise<InstalledPackage[]> {
  if (!(await commandExists('/usr/bin/snap'))) return []

  const result = await runSuccessful('/usr/bin/snap', ['list'])
  const packages: InstalledPackage[] = []

  for (const line of result.stdout.split('\n').slice(1)) {
    const match = line.match(/^(\S+)\s+(\S+)\s+(\d+)\s+(\S+)\s+(\S+)(?:\s+.*)?$/)
    if (!match) continue
    const [, name, version, , tracking, publisher] = match
    packages.push({
      id: `snap:${name}`,
      source: 'snap',
      name,
      displayName: name,
      description: `${publisher} · ${tracking}`,
      version: version || '—',
      architecture: '—',
      sizeBytes: 0,
      section: 'Snap',
      homepage: '',
      kind: /^(core|core\d+|bare|snapd|gnome-\d+-\d+|kde-frameworks-\d+)$/.test(name)
        ? 'system'
        : 'application',
      isMintStandard: false,
      isManual: true,
      isEssential: false,
      isProtected: isProtectedPackage(name, 'snap', false)
    })
  }

  return packages.sort((a, b) => a.displayName.localeCompare(b.displayName, 'de'))
}

export async function listPackages(): Promise<PackageListResult> {
  const [apt, flatpak, snap, aptAvailable, flatpakAvailable, snapAvailable] = await Promise.all([
    listAptPackages(),
    listFlatpakPackages(),
    listSnapPackages(),
    commandExists('/usr/bin/dpkg-query'),
    commandExists('/usr/bin/flatpak'),
    commandExists('/usr/bin/snap')
  ])

  return {
    packages: [...apt, ...flatpak, ...snap],
    availableSources: {
      apt: aptAvailable,
      flatpak: flatpakAvailable,
      snap: snapAvailable
    },
    scannedAt: new Date().toISOString()
  }
}

export async function getSystemInfo(): Promise<SystemInfo> {
  let osName = 'Linux'
  let osVersion = os.release()
  try {
    const osRelease = await readFile('/etc/os-release', 'utf8')
    osName = osRelease.match(/^PRETTY_NAME=(.+)$/m)?.[1]?.replace(/^"|"$/g, '') ?? osName
    osVersion = osRelease.match(/^VERSION_ID=(.+)$/m)?.[1]?.replace(/^"|"$/g, '') ?? osVersion
  } catch {
    // Die allgemeinen Systeminformationen bleiben auch ohne os-release nutzbar.
  }

  return {
    platform: process.platform,
    arch: process.arch,
    osName,
    osVersion,
    desktop: process.env.XDG_CURRENT_DESKTOP || process.env.DESKTOP_SESSION || 'Unbekannt'
  }
}

export async function runPreviewSimulation(names: string[]): Promise<string[]> {
  const result = await runSuccessful('/usr/bin/apt-get', ['-s', '--auto-remove', 'purge', ...names], {
    maxBufferBytes: 16 * 1024 * 1024
  })
  const removed = new Set<string>()
  for (const line of result.stdout.split('\n')) {
    const match = line.match(/^(?:Remv|Purg)\s+(\S+)/)
    if (match) removed.add(match[1])
  }
  return [...removed]
}

export function aptPurgeArgs(names: string[]): string[] {
  return ['-y', '--auto-remove', 'purge', ...names]
}

export async function executeAptPurge(
  names: string[],
  onLog?: (chunk: string) => void
): Promise<void> {
  await runSuccessful(
    '/usr/bin/pkexec',
    [
      '/usr/bin/env',
      'DEBIAN_FRONTEND=noninteractive',
      '/usr/bin/apt-get',
      ...aptPurgeArgs(names)
    ],
    {
      timeoutMs: 30 * 60_000,
      maxBufferBytes: 32 * 1024 * 1024,
      onStdout: onLog,
      onStderr: onLog
    }
  )
}

export async function executeAptClean(onLog?: (chunk: string) => void): Promise<void> {
  await runSuccessful(
    '/usr/bin/pkexec',
    ['/usr/bin/env', 'DEBIAN_FRONTEND=noninteractive', '/usr/bin/apt-get', 'clean'],
    {
      timeoutMs: 5 * 60_000,
      onStdout: onLog,
      onStderr: onLog
    }
  )
}
