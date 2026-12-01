import { useCallback, useEffect, useState } from 'react'
import {
  CheckCircle2,
  CircleAlert,
  FileClock,
  Globe,
  HardDrive,
  Layers3,
  LoaderCircle,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Trash2
} from 'lucide-react'
import type {
  AptCacheInfo,
  AutoremoveScanResult,
  RepositoryScanResult,
  ResidueScanResult
} from '@shared/types'
import { formatBytes } from '../format'

export default function CleanupView({
  onOpenAutoremove,
  onOpenResidues,
  onOpenRepositories,
  onDataChanged
}: {
  onOpenAutoremove: () => void
  onOpenResidues: () => void
  onOpenRepositories: () => void
  onDataChanged: () => void
}) {
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState('')
  const [autoremove, setAutoremove] = useState<AutoremoveScanResult | null>(null)
  const [residues, setResidues] = useState<ResidueScanResult | null>(null)
  const [repos, setRepos] = useState<RepositoryScanResult | null>(null)
  const [aptCache, setAptCache] = useState<AptCacheInfo>({ fileCount: 0, sizeBytes: 0 })
  const [confirmCacheClean, setConfirmCacheClean] = useState(false)
  const [cleaningCache, setCleaningCache] = useState(false)
  const [cacheMessage, setCacheMessage] = useState('')

  const loadCleanup = useCallback(async (force = false) => {
    if (force) setRefreshing(true)
    else setLoading(true)
    setError('')
    try {
      const [autoData, residueData, repoData, cacheData] = await Promise.all([
        window.packageUninstaller.listAutoremove(force),
        window.packageUninstaller.listConfigResidues(),
        window.packageUninstaller.listRepositories(),
        window.packageUninstaller.getAptCacheInfo()
      ])
      setAutoremove(autoData)
      setResidues(residueData)
      setRepos(repoData)
      setAptCache(cacheData)
    } catch (loadError) {
      setError((loadError as Error).message)
    } finally {
      setLoading(false)
      setRefreshing(false)
    }
  }, [])

  useEffect(() => {
    void loadCleanup(false)
  }, [loadCleanup])

  const handleCleanCache = async () => {
    setCleaningCache(true)
    setError('')
    setCacheMessage('')
    try {
      const freed = aptCache.sizeBytes
      await window.packageUninstaller.cleanAptCache()
      setConfirmCacheClean(false)
      setCacheMessage(
        freed > 0
          ? `APT-Download-Cache geleert (${formatBytes(freed)} freigegeben).`
          : 'APT-Download-Cache geleert.'
      )
      await loadCleanup(true)
      onDataChanged()
    } catch (cleanError) {
      setError((cleanError as Error).message)
    } finally {
      setCleaningCache(false)
    }
  }

  const residueBytes =
    residues?.residues.reduce((sum, item) => sum + item.sizeBytes, 0) ?? 0
  const unusedRepos =
    repos?.repositories.filter((repo) => repo.removable && repo.usedBy.length === 0) ?? []
  const totalReclaimable =
    (autoremove?.totalBytes ?? 0) + residueBytes + aptCache.sizeBytes

  return (
    <section className="cleanup-workspace" aria-label="System-Bereinigung">
      <div className="cleanup-banner">
        <div className="cleanup-banner-copy">
          <span className="eyebrow">SMART CLEANUP</span>
          <h2>System-Bereinigung</h2>
          <p>
            Prüfe verwaiste Abhängigkeiten, Konfigurationsreste, ungenutzte Paketquellen
            und den APT-Download-Cache an einem Ort.
          </p>
        </div>
        <div className="cleanup-banner-stats">
          <div>
            <span>Freigebbarer Speicher</span>
            <strong>{totalReclaimable > 0 ? formatBytes(totalReclaimable) : 'Sauber'}</strong>
          </div>
          <button
            type="button"
            className="button button-secondary"
            onClick={() => void loadCleanup(true)}
            disabled={loading || refreshing || cleaningCache}
          >
            <RefreshCw size={16} className={refreshing ? 'spin' : ''} />
            Erneut scannen
          </button>
        </div>
      </div>

      {error && (
        <div className="error-banner cleanup-alert" role="alert">
          <CircleAlert size={18} />
          <strong>Aktion nicht abgeschlossen</strong>
          <span>{error}</span>
          <button type="button" className="button button-secondary" onClick={() => setError('')}>
            OK
          </button>
        </div>
      )}

      {cacheMessage && (
        <div className="success-banner cleanup-alert" role="status">
          <CheckCircle2 size={18} />
          <span>{cacheMessage}</span>
        </div>
      )}

      <div className="cleanup-grid">
        <article className="cleanup-card">
          <div className="cleanup-card-head">
            <div className="stat-icon blue">
              <Layers3 size={20} />
            </div>
            <div>
              <h3>Verwaiste Abhängigkeiten</h3>
              <span>Automatisch installierte Pakete ohne Verwendung</span>
            </div>
            <strong className="cleanup-metric">
              {loading ? '…' : `${autoremove?.packages.length ?? 0}`}
            </strong>
          </div>
          <p className="cleanup-card-detail">
            {loading
              ? 'APT-Simulation läuft …'
              : (autoremove?.packages.length ?? 0) === 0
                ? 'Keine verwaisten Abhängigkeiten vorhanden.'
                : `${formatBytes(autoremove?.totalBytes ?? 0)} freigebbar · z. B. ${autoremove!.packages
                    .slice(0, 3)
                    .map((p) => p.name)
                    .join(', ')}`}
          </p>
          <div className="cleanup-card-actions">
            <span className="cleanup-safety-note">
              <ShieldCheck size={14} /> Mit Schutzprüfung
            </span>
            <button
              type="button"
              className="button button-secondary"
              onClick={onOpenAutoremove}
              disabled={loading}
            >
              Prüfen &amp; bereinigen
            </button>
          </div>
        </article>

        <article className="cleanup-card">
          <div className="cleanup-card-head">
            <div className="stat-icon amber">
              <FileClock size={20} />
            </div>
            <div>
              <h3>Konfigurationsreste (rc)</h3>
              <span>Deinstallierte Pakete mit verbliebenen Einträgen</span>
            </div>
            <strong className="cleanup-metric">
              {loading ? '…' : `${residues?.residues.length ?? 0}`}
            </strong>
          </div>
          <p className="cleanup-card-detail">
            {loading
              ? 'dpkg-Status wird geprüft …'
              : (residues?.residues.length ?? 0) === 0
                ? 'Keine Konfigurationsreste in der dpkg-Datenbank.'
                : `${residues!.residues.length} Pakete (${formatBytes(residueBytes)}) · Home-Daten bleiben unberührt.`}
          </p>
          <div className="cleanup-card-actions">
            <span className="cleanup-safety-note">
              <ShieldCheck size={14} /> Nur registrierte Paketdateien
            </span>
            <button
              type="button"
              className="button button-secondary"
              onClick={onOpenResidues}
              disabled={loading}
            >
              Reste verwalten
            </button>
          </div>
        </article>

        <article className="cleanup-card">
          <div className="cleanup-card-head">
            <div className="stat-icon green">
              <Globe size={20} />
            </div>
            <div>
              <h3>Drittanbieter-Paketquellen</h3>
              <span>Einträge außerhalb von Ubuntu und Linux Mint</span>
            </div>
            <strong className="cleanup-metric">
              {loading ? '…' : `${unusedRepos.length}`}
            </strong>
          </div>
          <p className="cleanup-card-detail">
            {loading
              ? 'sources.list.d wird analysiert …'
              : unusedRepos.length === 0
                ? `${repos?.repositories.length ?? 0} Drittanbieter-Quelle(n) aktiv genutzt; keine ungenutzt.`
                : `${unusedRepos.length} ungenutzte Quelle(n) entfernbar: ${unusedRepos
                    .slice(0, 2)
                    .map((r) => r.label)
                    .join(', ')}`}
          </p>
          <div className="cleanup-card-actions">
            <span className="cleanup-safety-note">
              <ShieldCheck size={14} /> Geteilte Schlüssel bleiben
            </span>
            <button
              type="button"
              className="button button-secondary"
              onClick={onOpenRepositories}
              disabled={loading}
            >
              Quellen prüfen
            </button>
          </div>
        </article>

        <article className="cleanup-card">
          <div className="cleanup-card-head">
            <div className="stat-icon violet">
              <HardDrive size={20} />
            </div>
            <div>
              <h3>APT-Download-Cache</h3>
              <span>Zwischengespeicherte .deb-Archive unter /var/cache/apt</span>
            </div>
            <strong className="cleanup-metric">
              {loading ? '…' : aptCache.sizeBytes > 0 ? formatBytes(aptCache.sizeBytes) : '0 B'}
            </strong>
          </div>
          <p className="cleanup-card-detail">
            {loading
              ? 'Cache-Größe wird ermittelt …'
              : aptCache.fileCount === 0
                ? 'Der systemweite APT-Download-Cache ist bereits leer.'
                : `${aptCache.fileCount} zwischengespeicherte .deb-Datei(en). Installierte Programme bleiben unverändert.`}
          </p>
          <div className="cleanup-card-actions">
            {confirmCacheClean ? (
              <div className="cache-confirm-inline">
                <button
                  type="button"
                  className="button button-secondary"
                  onClick={() => setConfirmCacheClean(false)}
                  disabled={cleaningCache}
                >
                  Abbrechen
                </button>
                <button
                  type="button"
                  className="button button-danger"
                  onClick={() => void handleCleanCache()}
                  disabled={cleaningCache}
                >
                  {cleaningCache ? (
                    <LoaderCircle size={15} className="spin" />
                  ) : (
                    <Trash2 size={15} />
                  )}
                  Jetzt leeren
                </button>
              </div>
            ) : (
              <>
                <span className="cleanup-safety-note">
                  <Sparkles size={14} /> Gefahrlos leerbar
                </span>
                <button
                  type="button"
                  className="button button-secondary"
                  onClick={() => setConfirmCacheClean(true)}
                  disabled={loading || aptCache.fileCount === 0}
                >
                  Cache leeren
                </button>
              </>
            )}
          </div>
        </article>
      </div>
    </section>
  )
}
