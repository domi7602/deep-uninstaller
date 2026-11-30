import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AppWindow,
  Boxes,
  Check,
  ChevronLeft,
  ChevronRight,
  Cpu,
  FileClock,
  Globe,
  HardDrive,
  Layers3,
  Leaf,
  LibraryBig,
  LoaderCircle,
  LockKeyhole,
  Package,
  PackageOpen,
  PackagePlus,
  RefreshCw,
  Search,
  ShieldCheck,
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
import UninstallDialog from './components/UninstallDialog'
import RepositoryDialog from './components/RepositoryDialog'
import ResidueDialog from './components/ResidueDialog'
import LocalInstallDialog from './components/LocalInstallDialog'
import LocalAppsDialog from './components/LocalAppsDialog'

type SourceFilter = 'all' | PackageSource
type KindFilter = 'all' | PackageKind
type InstallFilter = 'all' | 'manual' | 'auto'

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

export default function App() {
  const [data, setData] = useState<PackageListResult | null>(null)
  const [systemInfo, setSystemInfo] = useState<SystemInfo | null>(null)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all')
  const [kindFilter, setKindFilter] = useState<KindFilter>('all')
  const [installFilter, setInstallFilter] = useState<InstallFilter>('all')
  const [standardOnly, setStandardOnly] = useState(false)
  const [page, setPage] = useState(1)
  const [selectedPackageIds, setSelectedPackageIds] = useState<Set<string>>(new Set())
  const [selectionError, setSelectionError] = useState('')
  const [uninstallPackages, setUninstallPackages] = useState<InstalledPackage[] | null>(null)
  const [showRepositories, setShowRepositories] = useState(false)
  const [showResidues, setShowResidues] = useState(false)
  const [residueCount, setResidueCount] = useState(0)
  const [localAppCount, setLocalAppCount] = useState(0)
  const [showLocalInstall, setShowLocalInstall] = useState(false)
  const [localArchivePath, setLocalArchivePath] = useState('')
  const [archiveError, setArchiveError] = useState('')
  const [showLocalApps, setShowLocalApps] = useState(false)
  const [dragActive, setDragActive] = useState(false)
  const dragDepth = useRef(0)
  const archiveInputRef = useRef<HTMLInputElement>(null)

  const loadData = useCallback(async (showRefreshState = false) => {
    if (showRefreshState) setRefreshing(true)
    else setLoading(true)
    setError('')

    try {
      if (!window.packageUninstaller) throw new Error('Die Desktop-Schnittstelle ist nicht verfügbar.')
      const [packageData, info, residueData, localApps] = await Promise.all([
        window.packageUninstaller.listPackages(),
        window.packageUninstaller.getSystemInfo(),
        window.packageUninstaller.listConfigResidues().catch(() => null),
        window.packageUninstaller.listLocalApps().catch(() => null)
      ])
      setData(packageData)
      setSelectedPackageIds(new Set())
      setSelectionError('')
      setSystemInfo(info)
      if (residueData) setResidueCount(residueData.residues.length)
      if (localApps) setLocalAppCount(localApps.apps.length)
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
  }, [query, sourceFilter, kindFilter, installFilter, standardOnly])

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

  const pageCount = Math.max(1, Math.ceil(filteredPackages.length / pageSize))
  const visiblePackages = filteredPackages.slice((page - 1) * pageSize, page * pageSize)
  const visibleSelectablePackages = useMemo(
    () => visiblePackages.filter((pkg) => !pkg.isProtected),
    [visiblePackages]
  )
  const selectedPackages = useMemo(
    () => data?.packages.filter((pkg) => selectedPackageIds.has(pkg.id)) ?? [],
    [data, selectedPackageIds]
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
      setSelectionError('Maximal 25 Pakete können gleichzeitig deinstalliert werden. Es wurden nur die ersten passenden Pakete ausgewählt.')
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
    clearSelection()
    void loadData(true)
  }

  const openArchive = (archivePath: string) => {
    if (!/\.(tar\.gz|tgz)$/i.test(archivePath)) {
      setArchiveError('Bitte wähle ein tar.gz- oder tgz-Archiv.')
      return
    }
    setArchiveError('')
    setLocalArchivePath(archivePath)
    setShowLocalInstall(true)
  }

  const handleArchiveFiles = (files: File[]) => {
    if (files.length !== 1) {
      setArchiveError('Bitte ziehe genau ein tar.gz-Archiv in das Fenster.')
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
        accept=".tar.gz,.tgz,application/gzip"
        hidden
        aria-label="tar.gz-Archiv auswählen"
        onChange={(event) => {
          const files = Array.from(event.target.files ?? [])
          event.target.value = ''
          handleArchiveFiles(files)
        }}
      />
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark" aria-hidden="true">
            <ShieldCheck size={27} strokeWidth={1.8} />
          </div>
          <div>
            <h1>Deep Uninstaller</h1>
            <p>Pakete entfernen. System sauber halten.</p>
          </div>
        </div>

        <div className="system-chip">
          <span className="status-dot" />
          <div>
            <strong>{systemInfo?.osName ?? 'Linux Mint'}</strong>
            <span>{systemInfo?.desktop ?? 'Desktop wird erkannt …'}</span>
          </div>
        </div>
      </header>

      <main className="content">
        <section className="hero">
          <div>
            <span className="eyebrow">SYSTEMWERKZEUG</span>
            <h2>Alles installierte. Alles unter Kontrolle.</h2>
            <p>
              Durchsuche deine Pakete und entferne Anwendungen samt Konfiguration und
              nicht mehr benötigten Abhängigkeiten.
            </p>
          </div>
          <div className="hero-actions">
            <button
              className="button button-secondary"
              type="button"
              onClick={() => archiveInputRef.current?.click()}
            >
              <PackagePlus size={17} />
              Lokal installieren
            </button>
            <button
              className="button button-secondary"
              type="button"
              onClick={() => setShowLocalApps(true)}
            >
              <PackageOpen size={17} />
              Lokale Apps
              {localAppCount > 0 && <span className="count-badge">{localAppCount}</span>}
            </button>
            <button
              className="button button-secondary"
              type="button"
              onClick={() => setShowResidues(true)}
            >
              <FileClock size={17} />
              Konfigurationsreste
              {residueCount > 0 && <span className="count-badge">{residueCount}</span>}
            </button>
            <button
              className="button button-secondary"
              type="button"
              onClick={() => setShowRepositories(true)}
            >
              <Globe size={17} />
              Paketquellen
            </button>
            <button
              className="button button-secondary refresh-button"
              type="button"
              onClick={() => void loadData(true)}
              disabled={loading || refreshing}
            >
              <RefreshCw size={17} className={refreshing ? 'spin' : ''} />
              {refreshing ? 'Aktualisiere …' : 'Neu laden'}
            </button>
          </div>
        </section>

        {archiveError && (
          <div className="error-banner archive-error" role="alert">
            <strong>Archiv konnte nicht übernommen werden</strong>
            <span>{archiveError}</span>
            <button type="button" className="button button-secondary" onClick={() => setArchiveError('')}>OK</button>
          </div>
        )}

        <section className="stats-grid" aria-label="Systemübersicht">
          <StatCard icon={<Package size={20} />} label="Installierte Pakete" value={stats.total.toLocaleString('de-DE')} tone="green" />
          <StatCard icon={<AppWindow size={20} />} label="Anwendungen" value={stats.applications.toLocaleString('de-DE')} tone="blue" />
          <StatCard icon={<LockKeyhole size={20} />} label="Geschützte Pakete" value={stats.protected.toLocaleString('de-DE')} tone="amber" />
          <StatCard icon={<HardDrive size={20} />} label="Installierter Umfang" value={formatBytes(stats.size)} tone="violet" />
        </section>

        <section className="package-panel">
          <div className="panel-heading">
            <div>
              <h3>Installierte Pakete</h3>
              <p>
                {data ? `${formatTime(data.scannedAt)} Uhr gescannt` : 'System wird gescannt …'}
                {filteredPackages.length !== stats.total && ` · ${filteredPackages.length.toLocaleString('de-DE')} Treffer`}
              </p>
            </div>
            <div className="safe-label">
              <ShieldCheck size={16} />
              Schutz vor Systempaketen aktiv
            </div>
          </div>

          <div className="toolbar">
            <label className="search-field">
              <Search size={18} />
              <input
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Name, Beschreibung oder Version suchen …"
                aria-label="Pakete suchen"
              />
              {query && (
                <button type="button" className="icon-button" onClick={() => setQuery('')} aria-label="Suche leeren">
                  ×
                </button>
              )}
            </label>

            <div className="filter-group" aria-label="Paketart filtern">
              <FilterButton active={kindFilter === 'all'} onClick={() => setKindFilter('all')} icon={<Boxes size={15} />} label="Alle" />
              <FilterButton active={kindFilter === 'application'} onClick={() => setKindFilter('application')} icon={<AppWindow size={15} />} label="Apps" />
              <FilterButton active={kindFilter === 'library'} onClick={() => setKindFilter('library')} icon={<LibraryBig size={15} />} label="Bibliotheken" />
              <FilterButton active={kindFilter === 'system'} onClick={() => setKindFilter('system')} icon={<Cpu size={15} />} label="System" />
              <FilterButton active={standardOnly} onClick={() => setStandardOnly((value) => !value)} icon={<Leaf size={15} />} label="Mint-Standard" />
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
              <select value={installFilter} onChange={(event) => setInstallFilter(event.target.value as InstallFilter)}>
                <option value="all">Jeder Installationsstatus</option>
                <option value="manual">Manuell installiert</option>
                <option value="auto">Automatische Abhängigkeit</option>
              </select>
            </label>
          </div>

          {selectedPackages.length > 0 && (
            <div className="selection-bar" role="status" aria-live="polite">
              <div className="selection-summary">
                <strong>{selectedPackages.length} {selectedPackages.length === 1 ? 'Paket ausgewählt' : 'Pakete ausgewählt'}</strong>
                <span>{formatBytes(selectedSize)} · maximal 25 Pakete</span>
              </div>
              {selectionError && <span className="selection-error" role="alert">{selectionError}</span>}
              <div className="selection-actions">
                <button type="button" className="text-button" onClick={clearSelection}>Auswahl aufheben</button>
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

          {error && (
            <div className="error-banner" role="alert">
              <strong>Paketliste konnte nicht geladen werden</strong>
              <span>{error}</span>
              <button type="button" className="button button-secondary" onClick={() => void loadData()}>Erneut versuchen</button>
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
                  <th>Paket</th>
                  <th>Quelle</th>
                  <th>Art</th>
                  <th>Version</th>
                  <th>Größe</th>
                  <th>Status</th>
                  <th><span className="sr-only">Aktionen</span></th>
                </tr>
              </thead>
              <tbody>
                {visiblePackages.map((pkg) => (
                  <PackageRow
                    key={pkg.id}
                    pkg={pkg}
                    selected={selectedPackageIds.has(pkg.id)}
                    onToggle={() => togglePackageSelection(pkg)}
                    onUninstall={() => setUninstallPackages([pkg])}
                  />
                ))}
              </tbody>
            </table>

            {loading && (
              <div className="table-state">
                <LoaderCircle className="spin" size={28} />
                <strong>Installierte Pakete werden gelesen</strong>
                <span>APT, Flatpak und Snap werden geprüft …</span>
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
              {filteredPackages.length === 0
                ? '0 Pakete'
                : `${(page - 1) * pageSize + 1}–${Math.min(page * pageSize, filteredPackages.length)} von ${filteredPackages.length.toLocaleString('de-DE')}`}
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
              <span>Seite {page} / {pageCount}</span>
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

        <footer className="footer">
          <ShieldCheck size={15} />
          <span>Deep Uninstaller fragt nie pauschal nach Root. Nur der bestätigte Löschvorgang wird erhöht.</span>
        </footer>
      </main>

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
            <strong>tar.gz hier ablegen</strong>
            <span>Fertige portable Apps werden vor der Installation geprüft.</span>
          </div>
        </div>
      )}
    </div>
  )
}

function StatCard({
  icon,
  label,
  value,
  tone
}: {
  icon: React.ReactNode
  label: string
  value: string
  tone: 'green' | 'blue' | 'amber' | 'violet'
}) {
  return (
    <article className="stat-card">
      <div className={`stat-icon ${tone}`}>{icon}</div>
      <div>
        <span>{label}</span>
        <strong>{value}</strong>
      </div>
    </article>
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

function PackageRow({
  pkg,
  selected,
  onToggle,
  onUninstall
}: {
  pkg: InstalledPackage
  selected: boolean
  onToggle: () => void
  onUninstall: () => void
}) {
  return (
    <tr className={selected ? 'selected-row' : ''}>
      <td className="selection-cell">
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
          <div className={`package-icon ${pkg.kind}`}>
            {pkg.kind === 'application' ? <AppWindow size={18} /> : pkg.kind === 'library' ? <LibraryBig size={18} /> : <Package size={18} />}
          </div>
          <div className="package-copy">
            <div className="package-title-line">
              <strong title={pkg.displayName}>{pkg.displayName}</strong>
              {pkg.isMintStandard && (
                <span className="mint-standard-badge"><Leaf size={10} /> Mint-Standard</span>
              )}
            </div>
            <span title={pkg.description}>{pkg.description}</span>
            <small>{pkg.name}{pkg.architecture !== '—' ? ` · ${pkg.architecture}` : ''}</small>
          </div>
        </div>
      </td>
      <td><span className={`source-badge ${pkg.source}`}>{sourceLabels[pkg.source]}</span></td>
      <td><span className={`kind-label ${pkg.kind}`}>{kindLabels[pkg.kind]}</span></td>
      <td className="version-cell">{pkg.version}</td>
      <td className="size-cell">{formatBytes(pkg.sizeBytes)}</td>
      <td>
        <div className="status-cell">
          {pkg.isProtected ? (
            <span className="status-badge protected"><LockKeyhole size={12} /> Geschützt</span>
          ) : pkg.isManual ? (
            <span className="status-badge manual"><Check size={12} /> Manuell</span>
          ) : (
            <span className="status-badge auto">Automatisch</span>
          )}
        </div>
      </td>
      <td className="action-cell">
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
