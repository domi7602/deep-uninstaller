import { createHash } from 'node:crypto'
import { readdir, readFile, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, normalize, resolve } from 'node:path'
import type {
  RepositoryCandidate,
  RepositoryRemovalResult,
  RepositoryScanResult
} from '../shared/types'
import { runSuccessful } from './command-runner'

export interface SourcePaths {
  mainFile: string
  sourcesDir: string
  keyringDirs: string[]
}

export const defaultSourcePaths: SourcePaths = {
  mainFile: '/etc/apt/sources.list',
  sourcesDir: '/etc/apt/sources.list.d',
  keyringDirs: ['/usr/share/keyrings', '/etc/apt/keyrings']
}

export interface RawSourceEntry {
  file: string
  format: 'list' | 'deb822'
  type: string
  uri: string
  suites: string[]
  components: string[]
  keyrings: string[]
  official: boolean
}

export interface ScanRepositoriesOptions {
  paths?: Partial<SourcePaths>
  /** Nur für Tests: Ausgabe von "apt-cache policy" vorgeben. */
  policyOutput?: string
  /** Nur für Tests: installierte Paketnamen vorgeben. */
  installedPackages?: string[]
  force?: boolean
}

const officialFileNames = new Set(['official-package-repositories.list'])
const officialHostPatterns = [
  /(^|\.)ubuntu\.com$/i,
  /(^|\.)linuxmint\.com$/i,
  /(^|\.)canonical\.com$/i
]

let cachedScan: { result: RepositoryScanResult; expiresAt: number } | undefined
let cachedOrigins: { result: Map<string, string[]>; expiresAt: number } | undefined

export function invalidateRepositoryCache(): void {
  cachedScan = undefined
  cachedOrigins = undefined
}

function unique(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))]
}

function parseSignedBy(optionText: string | undefined): string[] {
  if (!optionText) return []
  const match = optionText.match(/(?:^|\s)signed-by=(?:"([^"]+)"|'([^']+)'|([^\s]+))/i)
  if (!match) return []
  const raw = match[1] ?? match[2] ?? match[3] ?? ''
  return raw
    .split(/[,\s]+/)
    .map((value) => value.trim().replace(/^['"]|['"]$/g, ''))
    .filter((value) => value.startsWith('/'))
}

function hostOf(uri: string): string | null {
  try {
    const url = new URL(uri)
    if (!url.hostname) return null
    return url.hostname
  } catch {
    return null
  }
}

function isOfficialHost(uri: string): boolean {
  const host = hostOf(uri)
  if (!host) return false
  return officialHostPatterns.some((pattern) => pattern.test(host))
}

export function parseListContent(file: string, content: string): RawSourceEntry[] {
  const entries: RawSourceEntry[] = []
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const match = line.match(/^(deb(?:-src)?)\s+(?:\[([^\]]*)\]\s+)?(\S+)\s+(.+)$/)
    if (!match) continue
    const [, type, options, uri, rest] = match
    const fields = rest.trim().split(/\s+/).filter(Boolean)
    if (!uri || fields.length === 0) continue
    entries.push({
      file,
      format: 'list',
      type,
      uri,
      suites: [fields[0]],
      components: fields.slice(1),
      keyrings: parseSignedBy(options),
      official: false
    })
  }
  return entries
}

export function parseDeb822Content(file: string, content: string): RawSourceEntry[] {
  const entries: RawSourceEntry[] = []
  const stanzas = content.split(/\n[ \t]*\n/)
  for (const stanza of stanzas) {
    const fields = new Map<string, string>()
    let currentKey = ''
    for (const rawLine of stanza.split('\n')) {
      if (!rawLine.trim()) continue
      if (/^[ \t]/.test(rawLine) && currentKey) {
        fields.set(currentKey, fields.get(currentKey) + ' ' + rawLine.trim())
        continue
      }
      const match = rawLine.match(/^([A-Za-z0-9-]+):\s*(.*)$/)
      if (!match) continue
      currentKey = match[1].toLowerCase()
      fields.set(currentKey, match[2].trim())
    }

    const type = fields.get('types') ?? fields.get('type') ?? ''
    const enabled = (fields.get('enabled') ?? 'yes').toLowerCase() !== 'no'
    if (!/\bdeb\b/.test(type) || !enabled) continue

    const uris = unique((fields.get('uris') ?? fields.get('uri') ?? '').split(/\s+/))
    const suites = (fields.get('suites') ?? '').split(/\s+/).filter(Boolean)
    const components = (fields.get('components') ?? '').split(/\s+/).filter(Boolean)
    const signedBy = (fields.get('signed-by') ?? '')
      .split(/[,\s]+/)
      .map((value) => value.trim())
      .filter((value) => value.startsWith('/'))
    const keyrings = unique(signedBy)
    for (const uri of uris) {
      entries.push({
        file,
        format: 'deb822',
        type: 'deb',
        uri,
        suites,
        components,
        keyrings,
        official: false
      })
    }
  }
  return entries
}

export function parseSourceContent(file: string, content: string): RawSourceEntry[] {
  return file.endsWith('.sources')
    ? parseDeb822Content(file, content)
    : parseListContent(file, content)
}

/**
 * Liest aus der Ausgabe von "apt-cache policy" nur die Herkunft der
 * tatsächlich installierten Version. Kandidaten aus nicht installierten
 * Versionen dürfen keine Quelle als "in Benutzung" markieren.
 */
export function parsePolicyOutput(output: string): Map<string, string[]> {
  const result = new Map<string, string[]>()
  let pkg: string | null = null
  let installed = false
  let inInstalledVersion = false

  for (const line of output.split('\n')) {
    const header = line.match(/^(\S[^:]*):$/)
    if (header) {
      pkg = header[1]
      installed = false
      inInstalledVersion = false
      continue
    }
    if (!pkg) continue

    const installedLine = line.match(/^\s+Installed:\s+(.*)$/)
    if (installedLine) {
      installed = !/^\(none\)/i.test(installedLine[1].trim())
      continue
    }
    if (!installed) continue

    if (/^\s*\*\*\*/.test(line)) {
      inInstalledVersion = true
      continue
    }
    // Versionszeilen haben fünf Leerzeichen, Herkunftszeilen acht oder mehr.
    if (/^ {1,6}\S/.test(line)) {
      inInstalledVersion = false
      continue
    }
    if (!inInstalledVersion) continue

    const origin = line.match(/^\s+\d+\s+(https?:\/\/\S+)/)
    if (!origin) continue
    const list = result.get(pkg) ?? []
    if (!list.includes(origin[1])) list.push(origin[1])
    result.set(pkg, list)
  }

  return result
}

async function loadSourceEntries(paths: SourcePaths): Promise<RawSourceEntry[]> {
  const entries: RawSourceEntry[] = []

  try {
    const content = await readFile(paths.mainFile, 'utf8')
    entries.push(...parseSourceContent(paths.mainFile, content))
  } catch {
    // Ohne sources.list ist das System trotzdem nutzbar.
  }

  let files: string[] = []
  try {
    files = await readdir(paths.sourcesDir)
  } catch {
    files = []
  }

  for (const name of files.sort()) {
    if (!name.endsWith('.list') && !name.endsWith('.sources')) continue
    const file = join(paths.sourcesDir, name)
    try {
      const content = await readFile(file, 'utf8')
      entries.push(...parseSourceContent(file, content))
    } catch {
      // Eine einzelne unlesbare Datei darf den Scan nicht blockieren.
    }
  }

  const officialFile = (file: string): boolean =>
    file === paths.mainFile || officialFileNames.has(basename(file))

  for (const entry of entries) {
    entry.official = officialFile(entry.file) || isOfficialHost(entry.uri)
  }

  return entries
}

async function loadInstalledOrigins(options: ScanRepositoriesOptions): Promise<Map<string, string[]>> {
  if (options.policyOutput !== undefined) return parsePolicyOutput(options.policyOutput)
  if (cachedOrigins && cachedOrigins.expiresAt > Date.now()) return cachedOrigins.result

  let names = options.installedPackages
  if (!names) {
    const query = await runSuccessful('/usr/bin/dpkg-query', ['-W', '-f=${binary:Package}\\n'], {
      maxBufferBytes: 16 * 1024 * 1024
    })
    names = query.stdout.split('\n')
  }
  const packages = unique(names.map((name) => name.trim().split(':')[0]))
  if (packages.length === 0) return new Map()

  const policy = await runSuccessful('/usr/bin/apt-cache', ['policy', ...packages], {
    timeoutMs: 180_000,
    maxBufferBytes: 64 * 1024 * 1024
  })
  const result = parsePolicyOutput(policy.stdout)
  cachedOrigins = { result, expiresAt: Date.now() + 60_000 }
  return result
}

function normalizeUri(uri: string): string {
  return uri.trim().replace(/\/+$/, '')
}

function originMatchesRepository(origin: string, uri: string): boolean {
  const normalizedOrigin = normalizeUri(origin)
  const normalizedUri = normalizeUri(uri)
  return normalizedOrigin === normalizedUri || normalizedOrigin.startsWith(normalizedUri + '/')
}

function usedByRepository(uris: string[], origins: Map<string, string[]>): string[] {
  const used: string[] = []
  for (const [pkg, originList] of origins) {
    if (originList.some((origin) => uris.some((uri) => originMatchesRepository(origin, uri)))) {
      used.push(pkg)
    }
  }
  return used.sort((a, b) => a.localeCompare(b))
}

function isAllowedSourceFile(file: string, paths: SourcePaths): boolean {
  if (!isAbsolute(file)) return false
  const target = resolve(file)
  return (
    target === normalize(file) &&
    dirname(target) === resolve(paths.sourcesDir) &&
    /\.(list|sources)$/.test(basename(target))
  )
}

function keyringReferences(entries: RawSourceEntry[]): Map<string, Set<string>> {
  const refs = new Map<string, Set<string>>()
  for (const entry of entries) {
    for (const keyring of entry.keyrings) {
      const files = refs.get(keyring) ?? new Set<string>()
      files.add(entry.file)
      refs.set(keyring, files)
    }
  }
  return refs
}

function buildScan(
  entries: RawSourceEntry[],
  paths: SourcePaths,
  origins: Map<string, string[]>
): RepositoryScanResult {
  const byFile = new Map<string, RawSourceEntry[]>()
  for (const entry of entries) {
    const list = byFile.get(entry.file) ?? []
    list.push(entry)
    byFile.set(entry.file, list)
  }
  const refs = keyringReferences(entries)
  const repositories: RepositoryCandidate[] = []

  for (const [file, fileEntries] of byFile) {
    const thirdParty = fileEntries.filter((entry) => !entry.official)
    if (thirdParty.length === 0) continue

    const hasOfficialEntries = fileEntries.some((entry) => entry.official)
    const uris = unique(thirdParty.map((entry) => entry.uri))
    const suites = unique(thirdParty.flatMap((entry) => entry.suites))
    const components = unique(thirdParty.flatMap((entry) => entry.components))
    const keyrings = unique(thirdParty.flatMap((entry) => entry.keyrings))
    const hosts = unique(uris.map((uri) => hostOf(uri) ?? uri))

    let removable = true
    let blockedReason: string | undefined
    if (!isAllowedSourceFile(file, paths)) {
      removable = false
      blockedReason = 'Die Datei liegt nicht in /etc/apt/sources.list.d und wird nicht automatisch gelöscht.'
    } else if (hasOfficialEntries) {
      removable = false
      blockedReason = 'Die Datei enthält auch offizielle Quellen. Bitte entferne den Eintrag manuell.'
    }

    repositories.push({
      id: `repo:${createHash('sha256').update(file).digest('hex').slice(0, 16)}`,
      label: hosts.join(', '),
      file,
      uris,
      suites,
      components,
      keyrings,
      sharedKeyrings: keyrings.filter((keyring) => {
        const files = refs.get(keyring)
        return files !== undefined && [...files].some((refFile) => refFile !== file)
      }),
      usedBy: usedByRepository(uris, origins),
      removable,
      blockedReason
    })
  }

  repositories.sort((a, b) => a.label.localeCompare(b.label, 'de'))
  return {
    repositories,
    sourceCount: entries.length,
    scannedAt: new Date().toISOString()
  }
}

export async function scanRepositories(
  options: ScanRepositoriesOptions = {}
): Promise<RepositoryScanResult> {
  const paths: SourcePaths = { ...defaultSourcePaths, ...options.paths }
  const custom = options.paths !== undefined || options.policyOutput !== undefined
  if (!custom && !options.force && cachedScan && cachedScan.expiresAt > Date.now()) {
    return cachedScan.result
  }

  const entries = await loadSourceEntries(paths)
  const hasThirdParty = entries.some((entry) => !entry.official)
  const origins = hasThirdParty ? await loadInstalledOrigins(options) : new Map<string, string[]>()
  const result = buildScan(entries, paths, origins)

  if (!custom) cachedScan = { result, expiresAt: Date.now() + 60_000 }
  return result
}

function validateRepositoryIds(ids: string[]): string[] {
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 20) {
    throw new Error('Bitte wähle zwischen einer und 20 Paketquellen aus.')
  }
  const uniqueIds = unique(ids)
  for (const id of uniqueIds) {
    if (typeof id !== 'string' || !/^repo:[a-f0-9]{16}$/.test(id)) {
      throw new Error(`Ungültige Paketquellen-Kennung: ${String(id)}`)
    }
  }
  return uniqueIds
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

/**
 * Baut aus den vom Renderer gesendeten IDs einen Löschplan. Alle Pfade werden
 * gegen die frisch gelesenen Quelldateien geprüft; der Renderer kann keine
 * eigenen Pfade einschleusen.
 */
export async function buildRepositoryRemovalPlan(
  ids: string[],
  paths: SourcePaths = defaultSourcePaths
): Promise<{ files: string[]; keyrings: string[]; repositories: RepositoryCandidate[] }> {
  const validIds = validateRepositoryIds(ids)
  const entries = await loadSourceEntries(paths)
  const scan = buildScan(entries, paths, new Map())
  const byId = new Map(scan.repositories.map((repo) => [repo.id, repo]))
  const chosen: RepositoryCandidate[] = []

  for (const id of validIds) {
    const repo = byId.get(id)
    if (!repo) throw new Error('Eine ausgewählte Paketquelle existiert nicht mehr. Bitte liste die Quellen neu.')
    if (!repo.removable) {
      throw new Error(`Paketquelle ${repo.label} kann nicht automatisch entfernt werden: ${repo.blockedReason ?? 'unbekannter Grund'}`)
    }
    if (!isAllowedSourceFile(repo.file, paths)) {
      throw new Error(`Sicherheitsabbruch: ${repo.file} ist kein erlaubter Quellpfad.`)
    }
    chosen.push(repo)
  }

  const filesToDelete = new Set(chosen.map((repo) => repo.file))
  const refs = keyringReferences(entries)
  const keyringCandidates = unique(chosen.flatMap((repo) => repo.keyrings))
  const keyrings = keyringCandidates.filter((keyring) => {
    if (!isAbsolute(keyring)) return false
    const target = resolve(keyring)
    const allowed = paths.keyringDirs.some((dir) => dirname(target) === resolve(dir))
    if (!allowed) return false
    const remainingRefs = [...(refs.get(keyring) ?? [])].filter((file) => !filesToDelete.has(file))
    return remainingRefs.length === 0
  })

  const existingFiles: string[] = []
  for (const file of filesToDelete) {
    if (await fileExists(file)) existingFiles.push(file)
  }
  const existingKeyrings: string[] = []
  for (const keyring of keyrings) {
    if (await fileExists(keyring)) existingKeyrings.push(keyring)
  }

  return { files: existingFiles, keyrings: existingKeyrings, repositories: chosen }
}

export async function removeRepositories(
  ids: string[],
  onLog?: (message: string) => void
): Promise<RepositoryRemovalResult> {
  const plan = await buildRepositoryRemovalPlan(ids)
  if (plan.files.length === 0 && plan.keyrings.length === 0) {
    return { removedFiles: [], removedKeyrings: [] }
  }

  const command = ['/usr/bin/rm', '-f', '--', ...plan.files, ...plan.keyrings]
  onLog?.(`pkexec ${command.join(' ')}\n`)
  await runSuccessful('/usr/bin/pkexec', command, {
    timeoutMs: 120_000,
    onStdout: onLog,
    onStderr: onLog
  })

  invalidateRepositoryCache()
  onLog?.(
    `${plan.files.length} Paketquelldatei(en) und ${plan.keyrings.length} Schlüsseldatei(en) entfernt.\n`
  )
  return { removedFiles: plan.files, removedKeyrings: plan.keyrings }
}
