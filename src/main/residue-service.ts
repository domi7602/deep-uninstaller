import { lstat, readFile } from 'node:fs/promises'
import type { ConfigResidue, ResiduePurgeResult, ResidueScanResult } from '../shared/types'
import { mapConcurrent, runSuccessful } from './command-runner'
import { invalidatePackageCache } from './package-service'
import { isProtectedPackage, validatePackageName } from './protected-packages'

interface ResidueStatusEntry {
  name: string
  status: string
  version: string
  summary: string
}

let cachedResidues: { result: ResidueScanResult; expiresAt: number } | undefined

export function invalidateResidueCache(): void {
  cachedResidues = undefined
}

export function parseResidueStatus(output: string): ResidueStatusEntry[] {
  const entries: ResidueStatusEntry[] = []
  for (const line of output.split('\n')) {
    if (!line.trim()) continue
    const [name, status, version, summary] = line.split('\t')
    if (!name || !status) continue
    entries.push({
      name,
      status: status.trim(),
      version: version?.trim() || '—',
      summary: summary?.trim() || ''
    })
  }
  return entries
}

export function parseRegisteredFiles(output: string): string[] {
  return output
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('/') && line !== '/')
}

export function validateResidueIds(ids: string[]): string[] {
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 50) {
    throw new Error('Bitte wähle zwischen einem und 50 Resten aus.')
  }
  const uniqueIds = [...new Set(ids)]
  for (const id of uniqueIds) {
    if (
      typeof id !== 'string' ||
      !/^residue:[a-z0-9][a-z0-9+.-]*(?::[a-z0-9][a-z0-9-]*)?$/.test(id)
    ) {
      throw new Error(`Ungültige Reste-Kennung: ${String(id)}`)
    }
  }
  return uniqueIds
}

function dpkgDefaultArch(): string {
  if (process.arch === 'x64') return 'amd64'
  if (process.arch === 'ia32') return 'i386'
  return process.arch
}

async function registeredFilesOf(name: string): Promise<string[]> {
  if (!validatePackageName('apt', name)) return []

  const candidates = [`/var/lib/dpkg/info/${name}.list`]
  if (!name.includes(':')) {
    candidates.push(`/var/lib/dpkg/info/${name}:${dpkgDefaultArch()}.list`)
  }

  for (const listPath of candidates) {
    try {
      const content = await readFile(listPath, 'utf8')
      return parseRegisteredFiles(content)
    } catch {
      // Fallback auf nächstes Muster oder dpkg-query -L.
    }
  }

  try {
    const result = await runSuccessful('/usr/bin/dpkg-query', ['-L', name], {
      timeoutMs: 30_000,
      maxBufferBytes: 4 * 1024 * 1024
    })
    return parseRegisteredFiles(result.stdout)
  } catch {
    return []
  }
}

async function measureFiles(paths: string[]): Promise<{ files: string[]; fileCount: number; sizeBytes: number }> {
  const existing: string[] = []
  let sizeBytes = 0
  let fileCount = 0

  for (const path of paths) {
    try {
      const info = await lstat(path)
      if (!info.isFile() && !info.isSymbolicLink()) continue
      fileCount += 1
      sizeBytes += info.size
      if (existing.length < 100) existing.push(path)
    } catch {
      // In der dpkg-Datenbank registrierte, aber bereits gelöschte Dateien zählen nicht.
    }
  }

  return { files: existing, fileCount, sizeBytes }
}

async function buildResidues(): Promise<ConfigResidue[]> {
  const query = await runSuccessful(
    '/usr/bin/dpkg-query',
    ['-W', '-f=${binary:Package}\t${db:Status-Abbrev}\t${Version}\t${binary:Summary}\n'],
    { maxBufferBytes: 32 * 1024 * 1024 }
  )

  const entries = parseResidueStatus(query.stdout).filter(
    (entry) => entry.status.startsWith('rc') && !isProtectedPackage(entry.name, 'apt', false)
  )

  const residues = await mapConcurrent(entries, 16, async (entry): Promise<ConfigResidue> => {
    const registered = await registeredFilesOf(entry.name)
    const measured = await measureFiles(registered)
    return {
      id: `residue:${entry.name}`,
      name: entry.name,
      version: entry.version,
      summary: entry.summary || 'Keine Beschreibung mehr vorhanden.',
      files: measured.files,
      fileCount: measured.fileCount,
      sizeBytes: measured.sizeBytes
    }
  })

  return residues.sort((a, b) => a.name.localeCompare(b.name, 'de'))
}

export async function listConfigResidues(force = false): Promise<ResidueScanResult> {
  if (!force && cachedResidues && cachedResidues.expiresAt > Date.now()) return cachedResidues.result
  const residues = await buildResidues()
  const result: ResidueScanResult = { residues, scannedAt: new Date().toISOString() }
  cachedResidues = { result, expiresAt: Date.now() + 30_000 }
  return result
}

export async function purgeConfigResidues(
  ids: string[],
  onLog?: (message: string) => void
): Promise<ResiduePurgeResult> {
  const validIds = validateResidueIds(ids)
  const scan = await listConfigResidues(true)
  const byId = new Map(scan.residues.map((residue) => [residue.id, residue]))
  const chosen: ConfigResidue[] = []

  for (const id of validIds) {
    const residue = byId.get(id)
    if (!residue) {
      throw new Error('Ein ausgewählter Rest existiert nicht mehr. Bitte liste die Reste neu.')
    }
    if (isProtectedPackage(residue.name, 'apt', false)) {
      throw new Error(`Geschützte Paketkonfiguration darf nicht entfernt werden: ${residue.name}`)
    }
    chosen.push(residue)
  }

  const names = chosen.map((residue) => residue.name)
  onLog?.(`pkexec /usr/bin/apt-get -y purge ${names.join(' ')}\n`)
  await runSuccessful(
    '/usr/bin/pkexec',
    ['/usr/bin/env', 'DEBIAN_FRONTEND=noninteractive', '/usr/bin/apt-get', '-y', 'purge', ...names],
    {
      timeoutMs: 10 * 60_000,
      maxBufferBytes: 16 * 1024 * 1024,
      onStdout: onLog,
      onStderr: onLog
    }
  )

  invalidateResidueCache()
  invalidatePackageCache()
  const freedBytes = chosen.reduce((sum, residue) => sum + residue.sizeBytes, 0)
  return { removed: names, freedBytes }
}
