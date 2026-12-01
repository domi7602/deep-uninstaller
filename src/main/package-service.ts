import { readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import os from 'node:os'
import type {
  AptCacheInfo,
  InstalledPackage,
  LeftoverCandidate,
  PackageListResult,
  SystemInfo
} from '../shared/types'
import { commandExists, mapConcurrent, runSuccessful } from './command-runner'
import {
  invalidateDesktopMetadataCache,
  resolveAptDesktopMetadata,
  resolveFlatpakDesktopMetadata,
  resolveSnapDesktopMetadata,
  type DesktopAppMetadata
} from './desktop-metadata-service'
import { scanLeftovers } from './leftover-service'
import { isMintStandardPackage } from './mint-standard-packages'
import { basePackageName, isProtectedPackage, parsePackageId, validatePackageName } from './protected-packages'

const PACKAGE_CACHE_TTL_MS = 30_000

interface DpkgMetadata {
  applications: Set<string>
  desktopMetadata: Map<string, DesktopAppMetadata>
  installedAt: Map<string, string>
}

let dpkgMetadataCache: Promise<DpkgMetadata> | undefined
let cachedPackageList: { data: PackageListResult; expiresAt: number } | undefined
let inflightPackageScan: Promise<PackageListResult> | undefined

export function invalidatePackageCache(): void {
  cachedPackageList = undefined
  inflightPackageScan = undefined
  dpkgMetadataCache = undefined
  invalidateDesktopMetadataCache()
}

async function loadDpkgMetadata(): Promise<DpkgMetadata> {
  if (dpkgMetadataCache) return dpkgMetadataCache

  dpkgMetadataCache = (async () => {
    const applications = new Set<string>()
    const desktopMetadata = new Map<string, DesktopAppMetadata>()
    const installedAt = new Map<string, string>()
    const desktopPathsByBase = new Map<string, string[]>()

    let files: string[]
    try {
      files = await readdir('/var/lib/dpkg/info')
    } catch {
      return { applications, desktopMetadata, installedAt }
    }

    const listFiles = files.filter((file) => file.endsWith('.list'))
    await mapConcurrent(listFiles, 32, async (file) => {
      const fullPath = join('/var/lib/dpkg/info', file)
      const base = basePackageName(file.slice(0, -5))
      try {
        const [content, info] = await Promise.all([
          readFile(fullPath, 'utf8'),
          stat(fullPath).catch(() => null)
        ])
        if (info) {
          const iso = info.mtime.toISOString()
          const prev = installedAt.get(base)
          if (!prev || iso > prev) installedAt.set(base, iso)
        }
        const desktopLines: string[] = []
        for (const rawLine of content.split(/\r?\n/)) {
          const line = rawLine.trim()
          if (line.startsWith('/') && line.endsWith('.desktop')) {
            desktopLines.push(line)
          }
        }
        if (desktopLines.length > 0) {
          applications.add(base)
          const existing = desktopPathsByBase.get(base)
          if (existing) existing.push(...desktopLines)
          else desktopPathsByBase.set(base, desktopLines)
        }
      } catch {
        // Ein einzelner nicht lesbarer Eintrag darf die Paketliste nicht blockieren.
      }
    })

    await mapConcurrent([...desktopPathsByBase.entries()], 16, async ([base, paths]) => {
      const metadata = await resolveAptDesktopMetadata(paths)
      if (metadata) desktopMetadata.set(base, metadata)
    })

    return { applications, desktopMetadata, installedAt }
  })()

  return dpkgMetadataCache
}

export function parseSize(value: string): number {
  const normalized = value.trim().replace(/\u00a0/g, ' ').replace(',', '.')
  const match = normalized.match(/^([\d.]+)\s*(B|BYTES|KB|MB|GB|TB|KiB|MiB|GiB|TiB)?$/i)
  if (!match) return 0
  const amount = Number.parseFloat(match[1])
  const unit = (match[2] ?? 'B').toUpperCase()
  const factors: Record<string, number> = {
    B: 1,
    BYTES: 1,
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
  const [query, manualResult, dpkgMeta] = await Promise.all([
    runSuccessful('/usr/bin/dpkg-query', ['-W', `-f=${format}\n`], {
      maxBufferBytes: 32 * 1024 * 1024
    }),
    aptMarkAvailable
      ? runSuccessful('/usr/bin/apt-mark', ['showmanual'])
      : Promise.resolve({ code: 0, stdout: '', stderr: '', timedOut: false }),
    loadDpkgMetadata()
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
    const isApplication =
      dpkgMeta.applications.has(base) || /^(games|graphics|mail|sound|video|web)$/.test(section)
    const isLibrary = section === 'libs' || base.startsWith('lib') || base.startsWith('gir1.2-')
    const kind = isApplication ? 'application' : isLibrary ? 'library' : 'system'
    const isEssential = essential.trim().toLowerCase() === 'yes'
    const desktop = dpkgMeta.desktopMetadata.get(base)
    const appTitle =
      desktop && !desktop.noDisplay && desktop.displayName ? desktop.displayName : summary || name

    packages.push({
      id: `apt:${name}`,
      source: 'apt',
      name,
      displayName: appTitle,
      description: summary || desktop?.comment || 'Keine Beschreibung verfügbar.',
      version: version || '—',
      architecture: architecture || '—',
      sizeBytes: Math.max(0, Number.parseInt(installedSize, 10) || 0) * 1024,
      section: section || '—',
      homepage: homepage || '',
      kind,
      isMintStandard: isMintStandardPackage(name, 'apt'),
      isManual: manual.has(name) || manual.has(base),
      isEssential,
      isProtected: isProtectedPackage(name, 'apt', isEssential, priority),
      iconUrl: desktop?.iconUrl,
      installedAt: dpkgMeta.installedAt.get(base)
    })
  }

  return packages.sort((a, b) => a.displayName.localeCompare(b.displayName, 'de'))
}

export function parseFlatpakListOutput(output: string): InstalledPackage[] {
  const packages: InstalledPackage[] = []
  for (const line of output.split('\n')) {
    if (!line.trim()) continue
    const [name, displayName, version, arch, sizeText, installation, description] = line.split('\t')
    const cleanName = name?.trim()
    if (!cleanName) continue

    const cleanInstallation = installation?.trim() || 'System'
    const cleanDescription = description?.trim()

    packages.push({
      id: `flatpak:${cleanName}`,
      source: 'flatpak',
      name: cleanName,
      displayName: displayName?.trim() || cleanName,
      description: cleanDescription || `Flatpak-Anwendung aus ${cleanInstallation}`,
      version: version?.trim() || '—',
      architecture: arch?.trim() || '—',
      sizeBytes: parseSize(sizeText ?? ''),
      section: 'Flatpak',
      homepage: '',
      kind: 'application',
      isMintStandard: false,
      isManual: true,
      isEssential: false,
      isProtected: isProtectedPackage(cleanName, 'flatpak', false)
    })
  }

  return packages.sort((a, b) => a.displayName.localeCompare(b.displayName, 'de'))
}

async function listFlatpakPackages(): Promise<InstalledPackage[]> {
  if (!(await commandExists('/usr/bin/flatpak'))) return []

  const result = await runSuccessful('/usr/bin/flatpak', [
    'list',
    '--app',
    '--columns=application,name,version,arch,size,installation,description:full'
  ])
  const packages = parseFlatpakListOutput(result.stdout)
  await mapConcurrent(packages, 16, async (pkg) => {
    const metadata = await resolveFlatpakDesktopMetadata(pkg.name)
    if (!metadata) return
    if (metadata.iconUrl) pkg.iconUrl = metadata.iconUrl
    if (metadata.displayName && !metadata.noDisplay && pkg.displayName === pkg.name) {
      pkg.displayName = metadata.displayName
    }
  })
  return packages.sort((a, b) => a.displayName.localeCompare(b.displayName, 'de'))
}

export interface ParsedSnapEntry {
  name: string
  version: string
  rev: string
  tracking: string
  publisher: string
}

export function parseSnapListOutput(output: string): ParsedSnapEntry[] {
  const entries: ParsedSnapEntry[] = []
  for (const line of output.split('\n').slice(1)) {
    const match = line.match(/^(\S+)\s+(\S+)\s+(\d+)\s+(\S+)\s+(\S+)(?:\s+.*)?$/)
    if (!match) continue
    const [, name, version, rev, tracking, publisher] = match
    entries.push({ name, version, rev, tracking, publisher })
  }
  return entries
}

async function snapFileSize(name: string, rev: string): Promise<number> {
  if (!validatePackageName('snap', name) || !/^\d+$/.test(rev)) return 0
  try {
    const fileStat = await stat(`/var/lib/snapd/snaps/${name}_${rev}.snap`)
    return fileStat.isFile() ? fileStat.size : 0
  } catch {
    return 0
  }
}

async function listSnapPackages(): Promise<InstalledPackage[]> {
  if (!(await commandExists('/usr/bin/snap'))) return []

  const result = await runSuccessful('/usr/bin/snap', ['list'])
  const parsed = parseSnapListOutput(result.stdout)
  const [sizes, metadataList] = await Promise.all([
    mapConcurrent(parsed, 16, (entry) => snapFileSize(entry.name, entry.rev)),
    mapConcurrent(parsed, 16, (entry) => resolveSnapDesktopMetadata(entry.name))
  ])

  const packages: InstalledPackage[] = parsed.map((entry, index) => {
    const desktop = metadataList[index]
    return {
      id: `snap:${entry.name}`,
      source: 'snap',
      name: entry.name,
      displayName: desktop?.displayName && !desktop.noDisplay ? desktop.displayName : entry.name,
      description: desktop?.comment || `${entry.publisher} · ${entry.tracking}`,
      version: entry.version || '—',
      architecture: '—',
      sizeBytes: sizes[index] ?? 0,
      section: 'Snap',
      homepage: '',
      kind: /^(core|core\d+|bare|snapd|gnome-\d+-\d+|kde-frameworks-\d+)$/.test(entry.name)
        ? 'system'
        : 'application',
      isMintStandard: false,
      isManual: true,
      isEssential: false,
      isProtected: isProtectedPackage(entry.name, 'snap', false),
      iconUrl: desktop?.iconUrl
    }
  })

  return packages.sort((a, b) => a.displayName.localeCompare(b.displayName, 'de'))
}

async function scanAllPackages(): Promise<PackageListResult> {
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

export async function listPackages(force = false): Promise<PackageListResult> {
  if (force) {
    invalidatePackageCache()
  } else if (cachedPackageList && cachedPackageList.expiresAt > Date.now()) {
    return cachedPackageList.data
  } else if (inflightPackageScan) {
    return inflightPackageScan
  }

  const scan = scanAllPackages()
  inflightPackageScan = scan
  try {
    const result = await scan
    if (inflightPackageScan === scan) {
      cachedPackageList = { data: result, expiresAt: Date.now() + PACKAGE_CACHE_TTL_MS }
    }
    return result
  } finally {
    if (inflightPackageScan === scan) inflightPackageScan = undefined
  }
}

export async function inspectPackageLeftovers(packageId: string): Promise<LeftoverCandidate[]> {
  if (typeof packageId !== 'string' || !parsePackageId(packageId)) {
    throw new Error(`Ungültige Paketkennung: ${String(packageId)}`)
  }
  const packageList = await listPackages()
  const pkg = packageList.packages.find((entry) => entry.id === packageId)
  if (!pkg) return []
  return scanLeftovers([packageId], [pkg])
}

export async function getAptCacheInfo(): Promise<AptCacheInfo> {
  const cacheDir = '/var/cache/apt/archives'
  let files: string[]
  try {
    files = await readdir(cacheDir)
  } catch {
    return { fileCount: 0, sizeBytes: 0 }
  }

  const debFiles = files.filter((file) => file.endsWith('.deb'))
  const sizes = await mapConcurrent(debFiles, 16, async (file) => {
    try {
      const info = await stat(join(cacheDir, file))
      return info.isFile() ? info.size : 0
    } catch {
      return 0
    }
  })

  return {
    fileCount: debFiles.length,
    sizeBytes: sizes.reduce((sum, size) => sum + size, 0)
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

export function parseAptRemovalSimulation(output: string): string[] {
  const removed = new Set<string>()
  for (const line of output.split('\n')) {
    const match = line.match(/^(?:Remv|Purg)\s+(\S+)/)
    if (match) removed.add(match[1])
  }
  return [...removed]
}

export async function runPreviewSimulation(names: string[]): Promise<string[]> {
  const result = await runSuccessful('/usr/bin/apt-get', ['-s', ...aptPurgeArgs(names)], {
    maxBufferBytes: 16 * 1024 * 1024
  })
  return parseAptRemovalSimulation(result.stdout)
}

export function aptPurgeArgs(names: string[]): string[] {
  return ['--auto-remove', 'purge', ...names]
}

export async function executeAptClean(onLog?: (chunk: string) => void): Promise<void> {
  if (!(await commandExists('/usr/bin/apt-get'))) {
    throw new Error('APT ist für die Cache-Bereinigung nicht verfügbar.')
  }
  try {
    await runSuccessful(
      '/usr/bin/pkexec',
      ['/usr/bin/env', 'DEBIAN_FRONTEND=noninteractive', '/usr/bin/apt-get', 'clean'],
      {
        timeoutMs: 5 * 60_000,
        onStdout: onLog,
        onStderr: onLog
      }
    )
  } catch (error) {
    const detail = (error as Error).message
    if (/126|127|dismiss|cancel|abort/i.test(detail)) {
      throw new Error('Die Administratoranfrage wurde abgebrochen.')
    }
    throw error
  }
}
