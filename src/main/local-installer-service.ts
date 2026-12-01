import { createHash } from 'node:crypto'
import { createReadStream, rmSync } from 'node:fs'
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile
} from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep
} from 'node:path'
import type {
  LocalApp,
  LocalAppListResult,
  LocalAppRemovalResult,
  LocalInstallPreview,
  LocalInstallProgress,
  LocalInstallResult
} from '../shared/types'
import { commandExists, runSuccessful } from './command-runner'

const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024
const MAX_UNPACKED_BYTES = 2 * 1024 * 1024 * 1024
const MAX_ENTRIES = 50_000
const PREVIEW_TTL_MS = 10 * 60_000
const LOCAL_ID_PATTERN = /^local-[a-f0-9]{16}$/
const SUPPORTED_ARCHIVE_PATTERN = /\.(tar\.gz|tgz|tar\.xz|txz|tar\.zst|tzst)$/i

type TarEntryType = 'file' | 'directory'

interface TarEntry {
  path: string
  type: TarEntryType
  sizeBytes: number
  executable: boolean
}

interface CachedPreview {
  id: string
  name: string
  archivePath: string
  archiveName: string
  sha256: string
  stripComponents: number
  entrypointRelative: string
  iconRelative?: string
  targetDir: string
  desktopEntry: string
  manifestPath: string
  fileCount: number
  totalBytes: number
  stagedDir?: string
  expiresAt: number
}

interface ManagedPaths {
  home: string
  root: string
  applications: string
  manifests: string
}

const previewCache = new Map<string, CachedPreview>()
let localOperationInProgress = false

export function isLocalInstallInProgress(): boolean {
  return localOperationInProgress
}

export function isSupportedArchive(archivePath: string): boolean {
  return SUPPORTED_ARCHIVE_PATTERN.test(archivePath)
}

export function cleanupLocalStagingSync(): void {
  for (const cached of previewCache.values()) {
    if (cached.stagedDir) {
      try {
        rmSync(cached.stagedDir, { recursive: true, force: true })
      } catch {
        // Best-effort Bereinigung beim Beenden.
      }
      cached.stagedDir = undefined
    }
  }
  previewCache.clear()
}

function disposeStagedPreview(cached: CachedPreview | undefined): void {
  if (!cached?.stagedDir) return
  const dir = cached.stagedDir
  cached.stagedDir = undefined
  void rm(dir, { recursive: true, force: true }).catch(() => {})
}

function managedPaths(): ManagedPaths {
  const home = process.env.DEEP_UNINSTALLER_LOCAL_HOME || homedir()
  if (!isAbsolute(home)) throw new Error('Der lokale Installationsbereich ist ungültig.')
  return {
    home,
    root: join(home, '.local', 'opt', 'deep-uninstaller-apps'),
    applications: join(home, '.local', 'share', 'applications'),
    manifests: join(home, '.local', 'state', 'deep-uninstaller', 'local-apps')
  }
}

function isWithin(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child))
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

async function hashFile(path: string): Promise<string> {
  const hash = createHash('sha256')
  const stream = createReadStream(path)
  for await (const chunk of stream) hash.update(chunk)
  return hash.digest('hex')
}

async function assertDecompressorAvailable(archivePath: string): Promise<void> {
  if (!(await commandExists('/usr/bin/tar'))) throw new Error('tar ist nicht installiert.')
  if (/\.(tar\.xz|txz)$/i.test(archivePath) && !(await commandExists('/usr/bin/xz'))) {
    throw new Error('Für .tar.xz-Archive wird xz (/usr/bin/xz) benötigt.')
  }
  if (/\.(tar\.zst|tzst)$/i.test(archivePath) && !(await commandExists('/usr/bin/zstd'))) {
    throw new Error('Für .tar.zst-Archive wird zstd (/usr/bin/zstd) benötigt.')
  }
  if (/\.(tar\.gz|tgz)$/i.test(archivePath) && !(await commandExists('/usr/bin/gzip'))) {
    throw new Error('Für .tar.gz-Archive wird gzip (/usr/bin/gzip) benötigt.')
  }
}

function parseTarListing(output: string): TarEntry[] {
  const entries: TarEntry[] = []
  for (const line of output.split('\n')) {
    if (!line.trim()) continue
    const match = line.match(/^([-bcdlpsh])[rwxStTs-]{9}\s+\d+\/\d+\s+(\d+)\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}\s+(.*)$/)
    if (!match) throw new Error('Das Archiv konnte nicht sicher gelesen werden (unbekanntes tar-Format).')
    const [, type, sizeText, rawPath] = match
    if (type !== '-' && type !== 'd') {
      throw new Error('Das Archiv enthält Symlinks, Hardlinks oder Sonderdateien. Diese werden aus Sicherheitsgründen nicht unterstützt.')
    }
    const path = rawPath.replace(/\/$/, '')
    if (
      !path ||
      path.includes('\\') ||
      path.startsWith('/') ||
      /^[A-Za-z]:/.test(path)
    ) {
      throw new Error('Das Archiv enthält einen ungültigen oder absoluten Dateipfad.')
    }
    const parts = path.split('/')
    if (parts.some((part) => part === '..')) {
      throw new Error('Das Archiv enthält einen Pfad außerhalb des Zielordners.')
    }
    const normalizedParts = parts.filter((part) => part && part !== '.')
    if (normalizedParts.length === 0) continue
    const normalizedPath = normalizedParts.join('/')
    entries.push({
      path: normalizedPath,
      type: type === 'd' ? 'directory' : 'file',
      sizeBytes: type === 'd' ? 0 : Number.parseInt(sizeText, 10),
      executable: line.slice(1, 10).includes('x')
    })
    if (entries.length > MAX_ENTRIES) {
      throw new Error(`Das Archiv enthält mehr als ${MAX_ENTRIES.toLocaleString('de-DE')} Einträge.`)
    }
  }
  if (entries.length === 0) throw new Error('Das Archiv ist leer.')
  return entries
}

function stripRoot(entries: TarEntry[]): number {
  const roots = new Set(entries.map((entry) => entry.path.split('/')[0]))
  if (roots.size !== 1) return 0
  const root = [...roots][0]
  const hasNestedPath = entries.some((entry) => entry.path.startsWith(`${root}/`))
  return hasNestedPath ? 1 : 0
}

function relativeEntryPath(entry: TarEntry, stripComponents: number): string {
  return entry.path.split('/').slice(stripComponents).join('/')
}

function normalizeRelativePath(path: string): string | null {
  if (!path || path.includes('\\') || isAbsolute(path) || /^[A-Za-z]:/.test(path)) return null
  const parts = path.split('/').filter((part) => part && part !== '.')
  if (parts.length === 0 || parts.some((part) => part === '..')) return null
  return parts.join('/')
}

function parseDesktopFile(content: string): Record<string, string> {
  const values: Record<string, string> = {}
  let inMainSection = false
  for (const line of content.split(/\r?\n/)) {
    if (line.startsWith('[')) {
      inMainSection = line.trim() === '[Desktop Entry]'
      continue
    }
    if (!inMainSection || !line.includes('=') || line.startsWith('#')) continue
    const index = line.indexOf('=')
    values[line.slice(0, index).trim()] = line.slice(index + 1).trim()
  }
  return values
}

function execTokens(value: string): string[] {
  const tokens: string[] = []
  const pattern = /"((?:\\.|[^"\\])*)"|'([^']*)'|(\S+)/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(value))) {
    tokens.push((match[1] ?? match[2] ?? match[3]).replace(/\\(.)/g, '$1'))
  }
  return tokens
}

function desktopExecutable(value: string): string | null {
  const tokens = execTokens(value)
  if (tokens.length === 0) return null
  let index = 0
  if (basename(tokens[0]) === 'env') {
    index = 1
    while (index < tokens.length && tokens[index].includes('=')) index += 1
  }
  return tokens[index] ?? null
}

async function readSignature(path: string): Promise<{ elf: boolean; script: boolean }> {
  const handle = await open(path, 'r')
  try {
    const buffer = Buffer.alloc(4)
    const { bytesRead } = await handle.read(buffer, 0, 4, 0)
    return {
      elf: bytesRead === 4 && buffer.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])),
      script: bytesRead >= 2 && buffer[0] === 0x23 && buffer[1] === 0x21
    }
  } finally {
    await handle.close()
  }
}

function slugify(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .toLowerCase() || 'app'
}

function archiveDisplayName(archivePath: string): string {
  return basename(archivePath)
    .replace(SUPPORTED_ARCHIVE_PATTERN, '')
    .replace(/[-_]+/g, ' ')
    .trim() || 'Portable App'
}

function candidateScore(path: string, slug: string): number {
  const name = basename(path).toLowerCase()
  let score = 0
  if (path === 'AppRun') score += 100
  if (name === 'apprun') score += 80
  if (name.includes(slug)) score += 50
  if (!extname(name)) score += 20
  if (path.includes('/bin/')) score += 10
  if (!path.includes('/')) score += 10
  if (/^(install|setup|configure|make)$/i.test(name)) score -= 100
  return score
}

async function assertNoLinks(root: string): Promise<void> {
  const pending = [root]
  while (pending.length > 0) {
    const current = pending.pop()!
    const info = await lstat(current)
    if (info.isSymbolicLink()) throw new Error('Das Archiv enthält einen Symlink. Die Installation wurde abgebrochen.')
    if (!info.isDirectory()) continue
    const children = await readdir(current)
    for (const child of children) pending.push(join(current, child))
  }
}

async function extractArchive(
  archivePath: string,
  destination: string,
  stripComponents: number
): Promise<void> {
  const args = [
    '-xaf',
    archivePath,
    '-C',
    destination,
    '--no-same-owner',
    '--no-same-permissions'
  ]
  if (stripComponents > 0) args.push(`--strip-components=${stripComponents}`)
  await runSuccessful('/usr/bin/tar', args, { timeoutMs: 5 * 60_000 })
}

async function inspectArchive(
  archivePath: string,
  entries: TarEntry[],
  stripComponents: number,
  slug: string
): Promise<{
  name: string
  entrypointRelative?: string
  iconRelative?: string
  warnings: string[]
  blockReason?: string
  stagedDir?: string
}> {
  const previewRoot = await mkdtemp(join(tmpdir(), 'deep-local-preview-'))
  const warnings: string[] = []
  let keepStaged = false
  try {
    await extractArchive(archivePath, previewRoot, stripComponents)
    await assertNoLinks(previewRoot)

    const relativeEntries = entries
      .map((entry) => ({ ...entry, relativePath: relativeEntryPath(entry, stripComponents) }))
      .filter((entry) => entry.relativePath)
    const files = relativeEntries.filter((entry) => entry.type === 'file')
    const filePaths = new Set(files.map((entry) => entry.relativePath))
    const desktopFiles = files.filter((entry) => entry.relativePath.toLowerCase().endsWith('.desktop'))
    let name = archiveDisplayName(archivePath)
    let desktopIcon: string | undefined
    const candidates = new Set<string>()

    for (const desktopFile of desktopFiles) {
      try {
        const values = parseDesktopFile(await readFile(join(previewRoot, desktopFile.relativePath), 'utf8'))
        const desktopName = values['Name[de]'] || values.Name
        if (desktopName && desktopFiles.length > 0) name = desktopName
        const executable = values.Exec ? desktopExecutable(values.Exec) : null
        const normalized = executable ? normalizeRelativePath(executable) : null
        if (normalized && filePaths.has(normalized)) candidates.add(normalized)
        const icon = values.Icon ? normalizeRelativePath(values.Icon) : null
        if (icon && filePaths.has(icon)) desktopIcon = icon
      } catch {
        warnings.push('Eine .desktop-Datei konnte nicht gelesen werden und wurde ignoriert.')
      }
    }

    for (const file of files) {
      if (basename(file.relativePath).toLowerCase() === 'apprun') candidates.add(file.relativePath)
      if (file.executable) candidates.add(file.relativePath)
    }

    const sortedCandidates = [...candidates].sort(
      (a, b) => candidateScore(b, slug) - candidateScore(a, slug) || a.localeCompare(b)
    )
    let entrypointRelative: string | undefined
    let scriptCandidate = false
    for (const candidate of sortedCandidates) {
      const signature = await readSignature(join(previewRoot, candidate))
      if (signature.elf) {
        entrypointRelative = candidate
        break
      }
      if (signature.script) scriptCandidate = true
    }

    const installScripts = files.filter((file) =>
      /^(install|setup)\.sh$/i.test(basename(file.relativePath)) || /^(configure|make)$/i.test(basename(file.relativePath))
    )
    if (installScripts.length > 0) {
      warnings.push('Installationsskripte oder Quellcode-Befehle werden nicht automatisch ausgeführt.')
    }

    let iconRelative = desktopIcon
    if (!iconRelative) {
      const icon = files.find((file) => /^(icon\.(png|svg)|[^/]+\.png)$/i.test(basename(file.relativePath)))
      if (icon) iconRelative = icon.relativePath
    }

    let blockReason: string | undefined
    if (!entrypointRelative) {
      if (scriptCandidate) {
        blockReason = 'Das Archiv enthält nur ausführbare Skripte. Diese Version startet keine Skripte automatisch.'
      } else if (files.some((file) => /^(Makefile|configure|CMakeLists\.txt|meson\.build)$/.test(basename(file.relativePath)))) {
        blockReason = 'Das Archiv sieht nach Quellcode aus. Für diese Version wird ein fertiges ausführbares Programm benötigt.'
      } else {
        blockReason = 'Kein fertiges ausführbares Linux-Programm wurde im Archiv erkannt.'
      }
    } else {
      keepStaged = true
    }

    return {
      name,
      entrypointRelative,
      iconRelative,
      warnings,
      blockReason,
      stagedDir: keepStaged ? previewRoot : undefined
    }
  } finally {
    if (!keepStaged) {
      await rm(previewRoot, { recursive: true, force: true })
    }
  }
}

export async function previewLocalInstall(archivePath: string): Promise<LocalInstallPreview> {
  if (typeof archivePath !== 'string' || !isAbsolute(archivePath)) {
    throw new Error('Bitte wähle ein lokales Archiv (.tar.gz, .tar.xz oder .tar.zst) aus.')
  }
  if (!isSupportedArchive(archivePath)) {
    throw new Error('Diese Version unterstützt tar.gz-, tar.xz- und tar.zst-Archive.')
  }
  const archiveStat = await stat(archivePath)
  if (!archiveStat.isFile()) throw new Error('Der ausgewählte Pfad ist keine Datei.')
  if (archiveStat.size > MAX_ARCHIVE_BYTES) {
    throw new Error('Das Archiv ist größer als 512 MiB.')
  }
  await assertDecompressorAvailable(archivePath)

  const listing = await runSuccessful('/usr/bin/tar', [
    '-tvaf',
    archivePath,
    '--numeric-owner',
    '--quoting-style=escape'
  ], { timeoutMs: 2 * 60_000, maxBufferBytes: 32 * 1024 * 1024 })
  const entries = parseTarListing(listing.stdout)
  const totalBytes = entries.reduce((sum, entry) => sum + entry.sizeBytes, 0)
  if (totalBytes > MAX_UNPACKED_BYTES) {
    throw new Error('Das entpackte Archiv ist größer als 2 GiB.')
  }
  const stripComponents = stripRoot(entries)
  const sha256 = await hashFile(archivePath)
  const id = `local-${sha256.slice(0, 16)}`
  const initialName = archiveDisplayName(archivePath)
  const slug = slugify(initialName)
  const inspected = await inspectArchive(archivePath, entries, stripComponents, slug)
  const finalSlug = slugify(inspected.name)
  const paths = managedPaths()
  const suffix = sha256.slice(0, 8)
  const fileCount = entries.filter(
    (entry) => entry.type === 'file' && relativeEntryPath(entry, stripComponents)
  ).length

  const preview: LocalInstallPreview = {
    id,
    name: inspected.name,
    archivePath,
    archiveName: basename(archivePath),
    sha256,
    fileCount,
    totalBytes,
    entrypointRelative: inspected.entrypointRelative ?? '',
    targetDir: join(paths.root, `${finalSlug}-${suffix}`),
    desktopEntry: join(paths.applications, `deep-uninstaller-${finalSlug}-${suffix}.desktop`),
    manifestPath: join(paths.manifests, `${id}.json`),
    iconRelative: inspected.iconRelative,
    warnings: inspected.warnings,
    blocked: Boolean(inspected.blockReason),
    blockReason: inspected.blockReason
  }

  for (const [cachedId, cached] of previewCache) {
    if (cached.expiresAt < Date.now() || cachedId === id) {
      disposeStagedPreview(cached)
      previewCache.delete(cachedId)
    }
  }

  if (inspected.entrypointRelative) {
    previewCache.set(id, {
      id,
      name: inspected.name,
      archivePath,
      archiveName: basename(archivePath),
      sha256,
      stripComponents,
      entrypointRelative: inspected.entrypointRelative,
      iconRelative: inspected.iconRelative,
      targetDir: preview.targetDir,
      desktopEntry: preview.desktopEntry,
      manifestPath: preview.manifestPath,
      fileCount,
      totalBytes,
      stagedDir: inspected.stagedDir,
      expiresAt: Date.now() + PREVIEW_TTL_MS
    })
  }
  return preview
}

function desktopValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\r?\n/g, '\\n')
}

export function desktopExec(value: string): string {
  return `"${value.replace(/(["\\`$])/g, '\\$1').replace(/%/g, '%%')}"`
}

async function writeAtomic(path: string, content: string, mode = 0o644): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.${Date.now()}.tmp`)
  await writeFile(temporary, content, { mode })
  await rename(temporary, path)
}

async function refreshDesktopDatabase(applicationsDir: string): Promise<void> {
  if (await commandExists('/usr/bin/update-desktop-database')) {
    try {
      await runSuccessful('/usr/bin/update-desktop-database', [applicationsDir], { timeoutMs: 30_000 })
    } catch {
      // Der Starter funktioniert auch ohne Aktualisierung des Desktop-Caches.
    }
  }
}

function validateLocalAppManifest(value: unknown, expectedId: string, paths: ManagedPaths): LocalApp {
  if (!value || typeof value !== 'object') throw new Error('Ungültiges lokales Installationsmanifest.')
  const manifest = value as Partial<LocalApp>
  if (
    manifest.id !== expectedId ||
    !LOCAL_ID_PATTERN.test(expectedId) ||
    typeof manifest.name !== 'string' ||
    typeof manifest.installedAt !== 'string' ||
    typeof manifest.targetDir !== 'string' ||
    typeof manifest.entrypoint !== 'string' ||
    typeof manifest.sourceArchive !== 'string' ||
    typeof manifest.sha256 !== 'string' ||
    typeof manifest.fileCount !== 'number' ||
    typeof manifest.totalBytes !== 'number'
  ) {
    throw new Error('Ungültiges lokales Installationsmanifest.')
  }
  if (!isWithin(paths.root, manifest.targetDir) || !isWithin(manifest.targetDir, manifest.entrypoint)) {
    throw new Error('Ein Installationspfad liegt außerhalb des verwalteten Bereichs.')
  }
  if (
    manifest.desktopEntry !== undefined &&
    (typeof manifest.desktopEntry !== 'string' ||
      !isWithin(paths.applications, manifest.desktopEntry) ||
      !basename(manifest.desktopEntry).startsWith('deep-uninstaller-'))
  ) {
    throw new Error('Der Desktop-Starter liegt außerhalb des verwalteten Bereichs.')
  }
  return {
    id: manifest.id,
    name: manifest.name,
    installedAt: manifest.installedAt,
    targetDir: manifest.targetDir,
    desktopEntry: manifest.desktopEntry,
    entrypoint: manifest.entrypoint,
    sourceArchive: manifest.sourceArchive,
    sha256: manifest.sha256,
    fileCount: manifest.fileCount,
    totalBytes: manifest.totalBytes,
    available: true
  }
}

export async function installLocalApp(
  previewId: string,
  emitter: (event: LocalInstallProgress) => void = () => {}
): Promise<LocalInstallResult> {
  if (localOperationInProgress) throw new Error('Es läuft bereits eine lokale Installation.')
  if (typeof previewId !== 'string' || !LOCAL_ID_PATTERN.test(previewId)) {
    throw new Error('Ungültige Installationsvorschau.')
  }
  const cached = previewCache.get(previewId)
  if (!cached || cached.expiresAt < Date.now()) {
    disposeStagedPreview(cached)
    previewCache.delete(previewId)
    throw new Error('Die Installationsvorschau ist abgelaufen. Bitte das Archiv erneut auswählen.')
  }
  localOperationInProgress = true
  const paths = managedPaths()
  let staging = ''
  let installedTarget = false
  let wroteDesktop = false
  let wroteManifest = false
  try {
    emitter({ state: 'running', message: 'Archiv wird erneut geprüft …', progress: 10 })
    const currentHash = await hashFile(cached.archivePath)
    if (currentHash !== cached.sha256) {
      throw new Error('Das Archiv wurde seit der Vorschau verändert. Bitte erneut auswählen.')
    }
    if ((await pathExists(cached.targetDir)) || (await pathExists(cached.desktopEntry))) {
      throw new Error('Diese portable App ist bereits installiert.')
    }

    await mkdir(paths.root, { recursive: true })
    await mkdir(paths.applications, { recursive: true })
    await mkdir(paths.manifests, { recursive: true })

    const stagedDir = cached.stagedDir
    if (stagedDir && (await pathExists(stagedDir))) {
      emitter({ state: 'running', message: 'Geprüfte Dateien werden übernommen …', progress: 45 })
      await assertNoLinks(stagedDir)
      const signature = await readSignature(join(stagedDir, cached.entrypointRelative))
      if (!signature.elf) throw new Error('Der erkannte Startpunkt ist kein ausführbares Linux-Programm.')

      try {
        await rename(stagedDir, cached.targetDir)
        cached.stagedDir = undefined
        installedTarget = true
      } catch (renameError) {
        if ((renameError as NodeJS.ErrnoException).code !== 'EXDEV') throw renameError
        staging = await mkdtemp(join(paths.root, '.staging-'))
        await cp(stagedDir, staging, {
          recursive: true,
          verbatimSymlinks: true,
          force: true
        })
        await assertNoLinks(staging)
        emitter({ state: 'running', message: 'Portable App wird installiert …', progress: 70 })
        await rename(staging, cached.targetDir)
        staging = ''
        installedTarget = true
      }
    } else {
      staging = await mkdtemp(join(paths.root, '.staging-'))
      emitter({ state: 'running', message: 'Dateien werden sicher entpackt …', progress: 35 })
      await extractArchive(cached.archivePath, staging, cached.stripComponents)
      await assertNoLinks(staging)
      const stagedEntrypoint = join(staging, cached.entrypointRelative)
      const signature = await readSignature(stagedEntrypoint)
      if (!signature.elf) throw new Error('Der erkannte Startpunkt ist kein ausführbares Linux-Programm.')

      emitter({ state: 'running', message: 'Portable App wird installiert …', progress: 65 })
      await rename(staging, cached.targetDir)
      staging = ''
      installedTarget = true
    }

    const entrypoint = join(cached.targetDir, cached.entrypointRelative)
    const icon = cached.iconRelative ? join(cached.targetDir, cached.iconRelative) : undefined
    const desktopContent = [
      '[Desktop Entry]',
      'Type=Application',
      `Name=${desktopValue(cached.name)}`,
      'Comment=Portable Installation mit Deep Uninstaller',
      `Exec=${desktopExec(entrypoint)}`,
      ...(icon ? [`Icon=${desktopValue(icon)}`] : []),
      'Terminal=false',
      'Categories=Utility;',
      'StartupNotify=true',
      ''
    ].join('\n')
    await writeAtomic(cached.desktopEntry, desktopContent)
    wroteDesktop = true

    const app: LocalApp = {
      id: cached.id,
      name: cached.name,
      installedAt: new Date().toISOString(),
      targetDir: cached.targetDir,
      desktopEntry: cached.desktopEntry,
      entrypoint,
      sourceArchive: cached.archiveName,
      sha256: cached.sha256,
      fileCount: cached.fileCount,
      totalBytes: cached.totalBytes,
      available: true
    }
    await writeAtomic(cached.manifestPath, `${JSON.stringify(app, null, 2)}\n`)
    wroteManifest = true

    await refreshDesktopDatabase(paths.applications)
    emitter({ state: 'success', message: `${cached.name} wurde installiert.`, progress: 100 })
    return { app, message: 'Portable App installiert.' }
  } catch (error) {
    if (wroteManifest) await rm(cached.manifestPath, { force: true }).catch(() => {})
    if (wroteDesktop) await rm(cached.desktopEntry, { force: true }).catch(() => {})
    if (installedTarget) await rm(cached.targetDir, { recursive: true, force: true }).catch(() => {})
    emitter({ state: 'error', message: (error as Error).message })
    throw error
  } finally {
    disposeStagedPreview(cached)
    previewCache.delete(previewId)
    if (staging) await rm(staging, { recursive: true, force: true }).catch(() => {})
    localOperationInProgress = false
  }
}

export async function listLocalApps(): Promise<LocalAppListResult> {
  const paths = managedPaths()
  let files: string[]
  try {
    files = await readdir(paths.manifests)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { apps: [] }
    throw error
  }
  const apps: LocalApp[] = []
  for (const file of files) {
    if (!file.endsWith('.json')) continue
    const id = file.slice(0, -5)
    if (!LOCAL_ID_PATTERN.test(id)) continue
    try {
      const manifest = JSON.parse(await readFile(join(paths.manifests, file), 'utf8'))
      const app = validateLocalAppManifest(manifest, id, paths)
      app.available = await pathExists(app.targetDir)
      apps.push(app)
    } catch {
      // Beschädigte oder unsichere Manifeste werden nicht als installierte App angezeigt.
    }
  }
  return { apps: apps.sort((a, b) => a.name.localeCompare(b.name, 'de')) }
}

export async function resolveLocalAppFolder(id: string): Promise<string> {
  if (typeof id !== 'string' || !LOCAL_ID_PATTERN.test(id)) throw new Error('Ungültige lokale App-Kennung.')
  const paths = managedPaths()
  const manifestPath = join(paths.manifests, `${id}.json`)
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  const app = validateLocalAppManifest(manifest, id, paths)
  const info = await lstat(app.targetDir)
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error('Der Programmordner existiert nicht mehr.')
  }
  return app.targetDir
}

export async function removeLocalApp(id: string): Promise<LocalAppRemovalResult> {
  if (typeof id !== 'string' || !LOCAL_ID_PATTERN.test(id)) throw new Error('Ungültige lokale App-Kennung.')
  const paths = managedPaths()
  const manifestPath = join(paths.manifests, `${id}.json`)
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  const app = validateLocalAppManifest(manifest, id, paths)
  await rm(app.targetDir, { recursive: true, force: true })
  if (app.desktopEntry) await rm(app.desktopEntry, { force: true })
  await rm(manifestPath, { force: true })
  await refreshDesktopDatabase(paths.applications)
  return { id: app.id, name: app.name, freedBytes: app.totalBytes }
}
