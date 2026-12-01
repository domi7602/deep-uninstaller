import type {
  AutoremoveCandidate,
  AutoremoveExecuteResult,
  AutoremoveScanResult
} from '../shared/types'
import { commandExists, runSuccessful } from './command-runner'
import { invalidatePackageCache, listPackages, parseAptRemovalSimulation } from './package-service'
import { basePackageName, isProtectedPackage } from './protected-packages'
import { createRemovalPreviewId, isRemovalPreviewId } from './removal-preview'
import { invalidateResidueCache } from './residue-service'

const AUTOREMOVE_CACHE_TTL_MS = 30_000
const AUTOREMOVE_ARGS = ['autoremove', '--purge']

let cachedAutoremove: { result: AutoremoveScanResult; expiresAt: number } | undefined
let autoremoveInProgress = false

export function isAutoremoveInProgress(): boolean {
  return autoremoveInProgress
}

export function invalidateAutoremoveCache(): void {
  cachedAutoremove = undefined
}

export async function listAutoremove(force = false): Promise<AutoremoveScanResult> {
  if (force) {
    invalidateAutoremoveCache()
  } else if (cachedAutoremove && cachedAutoremove.expiresAt > Date.now()) {
    return cachedAutoremove.result
  }

  if (!(await commandExists('/usr/bin/apt-get'))) {
    const empty: AutoremoveScanResult = {
      previewId: createRemovalPreviewId('autoremove', { packages: [], blocked: false }),
      packages: [],
      totalBytes: 0,
      blocked: false,
      scannedAt: new Date().toISOString()
    }
    cachedAutoremove = { result: empty, expiresAt: Date.now() + AUTOREMOVE_CACHE_TTL_MS }
    return empty
  }

  const [simulation, packageList] = await Promise.all([
    runSuccessful('/usr/bin/apt-get', ['-s', ...AUTOREMOVE_ARGS], {
      timeoutMs: 60_000,
      maxBufferBytes: 16 * 1024 * 1024
    }),
    listPackages()
  ])

  const names = parseAptRemovalSimulation(simulation.stdout)
  const aptPackages = packageList.packages.filter((pkg) => pkg.source === 'apt')
  const byName = new Map(aptPackages.map((pkg) => [pkg.name, pkg]))
  const byBaseName = new Map(aptPackages.map((pkg) => [basePackageName(pkg.name), pkg]))

  let blocked = false
  let blockedReason: string | undefined
  const candidates: AutoremoveCandidate[] = []

  for (const name of names) {
    const pkg = byName.get(name) ?? byBaseName.get(basePackageName(name))
    const protectedTarget =
      pkg?.isProtected || isProtectedPackage(name, 'apt', pkg?.isEssential ?? false)
    if (protectedTarget && !blocked) {
      blocked = true
      blockedReason = `Die Simulation würde das geschützte Paket ${name} entfernen. Die Bereinigung wird sicherheitsbedingt gesperrt.`
    }
    candidates.push({
      name,
      version: pkg?.version ?? '—',
      sizeBytes: pkg?.sizeBytes ?? 0,
      summary: pkg?.description ?? 'Nicht mehr benötigte automatische Abhängigkeit'
    })
  }

  candidates.sort((a, b) => b.sizeBytes - a.sizeBytes || a.name.localeCompare(b.name, 'de'))

  const result: AutoremoveScanResult = {
    previewId: createRemovalPreviewId('autoremove', {
      packages: candidates
        .map(({ name, version }) => [name, version])
        .sort(([first], [second]) => first.localeCompare(second)),
      blocked
    }),
    packages: candidates,
    totalBytes: candidates.reduce((sum, pkg) => sum + pkg.sizeBytes, 0),
    blocked,
    blockedReason,
    scannedAt: new Date().toISOString()
  }
  cachedAutoremove = { result, expiresAt: Date.now() + AUTOREMOVE_CACHE_TTL_MS }
  return result
}

export async function executeAutoremove(
  previewId: string,
  onLog?: (chunk: string) => void
): Promise<AutoremoveExecuteResult> {
  if (!isRemovalPreviewId(previewId)) {
    throw new Error('Bitte öffne und bestätige eine gültige Vorschau der verwaisten Abhängigkeiten.')
  }
  if (autoremoveInProgress) {
    throw new Error('Es läuft bereits eine Bereinigung verwaister Abhängigkeiten.')
  }
  autoremoveInProgress = true

  try {
    invalidatePackageCache()
    const scan = await listAutoremove(true)
    if (scan.blocked || scan.previewId !== previewId) {
      return { updatedScan: scan }
    }
    if (scan.packages.length === 0) {
      return { removed: [], freedBytes: 0 }
    }

    try {
      await runSuccessful(
        '/usr/bin/pkexec',
        [
          '/usr/bin/env',
          'DEBIAN_FRONTEND=noninteractive',
          '/usr/bin/apt-get',
          '-y',
          ...AUTOREMOVE_ARGS
        ],
        {
          timeoutMs: 20 * 60_000,
          maxBufferBytes: 32 * 1024 * 1024,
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

    invalidateAutoremoveCache()
    invalidatePackageCache()
    invalidateResidueCache()

    return {
      removed: scan.packages.map((pkg) => pkg.name),
      freedBytes: scan.totalBytes
    }
  } finally {
    autoremoveInProgress = false
  }
}
