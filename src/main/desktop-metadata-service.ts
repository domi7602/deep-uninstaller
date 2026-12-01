import { createHash } from 'node:crypto'
import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

export interface ParsedDesktopEntry {
  name?: string
  comment?: string
  icon?: string
  noDisplay: boolean
}

export interface DesktopAppMetadata {
  displayName?: string
  comment?: string
  iconUrl?: string
  noDisplay: boolean
}

interface IconIndex {
  exact: Map<string, string>
  lower: Map<string, string>
}

const CACHE_TTL_MS = 60_000

const iconTokenMap = new Map<string, string>()
let cachedIconIndex: { index: IconIndex; expiresAt: number } | undefined
let inflightIconIndex: Promise<IconIndex> | undefined
let cachedSnapDesktopFiles: { files: Map<string, string>; expiresAt: number } | undefined

export function invalidateDesktopMetadataCache(): void {
  cachedIconIndex = undefined
  cachedSnapDesktopFiles = undefined
}

function getAllowedIconRoots(): string[] {
  const home = homedir()
  return [
    '/usr/share/icons',
    '/usr/share/pixmaps',
    '/usr/local/share/icons',
    '/var/lib/flatpak/exports/share/icons',
    '/var/lib/snapd/desktop/icons',
    '/opt',
    join(home, '.local', 'share', 'icons'),
    join(home, '.local', 'share', 'flatpak', 'exports', 'share', 'icons'),
    join(home, '.local', 'opt', 'deep-uninstaller-apps')
  ]
}

function isWithinRoot(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target))
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

async function resolveSafeIconFile(filePath: string): Promise<string | null> {
  if (!filePath || !isAbsolute(filePath)) return null
  if (!/\.(svg|png)$/i.test(filePath)) return null
  try {
    const realTarget = await realpath(filePath)
    if (!/\.(svg|png)$/i.test(realTarget)) return null
    const info = await stat(realTarget)
    if (!info.isFile()) return null

    const roots = getAllowedIconRoots()
    for (const root of roots) {
      let realRoot = resolve(root)
      try {
        realRoot = await realpath(root)
      } catch {
        // Wurzelverzeichnis existiert eventuell auf diesem System nicht.
      }
      if (isWithinRoot(realRoot, realTarget) || isWithinRoot(root, realTarget)) {
        return realTarget
      }
    }
    return null
  } catch {
    return null
  }
}

async function registerIconFile(filePath: string): Promise<string | undefined> {
  const safePath = await resolveSafeIconFile(filePath)
  if (!safePath) return undefined
  const token = createHash('sha256').update(safePath).digest('hex').slice(0, 20)
  iconTokenMap.set(token, safePath)
  return `app-icon://icon/${token}`
}

export function resolveRegisteredIconPath(token: string): string | null {
  if (typeof token !== 'string' || !/^[a-f0-9]{20}$/.test(token)) return null
  return iconTokenMap.get(token) ?? null
}

function iconSearchDirs(): string[] {
  const home = homedir()
  return [
    '/usr/share/icons/Mint-Y/apps/64',
    '/usr/share/icons/Mint-Y/apps/48',
    '/usr/share/icons/Mint-Y/apps/32',
    '/usr/share/icons/Papirus/64x64/apps',
    '/usr/share/icons/Papirus/48x48/apps',
    '/usr/share/icons/hicolor/scalable/apps',
    '/usr/share/icons/hicolor/512x512/apps',
    '/usr/share/icons/hicolor/256x256/apps',
    '/usr/share/icons/hicolor/128x128/apps',
    '/usr/share/icons/hicolor/64x64/apps',
    '/usr/share/icons/hicolor/48x48/apps',
    '/usr/share/icons/hicolor/32x32/apps',
    '/usr/share/icons/hicolor/0x0/apps',
    '/var/lib/flatpak/exports/share/icons/hicolor/scalable/apps',
    '/var/lib/flatpak/exports/share/icons/hicolor/128x128/apps',
    '/var/lib/flatpak/exports/share/icons/hicolor/64x64/apps',
    join(home, '.local', 'share', 'flatpak', 'exports', 'share', 'icons', 'hicolor', 'scalable', 'apps'),
    join(home, '.local', 'share', 'flatpak', 'exports', 'share', 'icons', 'hicolor', '128x128', 'apps'),
    join(home, '.local', 'share', 'icons', 'hicolor', 'scalable', 'apps'),
    join(home, '.local', 'share', 'icons', 'hicolor', '64x64', 'apps'),
    join(home, '.local', 'share', 'icons', 'hicolor', '48x48', 'apps'),
    '/usr/share/icons/Adwaita/scalable/apps',
    '/usr/share/pixmaps'
  ]
}

async function buildIconIndex(): Promise<IconIndex> {
  if (cachedIconIndex && cachedIconIndex.expiresAt > Date.now()) {
    return cachedIconIndex.index
  }
  if (inflightIconIndex) return inflightIconIndex

  const task = (async (): Promise<IconIndex> => {
    const exact = new Map<string, string>()
    const lower = new Map<string, string>()
    const dirs = iconSearchDirs()
    const listings = await Promise.all(dirs.map((dir) => readdir(dir).catch(() => [] as string[])))

    for (const [index, dir] of dirs.entries()) {
      const files = listings[index]
      // SVG innerhalb desselben Ordners gegenüber PNG bevorzugen.
      files.sort((a, b) => {
        const aSvg = a.toLowerCase().endsWith('.svg') ? 0 : 1
        const bSvg = b.toLowerCase().endsWith('.svg') ? 0 : 1
        return aSvg - bSvg
      })
      for (const file of files) {
        if (!/\.(svg|png)$/i.test(file)) continue
        const key = file.slice(0, -4)
        const fullPath = join(dir, file)
        if (!exact.has(key)) exact.set(key, fullPath)
        const lowerKey = key.toLowerCase()
        if (!lower.has(lowerKey)) lower.set(lowerKey, fullPath)
      }
    }

    const result = { exact, lower }
    cachedIconIndex = { index: result, expiresAt: Date.now() + CACHE_TTL_MS }
    return result
  })()

  inflightIconIndex = task
  try {
    return await task
  } finally {
    if (inflightIconIndex === task) inflightIconIndex = undefined
  }
}

export async function resolveIconUrl(iconValue: string | undefined): Promise<string | undefined> {
  const icon = iconValue?.trim()
  if (!icon) return undefined

  if (isAbsolute(icon)) {
    return registerIconFile(icon)
  }

  const normalized = icon.replace(/\.(svg|png|xpm)$/i, '')
  if (!normalized) return undefined

  const index = await buildIconIndex()
  const matched = index.exact.get(normalized) ?? index.lower.get(normalized.toLowerCase())
  if (!matched) return undefined
  return registerIconFile(matched)
}

export function parseDesktopEntryMainSection(content: string): ParsedDesktopEntry {
  const values: Record<string, string> = {}
  let inMainSection = false

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    if (line.startsWith('[')) {
      inMainSection = line === '[Desktop Entry]'
      continue
    }
    if (!inMainSection) continue
    const separator = line.indexOf('=')
    if (separator <= 0) continue
    const key = line.slice(0, separator).trim()
    const value = line.slice(separator + 1).trim()
    values[key] = value
  }

  return {
    name: values['Name[de]'] || values['Name[de_DE]'] || values.Name || undefined,
    comment: values['Comment[de]'] || values['Comment[de_DE]'] || values.Comment || undefined,
    icon: values.Icon || undefined,
    noDisplay: values.NoDisplay?.toLowerCase() === 'true'
  }
}

async function readDesktopMetadata(desktopPath: string): Promise<DesktopAppMetadata | null> {
  try {
    const content = await readFile(desktopPath, 'utf8')
    const parsed = parseDesktopEntryMainSection(content)
    const iconUrl = await resolveIconUrl(parsed.icon)
    if (!parsed.name && !iconUrl) return null
    return {
      displayName: parsed.name,
      comment: parsed.comment,
      iconUrl,
      noDisplay: parsed.noDisplay
    }
  } catch {
    return null
  }
}

export async function resolveAptDesktopMetadata(
  desktopFilePaths: string[]
): Promise<DesktopAppMetadata | null> {
  if (desktopFilePaths.length === 0) return null

  const prioritized = [...desktopFilePaths].sort((a, b) => {
    const aApp = a.startsWith('/usr/share/applications/') ? 0 : a.includes('/applications/') ? 1 : 2
    const bApp = b.startsWith('/usr/share/applications/') ? 0 : b.includes('/applications/') ? 1 : 2
    return aApp - bApp || a.localeCompare(b)
  })

  let fallback: DesktopAppMetadata | null = null
  for (const path of prioritized.slice(0, 5)) {
    const metadata = await readDesktopMetadata(path)
    if (!metadata) continue
    if (!metadata.noDisplay && metadata.displayName && metadata.iconUrl) {
      return metadata
    }
    if (!fallback || (!metadata.noDisplay && fallback.noDisplay)) {
      fallback = metadata
    }
  }
  return fallback
}

export async function resolveFlatpakDesktopMetadata(
  appId: string
): Promise<DesktopAppMetadata | null> {
  const home = homedir()
  const candidates = [
    join(home, '.local', 'share', 'flatpak', 'exports', 'share', 'applications', `${appId}.desktop`),
    `/var/lib/flatpak/exports/share/applications/${appId}.desktop`
  ]

  for (const candidate of candidates) {
    const metadata = await readDesktopMetadata(candidate)
    if (metadata) return metadata
  }

  const iconUrl = await resolveIconUrl(appId)
  return iconUrl ? { iconUrl, noDisplay: false } : null
}

async function loadSnapDesktopMap(): Promise<Map<string, string>> {
  if (cachedSnapDesktopFiles && cachedSnapDesktopFiles.expiresAt > Date.now()) {
    return cachedSnapDesktopFiles.files
  }
  const map = new Map<string, string>()
  const dir = '/var/lib/snapd/desktop/applications'
  const files = await readdir(dir).catch(() => [] as string[])
  for (const file of files.sort()) {
    if (!file.endsWith('.desktop')) continue
    const underscore = file.indexOf('_')
    const snapName = underscore > 0 ? file.slice(0, underscore) : file.slice(0, -8)
    if (!map.has(snapName)) {
      map.set(snapName, join(dir, file))
    }
  }
  cachedSnapDesktopFiles = { files: map, expiresAt: Date.now() + CACHE_TTL_MS }
  return map
}

export async function resolveSnapDesktopMetadata(
  snapName: string
): Promise<DesktopAppMetadata | null> {
  const map = await loadSnapDesktopMap()
  const desktopPath = map.get(snapName)
  if (desktopPath) {
    const metadata = await readDesktopMetadata(desktopPath)
    if (metadata) return metadata
  }
  const iconUrl = await resolveIconUrl(snapName)
  return iconUrl ? { iconUrl, noDisplay: false } : null
}
