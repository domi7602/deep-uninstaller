import { useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  Database,
  FileClock,
  Folder,
  HardDrive,
  LoaderCircle,
  LockKeyhole,
  PackageCheck,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Trash2,
  X
} from 'lucide-react'
import type {
  InstalledPackage,
  LeftoverCandidate,
  UninstallPreview,
  UninstallProgress
} from '@shared/types'
import { formatBytes } from '../format'

type Phase = 'loading' | 'ready' | 'blocked' | 'running' | 'success' | 'error'

const leftoverLabels = {
  config: 'Konfiguration',
  data: 'Benutzerdaten',
  cache: 'Cache'
}

export default function UninstallDialog({
  pkg,
  onClose,
  onComplete
}: {
  pkg: InstalledPackage
  onClose: () => void
  onComplete: () => void
}) {
  const [phase, setPhase] = useState<Phase>('loading')
  const [preview, setPreview] = useState<UninstallPreview | null>(null)
  const [selectedLeftovers, setSelectedLeftovers] = useState<Set<string>>(new Set())
  const [cleanCache, setCleanCache] = useState(false)
  const [confirmed, setConfirmed] = useState(false)
  const [error, setError] = useState('')
  const [progress, setProgress] = useState<UninstallProgress | null>(null)
  const [showAllRemoved, setShowAllRemoved] = useState(false)

  useEffect(() => {
    let active = true
    void window.packageUninstaller
      .previewUninstall([pkg.id])
      .then((result) => {
        if (!active) return
        setPreview(result)
        setSelectedLeftovers(
          new Set(
            result.leftovers
              .filter((item) => item.kind !== 'data' || !item.shared)
              .map((item) => item.id)
          )
        )
        setPhase(result.blocked ? 'blocked' : 'ready')
      })
      .catch((previewError: Error) => {
        if (!active) return
        setError(previewError.message)
        setPhase('error')
      })
    return () => {
      active = false
    }
  }, [pkg.id])

  const selectedSize = useMemo(
    () => preview?.leftovers.filter((item) => selectedLeftovers.has(item.id)).reduce((sum, item) => sum + item.sizeBytes, 0) ?? 0,
    [preview, selectedLeftovers]
  )

  const visibleRemoved = showAllRemoved ? preview?.removedPackages ?? [] : preview?.removedPackages.slice(0, 8) ?? []
  const busy = phase === 'running'

  const toggleLeftover = (id: string) => {
    setSelectedLeftovers((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const startUninstall = async () => {
    if (!confirmed || !preview || preview.blocked) return
    setPhase('running')
    setError('')
    setProgress({
      state: 'running',
      step: 'Start',
      message: 'Deinstallation wird vorbereitet …',
      log: [],
      progress: 2
    })
    const unsubscribe = window.packageUninstaller.onUninstallProgress((event) => setProgress(event))
    try {
      const result = await window.packageUninstaller.executeUninstall({
        packageIds: [pkg.id],
        leftoverIds: [...selectedLeftovers],
        cleanCache
      })
      if (result.success) setPhase('success')
      else {
        setError(result.message)
        setPhase('error')
      }
    } catch (executeError) {
      setError((executeError as Error).message)
      setPhase('error')
    } finally {
      unsubscribe()
    }
  }

  return (
    <div className="modal-backdrop" role="presentation">
      <section className="modal uninstall-modal" role="dialog" aria-modal="true" aria-labelledby="uninstall-title">
        <header className="modal-header">
          <div className="modal-title-wrap">
            <div className={`modal-icon ${phase === 'error' || phase === 'blocked' ? 'danger' : phase === 'success' ? 'success' : ''}`}>
              {phase === 'success' ? <CheckCircle2 size={23} /> : phase === 'blocked' ? <LockKeyhole size={23} /> : phase === 'error' ? <CircleAlert size={23} /> : <Trash2 size={23} />}
            </div>
            <div>
              <span className="eyebrow">{phase === 'running' ? 'DEEPER UNINSTALL LÄUFT' : 'DEEPER UNINSTALL'}</span>
              <h2 id="uninstall-title">{pkg.displayName}</h2>
              <p>{pkg.name} · {pkg.version}</p>
            </div>
          </div>
          <button type="button" className="icon-button close-button" onClick={onClose} disabled={busy} aria-label="Dialog schließen">
            <X size={20} />
          </button>
        </header>

        <div className="modal-body">
          {phase === 'loading' && (
            <div className="dialog-state">
              <LoaderCircle className="spin" size={30} />
              <strong>Deinstallationsplan wird erstellt</strong>
              <span>Abhängigkeiten und Benutzerdaten werden geprüft …</span>
            </div>
          )}

          {phase === 'error' && !preview && (
            <div className="dialog-state danger-state">
              <CircleAlert size={36} />
              <strong>Vorschau konnte nicht erstellt werden</strong>
              <p>{error}</p>
              <button type="button" className="button button-secondary" onClick={onComplete}>
                Schließen und neu laden
              </button>
            </div>
          )}

          {phase === 'blocked' && (
            <div className="dialog-state danger-state">
              <ShieldAlert size={36} />
              <strong>Dieses Paket ist geschützt</strong>
              <p>Die App entfernt keine systemkritischen Pakete. Dadurch bleibt dein Linux-Mint-System startfähig.</p>
              <ul className="warning-list compact">
                {preview?.warnings.map((warning) => <li key={warning}>{warning}</li>)}
              </ul>
              <button type="button" className="button button-secondary" onClick={onClose}>Verstanden</button>
            </div>
          )}

          {(phase === 'ready' || phase === 'running' || phase === 'success' || phase === 'error') && preview && phase !== 'running' && phase !== 'success' && (
            <>
              <div className="target-summary">
                <div>
                  <span>Zu entfernendes Paket</span>
                  <strong>{pkg.displayName}</strong>
                  <small>{pkg.description}</small>
                </div>
                <div className="target-size">
                  <span>Paketgröße</span>
                  <strong>{formatBytes(pkg.sizeBytes)}</strong>
                </div>
              </div>

              {phase === 'error' && (
                <div className="inline-error" role="alert">
                  <CircleAlert size={19} />
                  <div>
                    <strong>Deinstallation nicht abgeschlossen</strong>
                    <span>{error}</span>
                  </div>
                </div>
              )}

              <div className="plan-section">
                <div className="section-title">
                  <PackageCheck size={17} />
                  <h3>Betroffene Pakete</h3>
                  <span>{preview.removedPackages.length}</span>
                </div>
                <p className="section-description">APT hat diese Deinstallation simuliert. Nicht mehr benötigte Abhängigkeiten sind enthalten.</p>
                <div className="removed-packages">
                  {visibleRemoved.map((name) => <code key={name}>{name}</code>)}
                  {preview.removedPackages.length > 8 && (
                    <button type="button" className="text-button" onClick={() => setShowAllRemoved((value) => !value)}>
                      {showAllRemoved ? 'Weniger anzeigen' : `+ ${preview.removedPackages.length - 8} weitere`}
                    </button>
                  )}
                </div>
              </div>

              <div className="plan-section">
                <div className="section-title">
                  <Folder size={17} />
                  <h3>Gefundene Benutzerdaten</h3>
                  <span>{preview.leftovers.length}</span>
                </div>
                {preview.leftovers.length === 0 ? (
                  <div className="no-leftovers">
                    <CheckCircle2 size={17} />
                    Keine bekannten Benutzerdatenverzeichnisse gefunden.
                  </div>
                ) : (
                  <>
                    <p className="section-description">
                      Daten werden nicht pauschal gelöscht. Wähle genau, was entfernt werden soll.
                      {selectedSize > 0 && <strong> Ausgewählt: {formatBytes(selectedSize)}</strong>}
                    </p>
                    <div className="leftover-list">
                      {preview.leftovers.map((item) => (
                        <LeftoverRow
                          key={item.id}
                          item={item}
                          checked={selectedLeftovers.has(item.id)}
                          onToggle={() => toggleLeftover(item.id)}
                        />
                      ))}
                    </div>
                  </>
                )}
              </div>

              <label className="cache-option">
                <input type="checkbox" checked={cleanCache} onChange={(event) => setCleanCache(event.target.checked)} />
                <HardDrive size={17} />
                <span>
                  <strong>Zusätzlich APT-Download-Cache leeren</strong>
                  <small>Entfernt systemweit zwischengespeicherte .deb-Dateien. Installierte Programme bleiben unverändert.</small>
                </span>
              </label>

              {preview.warnings.length > 0 && (
                <details className="warnings-details">
                  <summary><AlertTriangle size={16} /> Hinweise prüfen <ChevronDown size={15} /></summary>
                  <ul className="warning-list">
                    {preview.warnings.map((warning) => <li key={warning}>{warning}</li>)}
                  </ul>
                </details>
              )}

              <details className="command-details">
                <summary><Terminal size={16} /> Geplante Systembefehle <ChevronDown size={15} /></summary>
                <pre>{preview.commands.join('\n')}</pre>
              </details>

              <label className="confirmation-check">
                <input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
                <ShieldCheck size={18} />
                <span>Ich habe die Vorschau geprüft und verstehe, dass eine Deinstallation nicht garantiert umkehrbar ist.</span>
              </label>
            </>
          )}

          {phase === 'running' && progress && (
            <ProgressPanel progress={progress} />
          )}

          {phase === 'success' && (
            <div className="dialog-state success-state">
              <CheckCircle2 size={48} />
              <strong>Tief deinstallation abgeschlossen</strong>
              <p>{pkg.displayName} wurde entfernt. Systemkonfiguration und ausgewählte Daten wurden bereinigt.</p>
              <button type="button" className="button button-primary" onClick={onComplete}>
                <RefreshIcon /> Paketliste aktualisieren
              </button>
            </div>
          )}
        </div>

        <footer className="modal-footer">
          <div className="footer-security"><ShieldCheck size={15} /> Administratorrechte nur bei Bedarf</div>
          <div className="modal-actions">
            <button type="button" className="button button-secondary" onClick={onClose} disabled={busy}>
              Abbrechen
            </button>
            {phase === 'ready' && (
              <button
                type="button"
                className="button button-danger"
                onClick={() => void startUninstall()}
                disabled={!confirmed || !preview || preview.blocked}
              >
                <Trash2 size={17} />
                Jetzt tief deinstallieren
              </button>
            )}
            {phase === 'error' && (
              <button type="button" className="button button-secondary" onClick={onComplete}>
                Schließen und aktualisieren
              </button>
            )}
            {phase === 'running' && (
              <button type="button" className="button button-danger" disabled>
                <LoaderCircle size={17} className="spin" /> Wird ausgeführt …
              </button>
            )}
          </div>
        </footer>
      </section>
    </div>
  )
}

function LeftoverRow({
  item,
  checked,
  onToggle
}: {
  item: LeftoverCandidate
  checked: boolean
  onToggle: () => void
}) {
  const Icon = item.kind === 'config' ? FileClock : item.kind === 'cache' ? Database : Folder
  return (
    <label className={`leftover-row ${checked ? 'selected' : ''}`}>
      <input type="checkbox" checked={checked} onChange={onToggle} />
      <span className={`leftover-icon ${item.kind}`}><Icon size={16} /></span>
      <span className="leftover-copy">
        <strong>{item.path}</strong>
        <small>{leftoverLabels[item.kind]} · {formatBytes(item.sizeBytes)}{item.note ? ` · ${item.note}` : ''}</small>
      </span>
      {item.shared && <span className="shared-badge">Achtung</span>}
    </label>
  )
}

function ProgressPanel({ progress }: { progress: UninstallProgress }) {
  return (
    <div className="progress-panel">
      <div className="progress-heading">
        <div className="progress-spinner"><LoaderCircle className="spin" size={25} /></div>
        <div>
          <strong>{progress.step}</strong>
          <span>{progress.message}</span>
        </div>
        {typeof progress.progress === 'number' && <b>{progress.progress}%</b>}
      </div>
      <div className="progress-track"><span style={{ width: `${progress.progress ?? 5}%` }} /></div>
      <div className="log-window">
        <div className="log-heading"><Terminal size={14} /> Live-Protokoll</div>
        <pre>{progress.log.join('') || 'Warte auf Systemausgabe …'}</pre>
      </div>
      <div className="process-note">
        <ShieldCheck size={16} />
        Bitte schließe die App nicht. Der Systemdialog für Administratorrechte kann separat erscheinen.
      </div>
    </div>
  )
}

function RefreshIcon() {
  return <ChevronRight size={17} />
}
