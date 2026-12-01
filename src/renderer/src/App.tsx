import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AppWindow,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Boxes,
  Check,
  ChevronLeft,
  ChevronRight,
  Cpu,
  ExternalLink,
  FileClock,
  Globe,
  Layers3,
  Leaf,
  LibraryBig,
  LockKeyhole,
  Monitor,
  Moon,
  Package,
  PackageOpen,
  PackagePlus,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  Sun,
  Trash2
} from 'lucide-react'
import type {
  InstalledPackage,
  PackageKind,
  PackageListResult,
  PackageSource,
  SystemInfo
} from '@shared/types'
import { formatBytes, formatTime } from './format'
import AutoremoveDialog from './components/AutoremoveDialog'
import CleanupView from './components/CleanupView'
import LocalAppsDialog from './components/LocalAppsDialog'
import LocalInstallDialog from './components/LocalInstallDialog'
import PackageIcon from './components/PackageIcon'
import PackageInspector from './components/PackageInspector'
import RepositoryDialog from './components/RepositoryDialog'
import ResidueDialog from './components/ResidueDialog'
import UninstallDialog from './components/UninstallDialog'

type SourceFilter = 'all' | PackageSource
type KindFilter = 'all' | PackageKind
type InstallFilter = 'all' | 'manual' | 'auto'
type SortKey = 'name' | 'source' | 'kind' | 'size'
type SortDir = 'asc' | 'desc'
type NavView = 'all' | 'apps' | 'cleanup'
type ThemeMode = 'dark' | 'light' | 'system'

const THEME_STORAGE_KEY = 'deep-uninstaller-theme'
const ARCHIVE_EXTENSION_PATTERN = /\.(tar\.gz|tgz|tar\.xz|txz|tar\.zst|tzst)$/i

const sourceLabels: Record<PackageSource, string> = {
  apt: 'APT',
  flatpak: 'Flatpak',
  snap: 'Snap'
}

const kindLabels: Record<PackageKind, string> = {
  application: 'Anwendung',
  library: 'Bibliothek',
  system: 'System'
}

const pageSize = 50

function readInitialTheme(): ThemeMode {
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY)
    if (saved === 'dark' || saved === 'light' || saved === 'system') return saved
  } catch {
    // Fallback auf Standard-Dark-Theme.
  }
  return 'dark'
}

export default function App() {
  const [data, setData] = useState<PackageListResult | null>(null)
  const [systemInfo, setSystemInfo] = useState<SystemInfo | null>(null)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState('')
  const [activeNav, setActiveNav] = useState<NavView>('all')
  const [query, setQuery] = useState('')
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all')
  const [kindFilter, setKindFilter] = useState<KindFilter>('all')
  const [installFilter, setInstallFilter] = useState<InstallFilter>('all')
  const [standardOnly, setStandardOnly] = useState(false)
  const [sortBy, setSortBy] = useState<SortKey>('name')
  const [sortDir, setSortDir] = useState<SortDir>('asc')
  const [page, setPage] = useState(1)
  const [selectedPackageIds, setSelectedPackageIds] = useState<Set<string>>(new Set())
  const [selectionError, setSelectionError] = useState('')
  const [inspectedPackageId, setInspectedPackageId] = useState<string | null>(null)
  const [uninstallPackages, setUninstallPackages] = useState<InstalledPackage[] | null>(null)
  const [showRepositories, setShowRepositories] = useState(false)
  const [showResidues, setShowResidues] = useState(false)
  const [showAutoremove, setShowAutoremove] = useState(false)
  const [residueCount, setResidueCount] = useState(0)
  const [autoremoveCount, setAutoremoveCount] = useState(0)
  const [localAppCount, setLocalAppCount] = useState(0)
  const [showLocalInstall, setShowLocalInstall] = useState(false)
  const [localArchivePath, setLocalArchivePath] = useState('')
  const [archiveError, setArchiveError] = useState('')
  const [showLocalApps, setShowLocalApps] = useState(false)
  const [dragActive, setDragActive] = useState(false)
  const [themeMode, setThemeMode] = useState<ThemeMode>(readInitialTheme)
  const [cleanupReloadKey, setCleanupReloadKey] = useState(0)
  const dragDepth = useRef(0)
  const archiveInputRef = useRef<HTMLInputElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)

  const hasOpenModal = Boolean(
    uninstallPackages ||
      showRepositories ||
      showResidues ||
      showAutoremove ||
      showLocalInstall ||
      showLocalApps
  )

  useEffect(() => {
    try {
      localStorage.setItem(THEME_STORAGE_KEY, themeMode)
    } catch {
      // Ignorieren, falls Storage eingeschränkt ist.
    }

    const media = window.matchMedia('(prefers-color-scheme: light)')
    const applyTheme = (): void => {
      const resolved = themeMode === 'system' ? (media.matches ? 'light' : 'dark') : themeMode
      document.documentElement.dataset.theme = resolved
    }
    applyTheme()
    if (themeMode !== 'system') return
    media.addEventListener('change', applyTheme)
    return () => media.removeEventListener('change', applyTheme)
  }, [themeMode])

  const loadData = useCallback(async (showRefreshState = false) => {
    if (showRefreshState) setRefreshing(true)
    else setLoading(true)
    setError('')

    try {
      if (!window.packageUninstaller) throw new Error('Die Desktop-Schnittstelle ist nicht verfügbar.')
      const [packageData, info, residueData, autoremoveData, localApps] = await Promise.all([
        window.packageUninstaller.listPackages(showRefreshState),
        window.packageUninstaller.getSystemInfo(),
        window.packageUninstaller.listConfigResidues().catch(() => null),
        window.packageUninstaller.listAutoremove(showRefreshState).catch(() => null),
        window.packageUninstaller.listLocalApps().catch(() => null)
      ])
      setData(packageData)
      setSelectedPackageIds(new Set())
      setSelectionError('')
      setSystemInfo(info)
      if (residueData) setResidueCount(residueData.residues.length)
      if (autoremoveData) setAutoremoveCount(autoremoveData.packages.length)
      if (localApps) setLocalAppCount(localApps.apps.length)
      if (showRefreshState) setCleanupReloadKey((key) => key + 1)
    } catch (loadError) {
      setError((loadError as Error).message)
    } finally {
      setLoading(false)
      setRefreshing(false)
    }
  }, [])

  useEffect(() => {
    void loadData()
  }, [loadData])

  useEffect(() => {
    setPage(1)
  }, [query, sourceFilter, kindFilter, installFilter, standardOnly, sortBy, sortDir])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (hasOpenModal) return
      if (event.key === 'Escape' && inspectedPackageId) {
        event.preventDefault()
        setInspectedPackageId(null)
        return
      }
      if (activeNav === 'cleanup') return

      const isCtrlF = (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f'
      if (isCtrlF) {
        event.preventDefault()
        searchInputRef.current?.focus()
        searchInputRef.current?.select()
        return
      }
      if (event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey) {
        const target = event.target as HTMLElement | null
        if (
          target &&
          (target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.tagName === 'SELECT' ||
            target.isContentEditable)
        ) {
          return
        }
        event.preventDefault()
        searchInputRef.current?.focus()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [hasOpenModal, inspectedPackageId, activeNav])

  const selectKindFilter = (nextKind: KindFilter): void => {
    setKindFilter(nextKind)
    setActiveNav(nextKind === 'application' ? 'apps' : 'all')
  }

  const selectNavView = (view: NavView): void => {
    setActiveNav(view)
    if (view === 'all') setKindFilter('all')
    else if (view === 'apps') setKindFilter('application')
    else setInspectedPackageId(null)
  }

  const toggleSort = (key: SortKey): void => {
    if (sortBy === key) {
      setSortDir((current) => (current === 'asc' ? 'desc' : 'asc'))
    } else {
      setSortBy(key)
      setSortDir(key === 'size' ? 'desc' : 'asc')
    }
  }

  const filteredPackages = useMemo(() => {
    if (!data) return []
    const normalizedQuery = query.trim().toLocaleLowerCase('de')
    return data.packages.filter((pkg) => {
      if (sourceFilter !== 'all' && pkg.source !== sourceFilter) return false
      if (kindFilter !== 'all' && pkg.kind !== kindFilter) return false
      if (installFilter === 'manual' && !pkg.isManual) return false
      if (installFilter === 'auto' && pkg.isManual) return false
      if (standardOnly && !pkg.isMintStandard) return false
      if (!normalizedQuery) return true
      return [pkg.name, pkg.displayName, pkg.description, pkg.section, pkg.version]
        .join(' ')
        .toLocaleLowerCase('de')
        .includes(normalizedQuery)
    })
  }, [data, query, sourceFilter, kindFilter, installFilter, standardOnly])

  const sortedPackages = useMemo(() => {
    const list = [...filteredPackages]
    const direction = sortDir === 'asc' ? 1 : -1
    list.sort((a, b) => {
      let cmp = 0
      if (sortBy === 'size') {
        cmp = a.sizeBytes - b.sizeBytes
      } else if (sortBy === 'source') {
        cmp = sourceLabels[a.source].localeCompare(sourceLabels[b.source], 'de')
      } else if (sortBy === 'kind') {
        cmp = kindLabels[a.kind].localeCompare(kindLabels[b.kind], 'de')
      } else {
        cmp = a.displayName.localeCompare(b.displayName, 'de')
      }
      if (cmp !== 0) return cmp * direction
      return a.displayName.localeCompare(b.displayName, 'de')
    })
    return list
  }, [filteredPackages, sortBy, sortDir])

  const maxSizeBytes = useMemo(
    () => Math.max(1, ...(data?.packages.map((pkg) => pkg.sizeBytes) ?? [1])),
    [data]
  )

  const pageCount = Math.max(1, Math.ceil(sortedPackages.length / pageSize))
  const visiblePackages = sortedPackages.slice((page - 1) * pageSize, page * pageSize)
  const visibleSelectablePackages = useMemo(
    () => visiblePackages.filter((pkg) => !pkg.isProtected),
    [visiblePackages]
  )
  const selectedPackages = useMemo(
    () => data?.packages.filter((pkg) => selectedPackageIds.has(pkg.id)) ?? [],
    [data, selectedPackageIds]
  )
  const inspectedPackage = useMemo(
    () => data?.packages.find((pkg) => pkg.id === inspectedPackageId) ?? null,
    [data, inspectedPackageId]
  )
  const selectedSize = selectedPackages.reduce((sum, pkg) => sum + pkg.sizeBytes, 0)
  const allVisibleSelected =
    visibleSelectablePackages.length > 0 &&
    visibleSelectablePackages.every((pkg) => selectedPackageIds.has(pkg.id))
  const someVisibleSelected = visibleSelectablePackages.some((pkg) => selectedPackageIds.has(pkg.id))

  const stats = useMemo(() => {
    const packages = data?.packages ?? []
    return {
      total: packages.length,
      applications: packages.filter((pkg) => pkg.kind === 'application').length,
      protected: packages.filter((pkg) => pkg.isProtected).length,
      size: packages.reduce((sum, pkg) => sum + pkg.sizeBytes, 0)
    }
  }, [data])

  const sourceCounts = useMemo(() => {
    const packages = data?.packages ?? []
    return {
      all: packages.length,
      apt: packages.filter((pkg) => pkg.source === 'apt').length,
      flatpak: packages.filter((pkg) => pkg.source === 'flatpak').length,
      snap: packages.filter((pkg) => pkg.source === 'snap').length
    }
  }, [data])

  const cleanupBadgeCount = autoremoveCount + residueCount

  const togglePackageSelection = (pkg: InstalledPackage) => {
    if (pkg.isProtected) return
    const alreadySelected = selectedPackageIds.has(pkg.id)
    if (!alreadySelected && selectedPackageIds.size >= 25) {
      setSelectionError('Maximal 25 Pakete können gleichzeitig deinstalliert werden.')
      return
    }
    setSelectionError('')
    setSelectedPackageIds((current) => {
      const next = new Set(current)
      if (next.has(pkg.id)) next.delete(pkg.id)
      else next.add(pkg.id)
      return next
    })
  }

  const toggleVisibleSelection = () => {
    setSelectionError('')
    if (allVisibleSelected) {
      setSelectedPackageIds((current) => {
        const next = new Set(current)
        for (const pkg of visibleSelectablePackages) next.delete(pkg.id)
        return next
      })
      return
    }

    const availableSlots = Math.max(0, 25 - selectedPackageIds.size)
    const packagesToAdd = visibleSelectablePackages.filter((pkg) => !selectedPackageIds.has(pkg.id))
    if (packagesToAdd.length > availableSlots) {
      setSelectionError(
        'Maximal 25 Pakete können gleichzeitig deinstalliert werden. Es wurden nur die ersten passenden Pakete ausgewählt.'
      )
    }
    setSelectedPackageIds((current) => {
      const next = new Set(current)
      for (const pkg of packagesToAdd) {
        if (next.size >= 25) break
        next.add(pkg.id)
      }
      return next
    })
  }

  const clearSelection = () => {
    setSelectedPackageIds(new Set())
    setSelectionError('')
  }

  const handleUninstallComplete = () => {
    setUninstallPackages(null)
    setInspectedPackageId(null)
    clearSelection()
    void loadData(true)
  }

  const openArchive = (archivePath: string) => {
    if (!ARCHIVE_EXTENSION_PATTERN.test(archivePath)) {
      setArchiveError('Bitte wähle ein tar.gz-, tar.xz- oder tar.zst-Archiv.')
      return
    }
    setArchiveError('')
    setLocalArchivePath(archivePath)
    setShowLocalInstall(true)
  }

  const handleArchiveFiles = (files: File[]) => {
    if (files.length !== 1) {
      setArchiveError('Bitte ziehe genau ein Archiv in das Fenster.')
      return
    }
    let archivePath = ''
    try {
      archivePath = window.packageUninstaller.getPathForFile(files[0])
    } catch {
      archivePath = ''
    }
    if (!archivePath) archivePath = (files[0] as File & { path?: string }).path ?? ''
    if (!archivePath) {
      setArchiveError('Der Dateipfad konnte nicht gelesen werden. Bitte nutze die Archivauswahl.')
      return
    }
    openArchive(archivePath)
  }

  const hasDraggedFiles = (event: React.DragEvent<HTMLDivElement>): boolean =>
    Array.from(event.dataTransfer.types).includes('Files')

  return (
    <div
      className="app-shell"
      onDragEnter={(event) => {
        if (!hasDraggedFiles(event)) return
        event.preventDefault()
        dragDepth.current += 1
        setDragActive(true)
      }}
      onDragOver={(event) => {
        if (!hasDraggedFiles(event)) return
        event.preventDefault()
        event.dataTransfer.dropEffect = 'copy'
      }}
      onDragLeave={(event) => {
        if (!hasDraggedFiles(event)) return
        event.preventDefault()
        dragDepth.current = Math.max(0, dragDepth.current - 1)
        if (dragDepth.current === 0) setDragActive(false)
      }}
      onDrop={(event) => {
        if (!hasDraggedFiles(event)) return
        event.preventDefault()
        dragDepth.current = 0
        setDragActive(false)
        handleArchiveFiles(Array.from(event.dataTransfer.files))
      }}
    >
      <input
        ref={archiveInputRef}
        id="local-archive-input"
        type="file"
        accept=".tar.gz,.tgz,.tar.xz,.txz,.tar.zst,.tzst,application/gzip,application/x-xz,application/zstd"
        hidden
        aria-label="Archiv auswählen"
        onChange={(event) => {
          const files = Array.from(event.target.files ?? [])
          event.target.value = ''
          handleArchiveFiles(files)
        }}
      />

      <aside className="sidebar" aria-label="Navigation und Werkzeuge">
        <div className="brand">
          <div className="brand-mark" aria-hidden="true">
            <ShieldCheck size={24} strokeWidth={1.9} />
          </div>
          <div>
            <h1>Deep Uninstaller</h1>
            <p>System sauber halten</p>
          </div>
        </div>

        <nav className="sidebar-section" aria-label="Ansichten">
          <span className="sidebar-heading">ANSICHTEN</span>
          <button
            type="button"
            className={activeNav === 'all' ? 'nav-item active' : 'nav-item'}
            onClick={() => selectNavView('all')}
          >
            <Boxes size={17} />
            <span>Alle Pakete</span>
            {stats.total > 0 && <span className="nav-count">{stats.total.toLocaleString('de-DE')}</span>}
          </button>
          <button
            type="button"
            className={activeNav === 'apps' ? 'nav-item active' : 'nav-item'}
            onClick={() => selectNavView('apps')}
          >
            <AppWindow size={17} />
            <span>Anwendungen</span>
            {stats.applications > 0 && (
              <span className="nav-count">{stats.applications.toLocaleString('de-DE')}</span>
            )}
          </button>
          <button
            type="button"
            className={activeNav === 'cleanup' ? 'nav-item active' : 'nav-item'}
            onClick={() => selectNavView('cleanup')}
          >
            <Sparkles size={17} />
            <span>System-Bereinigung</span>
            {cleanupBadgeCount > 0 && <span className="count-badge">{cleanupBadgeCount}</span>}
          </button>
        </nav>

        <div className="sidebar-section" aria-label="Werkzeuge">
          <span className="sidebar-heading">WERKZEUGE</span>
          <button
            type="button"
            className="nav-item"
            onClick={() => archiveInputRef.current?.click()}
          >
            <PackagePlus size={17} />
            <span>Lokal installieren</span>
          </button>
          <button
            type="button"
            className="nav-item"
            onClick={() => setShowLocalApps(true)}
          >
            <PackageOpen size={17} />
            <span>Lokale Apps</span>
            {localAppCount > 0 && <span className="count-badge">{localAppCount}</span>}
          </button>
          <button
            type="button"
            className="nav-item"
            onClick={() => setShowRepositories(true)}
          >
            <Globe size={17} />
            <span>Paketquellen</span>
          </button>
          <button
            type="button"
            className="nav-item"
            onClick={() => setShowResidues(true)}
          >
            <FileClock size={17} />
            <span>Konfigurationsreste</span>
            {residueCount > 0 && <span className="count-badge">{residueCount}</span>}
          </button>
          <button
            type="button"
            className="nav-item"
            onClick={() => setShowAutoremove(true)}
          >
            <Layers3 size={17} />
            <span>Abhängigkeiten</span>
            {autoremoveCount > 0 && <span className="count-badge">{autoremoveCount}</span>}
          </button>
        </div>

        <div className="sidebar-footer">
          <div className="theme-switcher" role="group" aria-label="Farbschema wählen">
            <button
              type="button"
              className={themeMode === 'dark' ? 'theme-btn active' : 'theme-btn'}
              aria-pressed={themeMode === 'dark'}
              aria-label="Dunkel"
              onClick={() => setThemeMode('dark')}
            >
              <Moon size={13} />
              <span>Dunkel</span>
            </button>
            <button
              type="button"
              className={themeMode === 'light' ? 'theme-btn active' : 'theme-btn'}
              aria-pressed={themeMode === 'light'}
              aria-label="Hell"
              onClick={() => setThemeMode('light')}
            >
              <Sun size={13} />
              <span>Hell</span>
            </button>
            <button
              type="button"
              className={themeMode === 'system' ? 'theme-btn active' : 'theme-btn'}
              aria-pressed={themeMode === 'system'}
              aria-label="System"
              onClick={() => setThemeMode('system')}
            >
              <Monitor size={13} />
              <span>System</span>
            </button>
          </div>

          <div className="system-chip">
            <span className="status-dot" />
            <div>
              <strong>{systemInfo?.osName ?? 'Linux Mint'}</strong>
              <span>
                {systemInfo?.desktop ?? 'Desktop'} · {formatBytes(stats.size)}
              </span>
            </div>
          </div>
        </div>
      </aside>

      <div className={inspectedPackage && activeNav !== 'cleanup' ? 'main-column has-inspector' : 'main-column'}>
        <main className={selectedPackages.length > 0 && activeNav !== 'cleanup' ? 'workspace has-dock' : 'workspace'}>
          {archiveError && (
            <div className="error-banner archive-error" role="alert">
              <strong>Archiv konnte nicht übernommen werden</strong>
              <span>{archiveError}</span>
              <button type="button" className="button button-secondary" onClick={() => setArchiveError('')}>
                OK
              </button>
            </div>
          )}

          {activeNav === 'cleanup' ? (
            <CleanupView
              key={cleanupReloadKey}
              onOpenAutoremove={() => setShowAutoremove(true)}
              onOpenResidues={() => setShowResidues(true)}
              onOpenRepositories={() => setShowRepositories(true)}
              onDataChanged={() => void loadData(true)}
            />
          ) : (
            <section className="package-panel">
              <div className="workspace-header">
                <div>
                  <h2>{activeNav === 'apps' ? 'Anwendungen' : 'Installierte Pakete'}</h2>
                  <p>
                    {data ? `${formatTime(data.scannedAt)} Uhr gescannt` : 'System wird gescannt …'}
                    {data &&
                      ` · ${sortedPackages.length.toLocaleString('de-DE')} ${
                        sortedPackages.length === 1 ? 'Paket' : 'Pakete'
                      }`}
                    {stats.protected > 0 && ` · ${stats.protected} geschützt`}
                  </p>
                </div>

                <div className="workspace-header-actions">
                  <div className="safe-label">
                    <ShieldCheck size={15} />
                    <span>Schutz aktiv</span>
                  </div>
                  <button
                    className="button button-secondary refresh-button"
                    type="button"
                    onClick={() => void loadData(true)}
                    disabled={loading || refreshing}
                  >
                    <RefreshCw size={16} className={refreshing ? 'spin' : ''} />
                    {refreshing ? 'Aktualisiere …' : 'Neu laden'}
                  </button>
                </div>
              </div>

              <div className="toolbar">
                <label className="search-field">
                  <Search size={18} />
                  <input
                    ref={searchInputRef}
                    type="search"
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder="Name, Beschreibung oder Version suchen …"
                    aria-label="Pakete suchen"
                  />
                  {query ? (
                    <button
                      type="button"
                      className="icon-button"
                      onClick={() => setQuery('')}
                      aria-label="Suche leeren"
                    >
                      ×
                    </button>
                  ) : (
                    <kbd className="shortcut-hint" aria-hidden="true">
                      /
                    </kbd>
                  )}
                </label>

                <div className="filter-group" aria-label="Paketart filtern">
                  <FilterButton
                    active={kindFilter === 'all'}
                    onClick={() => selectKindFilter('all')}
                    icon={<Boxes size={15} />}
                    label="Alle"
                  />
                  <FilterButton
                    active={kindFilter === 'application'}
                    onClick={() => selectKindFilter('application')}
                    icon={<AppWindow size={15} />}
                    label="Apps"
                  />
                  <FilterButton
                    active={kindFilter === 'library'}
                    onClick={() => selectKindFilter('library')}
                    icon={<LibraryBig size={15} />}
                    label="Bibliotheken"
                  />
                  <FilterButton
                    active={kindFilter === 'system'}
                    onClick={() => selectKindFilter('system')}
                    icon={<Cpu size={15} />}
                    label="System"
                  />
                  <FilterButton
                    active={standardOnly}
                    onClick={() => setStandardOnly((value) => !value)}
                    icon={<Leaf size={15} />}
                    label="Mint-Standard"
                  />
                </div>
              </div>

              <div className="secondary-toolbar">
                <div className="source-tabs" role="tablist" aria-label="Paketquelle">
                  {(['all', 'apt', 'flatpak', 'snap'] as const).map((source) => {
                    if (source !== 'all' && data && !data.availableSources[source]) return null
                    return (
                      <button
                        key={source}
                        type="button"
                        role="tab"
                        aria-selected={sourceFilter === source}
                        className={sourceFilter === source ? 'source-tab active' : 'source-tab'}
                        onClick={() => setSourceFilter(source)}
                      >
                        {source === 'all' ? 'Alle Quellen' : sourceLabels[source]}
                        <span>{sourceCounts[source]}</span>
                      </button>
                    )
                  })}
                </div>

                <label className="install-filter">
                  <Layers3 size={15} />
                  <select
                    value={installFilter}
                    onChange={(event) => setInstallFilter(event.target.value as InstallFilter)}
                    aria-label="Installationsstatus filtern"
                  >
                    <option value="all">Jeder Installationsstatus</option>
                    <option value="manual">Manuell installiert</option>
                    <option value="auto">Automatische Abhängigkeit</option>
                  </select>
                </label>
              </div>

              {error && (
                <div className="error-banner" role="alert">
                  <strong>Paketliste konnte nicht geladen werden</strong>
                  <span>{error}</span>
                  <button type="button" className="button button-secondary" onClick={() => void loadData(true)}>
                    Erneut versuchen
                  </button>
                </div>
              )}

              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th className="selection-column">
                        <SelectAllCheckbox
                          checked={allVisibleSelected}
                          indeterminate={someVisibleSelected && !allVisibleSelected}
                          onChange={toggleVisibleSelection}
                          disabled={visibleSelectablePackages.length === 0}
                        />
                      </th>
                      <SortHeader label="Paket" column="name" sortBy={sortBy} sortDir={sortDir} onSort={toggleSort} className="col-name" />
                      <SortHeader label="Quelle" column="source" sortBy={sortBy} sortDir={sortDir} onSort={toggleSort} className="col-source" />
                      <SortHeader label="Art" column="kind" sortBy={sortBy} sortDir={sortDir} onSort={toggleSort} className="col-kind" />
                      <th className="col-version">Version</th>
                      <SortHeader label="Größe" column="size" sortBy={sortBy} sortDir={sortDir} onSort={toggleSort} className="col-size" />
                      <th className="col-status">Status</th>
                      <th className="col-action">
                        <span className="sr-only">Aktionen</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {loading
                      ? Array.from({ length: 8 }, (_, index) => <SkeletonRow key={index} />)
                      : visiblePackages.map((pkg) => (
                          <PackageRow
                            key={pkg.id}
                            pkg={pkg}
                            maxSizeBytes={maxSizeBytes}
                            selected={selectedPackageIds.has(pkg.id)}
                            inspected={inspectedPackageId === pkg.id}
                            onInspect={() =>
                              setInspectedPackageId((current) => (current === pkg.id ? null : pkg.id))
                            }
                            onToggle={() => togglePackageSelection(pkg)}
                            onUninstall={() => setUninstallPackages([pkg])}
                          />
                        ))}
                  </tbody>
                </table>

                {loading && (
                  <div className="sr-only" role="status">
                    Installierte Pakete werden gelesen
                  </div>
                )}

                {!loading && !error && visiblePackages.length === 0 && (
                  <div className="table-state empty">
                    <Search size={30} />
                    <strong>Keine passenden Pakete gefunden</strong>
                    <span>Passe Suche oder Filter an.</span>
                  </div>
                )}
              </div>

              <div className="pagination">
                <span>
                  {sortedPackages.length === 0
                    ? '0 Pakete'
                    : `${(page - 1) * pageSize + 1}–${Math.min(page * pageSize, sortedPackages.length)} von ${sortedPackages.length.toLocaleString('de-DE')}`}
                </span>
                <div>
                  <button
                    type="button"
                    className="icon-button pagination-button"
                    onClick={() => setPage((current) => Math.max(1, current - 1))}
                    disabled={page <= 1}
                    aria-label="Vorherige Seite"
                  >
                    <ChevronLeft size={18} />
                  </button>
                  <span>
                    Seite {page} / {pageCount}
                  </span>
                  <button
                    type="button"
                    className="icon-button pagination-button"
                    onClick={() => setPage((current) => Math.min(pageCount, current + 1))}
                    disabled={page >= pageCount}
                    aria-label="Nächste Seite"
                  >
                    <ChevronRight size={18} />
                  </button>
                </div>
              </div>
            </section>
          )}

          <footer className="footer">
            <ShieldCheck size={15} />
            <span>Deep Uninstaller fragt nie pauschal nach Root. Nur der bestätigte Löschvorgang wird erhöht.</span>
          </footer>
        </main>

        {inspectedPackage && activeNav !== 'cleanup' && (
          <PackageInspector
            pkg={inspectedPackage}
            onClose={() => setInspectedPackageId(null)}
            onUninstall={(pkg) => setUninstallPackages([pkg])}
          />
        )}
      </div>

      {selectedPackages.length > 0 && activeNav !== 'cleanup' && (
        <div
          className={
            inspectedPackage
              ? 'floating-selection-dock with-inspector'
              : 'floating-selection-dock'
          }
          role="status"
          aria-live="polite"
        >
          <div className="dock-summary">
            <span className="dock-pill">{selectedPackages.length}</span>
            <div>
              <strong>{selectedPackages.length === 1 ? 'Paket ausgewählt' : 'Pakete ausgewählt'}</strong>
              <span>{formatBytes(selectedSize)} · maximal 25 Pakete</span>
            </div>
          </div>
          {selectionError && (
            <span className="selection-error" role="alert">
              {selectionError}
            </span>
          )}
          <div className="selection-actions">
            <button type="button" className="text-button" onClick={clearSelection}>
              Auswahl aufheben
            </button>
            <button
              type="button"
              className="button button-danger"
              onClick={() => setUninstallPackages(selectedPackages)}
            >
              <Trash2 size={16} />
              Auswahl tief deinstallieren
            </button>
          </div>
        </div>
      )}

      {uninstallPackages && (
        <UninstallDialog
          key={uninstallPackages.map((pkg) => pkg.id).join('|')}
          packages={uninstallPackages}
          onClose={() => setUninstallPackages(null)}
          onComplete={handleUninstallComplete}
        />
      )}

      {showRepositories && (
        <RepositoryDialog
          onClose={() => setShowRepositories(false)}
          onRemoved={() => void loadData(true)}
        />
      )}

      {showResidues && (
        <ResidueDialog
          onClose={() => setShowResidues(false)}
          onRemoved={() => void loadData(true)}
        />
      )}

      {showAutoremove && (
        <AutoremoveDialog
          onClose={() => setShowAutoremove(false)}
          onRemoved={() => void loadData(true)}
        />
      )}

      {showLocalInstall && localArchivePath && (
        <LocalInstallDialog
          key={localArchivePath}
          archivePath={localArchivePath}
          onClose={() => setShowLocalInstall(false)}
          onInstalled={() => {
            setShowLocalInstall(false)
            void loadData(true)
          }}
        />
      )}

      {showLocalApps && (
        <LocalAppsDialog
          onClose={() => setShowLocalApps(false)}
          onChanged={() => void loadData(true)}
        />
      )}

      {dragActive && (
        <div className="drop-overlay" role="presentation">
          <div className="drop-card">
            <PackagePlus size={34} />
            <strong>Archiv hier ablegen</strong>
            <span>Fertige portable Apps (.tar.gz, .tar.xz, .tar.zst) werden vor der Installation geprüft.</span>
          </div>
        </div>
      )}
    </div>
  )
}

function SortHeader({
  label,
  column,
  sortBy,
  sortDir,
  onSort,
  className
}: {
  label: string
  column: SortKey
  sortBy: SortKey
  sortDir: SortDir
  onSort: (key: SortKey) => void
  className?: string
}) {
  const active = sortBy === column
  const Icon = active ? (sortDir === 'asc' ? ArrowUp : ArrowDown) : ArrowUpDown
  return (
    <th
      className={className}
      aria-sort={active ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}
    >
      <button
        type="button"
        className={active ? 'sort-button active' : 'sort-button'}
        onClick={() => onSort(column)}
      >
        <span>{label}</span>
        <Icon size={13} />
      </button>
    </th>
  )
}

function FilterButton({
  active,
  onClick,
  icon,
  label
}: {
  active: boolean
  onClick: () => void
  icon: React.ReactNode
  label: string
}) {
  return (
    <button type="button" className={active ? 'filter-button active' : 'filter-button'} onClick={onClick}>
      {icon}
      {label}
    </button>
  )
}

function SelectAllCheckbox({
  checked,
  indeterminate,
  onChange,
  disabled = false
}: {
  checked: boolean
  indeterminate: boolean
  onChange: () => void
  disabled?: boolean
}) {
  return (
    <input
      type="checkbox"
      className="package-select"
      checked={checked}
      ref={(element) => {
        if (element) element.indeterminate = indeterminate
      }}
      onChange={onChange}
      disabled={disabled}
      aria-label="Alle sichtbaren Pakete auswählen"
    />
  )
}

function SkeletonRow() {
  return (
    <tr className="skeleton-row" aria-hidden="true">
      <td className="selection-cell">
        <span className="skeleton-box checkbox" />
      </td>
      <td>
        <div className="package-name-cell">
          <span className="skeleton-box icon" />
          <div className="package-copy">
            <span className="skeleton-line title" />
            <span className="skeleton-line sub" />
          </div>
        </div>
      </td>
      <td>
        <span className="skeleton-box badge" />
      </td>
      <td>
        <span className="skeleton-line short" />
      </td>
      <td>
        <span className="skeleton-line short" />
      </td>
      <td>
        <span className="skeleton-line short" />
      </td>
      <td>
        <span className="skeleton-box badge" />
      </td>
      <td className="action-cell">
        <span className="skeleton-box action" />
      </td>
    </tr>
  )
}

function PackageRow({
  pkg,
  maxSizeBytes,
  selected,
  inspected,
  onInspect,
  onToggle,
  onUninstall
}: {
  pkg: InstalledPackage
  maxSizeBytes: number
  selected: boolean
  inspected: boolean
  onInspect: () => void
  onToggle: () => void
  onUninstall: () => void
}) {
  const hasHomepage = /^https?:\/\//i.test(pkg.homepage)
  const sizeRatio = pkg.sizeBytes > 0 ? Math.max(4, Math.round((pkg.sizeBytes / maxSizeBytes) * 100)) : 0
  const sizeTone =
    pkg.sizeBytes >= 500 * 1024 * 1024
      ? 'heavy'
      : pkg.sizeBytes >= 100 * 1024 * 1024
        ? 'medium'
        : 'light'

  return (
    <tr
      className={[
        selected ? 'selected-row' : '',
        inspected ? 'inspected-row' : '',
        'clickable-row'
      ]
        .filter(Boolean)
        .join(' ')}
      onClick={onInspect}
    >
      <td className="selection-cell" onClick={(event) => event.stopPropagation()}>
        <input
          type="checkbox"
          className="package-select"
          checked={selected}
          onChange={onToggle}
          disabled={pkg.isProtected}
          aria-label={`${pkg.displayName} auswählen`}
        />
      </td>
      <td>
        <div className="package-name-cell">
          <PackageIcon pkg={pkg} size="md" />
          <div className="package-copy">
            <div className="package-title-line">
              <strong title={pkg.displayName}>{pkg.displayName}</strong>
              {pkg.isMintStandard && (
                <span className="mint-standard-badge">
                  <Leaf size={10} /> Mint-Standard
                </span>
              )}
              {hasHomepage && (
                <a
                  href={pkg.homepage}
                  target="_blank"
                  rel="noreferrer"
                  className="homepage-link"
                  title={pkg.homepage}
                  aria-label={`Homepage von ${pkg.displayName} öffnen`}
                  onClick={(event) => event.stopPropagation()}
                >
                  <ExternalLink size={13} />
                </a>
              )}
            </div>
            <span title={pkg.description}>{pkg.description}</span>
            <small>{pkg.name}{pkg.architecture !== '—' ? ` · ${pkg.architecture}` : ''}</small>
          </div>
        </div>
      </td>
      <td className="col-source">
        <span className={`source-badge ${pkg.source}`}>{sourceLabels[pkg.source]}</span>
      </td>
      <td className="col-kind">
        <span className={`kind-label ${pkg.kind}`}>{kindLabels[pkg.kind]}</span>
      </td>
      <td className="version-cell col-version" title={pkg.version}>
        {pkg.version}
      </td>
      <td className="size-cell col-size">
        <div className="size-cell-inner">
          <span>{formatBytes(pkg.sizeBytes)}</span>
          {sizeRatio > 0 && (
            <div className="size-bar-track" aria-hidden="true">
              <span className={`size-bar-fill ${sizeTone}`} style={{ width: `${sizeRatio}%` }} />
            </div>
          )}
        </div>
      </td>
      <td className="col-status">
        <div className="status-cell">
          {pkg.isProtected ? (
            <span className="status-badge protected">
              <LockKeyhole size={12} /> Geschützt
            </span>
          ) : pkg.isManual ? (
            <span className="status-badge manual">
              <Check size={12} /> Manuell
            </span>
          ) : (
            <span className="status-badge auto">Automatisch</span>
          )}
        </div>
      </td>
      <td className="action-cell col-action" onClick={(event) => event.stopPropagation()}>
        <button
          type="button"
          className="uninstall-button"
          onClick={onUninstall}
          disabled={pkg.isProtected}
          title={pkg.isProtected ? 'Systemkritisches Paket – geschützt' : `${pkg.displayName} tief deinstallieren`}
        >
          <Trash2 size={15} />
          <span>Deinstallieren</span>
        </button>
      </td>
    </tr>
  )
}
