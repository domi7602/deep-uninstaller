import { useEffect, useState } from 'react'
import {
  Calendar,
  CheckCircle2,
  Database,
  ExternalLink,
  FileClock,
  Folder,
  HardDrive,
  Info,
  Leaf,
  LockKeyhole,
  Trash2,
  X
} from 'lucide-react'
import type { InstalledPackage, LeftoverCandidate } from '@shared/types'
import { formatBytes } from '../format'
import PackageIcon from './PackageIcon'

const sourceLabels = {
  apt: 'APT',
  flatpak: 'Flatpak',
  snap: 'Snap'
}

const kindLabels = {
  application: 'Anwendung',
  library: 'Bibliothek',
  system: 'System'
}

const leftoverLabels = {
  config: 'Konfiguration',
  data: 'Benutzerdaten',
  cache: 'Cache'
}

export default function PackageInspector({
  pkg,
  onClose,
  onUninstall
}: {
  pkg: InstalledPackage
  onClose: () => void
  onUninstall: (pkg: InstalledPackage) => void
}) {
  const [leftovers, setLeftovers] = useState<LeftoverCandidate[]>([])
  const [loadingLeftovers, setLoadingLeftovers] = useState(false)
  const hasHomepage = /^https?:\/\//i.test(pkg.homepage)

  useEffect(() => {
    let active = true
    setLoadingLeftovers(true)
    setLeftovers([])
    void window.packageUninstaller
      .inspectPackageLeftovers(pkg.id)
      .then((items) => {
        if (active) setLeftovers(items)
      })
      .catch(() => {
        if (active) setLeftovers([])
      })
      .finally(() => {
        if (active) setLoadingLeftovers(false)
      })
    return () => {
      active = false
    }
  }, [pkg.id])

  const leftoverTotal = leftovers.reduce((sum, item) => sum + item.sizeBytes, 0)
  const formattedInstallDate = pkg.installedAt
    ? new Date(pkg.installedAt).toLocaleDateString('de-DE', {
        day: '2-digit',
        month: '2-digit',
        year: 'numeric'
      })
    : '—'

  return (
    <aside className="inspector-drawer" aria-label="Paketdetails">
      <header className="inspector-header">
        <div className="inspector-identity">
          <PackageIcon pkg={pkg} size="lg" />
          <div className="inspector-title">
            <h2 title={pkg.displayName}>{pkg.displayName}</h2>
            <code title={pkg.name}>{pkg.name}</code>
          </div>
        </div>
        <button
          type="button"
          className="icon-button"
          onClick={onClose}
          aria-label="Details schließen"
        >
          <X size={18} />
        </button>
      </header>

      <div className="inspector-body">
        <div className="inspector-badges">
          <span className={`source-badge ${pkg.source}`}>{sourceLabels[pkg.source]}</span>
          <span className={`kind-badge ${pkg.kind}`}>{kindLabels[pkg.kind]}</span>
          {pkg.isMintStandard && (
            <span className="mint-standard-badge">
              <Leaf size={11} /> Mint-Standard
            </span>
          )}
          {pkg.isProtected ? (
            <span className="status-badge protected">
              <LockKeyhole size={12} /> Geschützt
            </span>
          ) : (
            <span className={`status-badge ${pkg.isManual ? 'manual' : 'auto'}`}>
              {pkg.isManual ? 'Manuell' : 'Automatisch'}
            </span>
          )}
        </div>

        <p className="inspector-description">{pkg.description}</p>

        <div className="inspector-meta-grid">
          <div className="meta-item">
            <span>Version</span>
            <strong title={pkg.version}>{pkg.version}</strong>
          </div>
          <div className="meta-item">
            <span>Größe</span>
            <strong>{formatBytes(pkg.sizeBytes)}</strong>
          </div>
          <div className="meta-item">
            <span>Architektur</span>
            <strong>{pkg.architecture}</strong>
          </div>
          <div className="meta-item">
            <span>Bereich</span>
            <strong title={pkg.section}>{pkg.section}</strong>
          </div>
          <div className="meta-item">
            <span>
              <Calendar size={12} /> Aktualisiert
            </span>
            <strong>{formattedInstallDate}</strong>
          </div>
          <div className="meta-item">
            <span>Homepage</span>
            {hasHomepage ? (
              <a
                href={pkg.homepage}
                target="_blank"
                rel="noreferrer"
                className="inspector-link"
                title={pkg.homepage}
              >
                Website öffnen <ExternalLink size={12} />
              </a>
            ) : (
              <strong>—</strong>
            )}
          </div>
        </div>

        <section className="inspector-section">
          <div className="inspector-section-head">
            <h3>
              <Folder size={15} /> Benutzerdaten im Home-Verzeichnis
            </h3>
            {leftoverTotal > 0 && <span>{formatBytes(leftoverTotal)}</span>}
          </div>

          {loadingLeftovers ? (
            <div className="inspector-skeletons" aria-hidden="true">
              <div className="skeleton-line wide" />
              <div className="skeleton-line" />
            </div>
          ) : leftovers.length === 0 ? (
            <div className="inspector-empty">
              <CheckCircle2 size={15} />
              <span>Keine erkannten Benutzerdatenordner gefunden.</span>
            </div>
          ) : (
            <ul className="inspector-leftover-list">
              {leftovers.map((item) => {
                const Icon =
                  item.kind === 'config' ? FileClock : item.kind === 'cache' ? Database : HardDrive
                return (
                  <li key={item.id}>
                    <span className={`leftover-icon ${item.kind}`}>
                      <Icon size={14} />
                    </span>
                    <div>
                      <strong title={item.path}>{item.label}</strong>
                      <small>
                        {leftoverLabels[item.kind]} · {formatBytes(item.sizeBytes)}
                      </small>
                    </div>
                  </li>
                )
              })}
            </ul>
          )}
        </section>
      </div>

      <footer className="inspector-footer">
        {pkg.isProtected ? (
          <div className="inspector-protected-note">
            <Info size={16} />
            <span>Systemkritisches Paket – vor Entfernung geschützt.</span>
          </div>
        ) : (
          <button
            type="button"
            className="button button-danger inspector-uninstall-btn"
            onClick={() => onUninstall(pkg)}
          >
            <Trash2 size={16} />
            Paket tief deinstallieren
          </button>
        )}
      </footer>
    </aside>
  )
}
