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
  Globe,
  HardDrive,
  KeyRound,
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
  RepositoryCandidate,
  UninstallPreview,
  UninstallProgress
} from '@shared/types'
import { formatBytes } from '../format'
import Modal from './Modal'

type Phase = 'loading' | 'ready' | 'blocked' | 'running' | 'success' | 'error'

const leftoverLabels = {
  config: 'Konfiguration',
  data: 'Benutzerdaten',
  cache: 'Cache'
}

export default function UninstallDialog({
  packages,
  onClose,
  onComplete
}: {
  packages: InstalledPackage[]
  onClose: () => void
  onComplete: () => void
}) {
  const [phase, setPhase] = useState<Phase>('loading')
  const [preview, setPreview] = useState<UninstallPreview | null>(null)
  const [selectedLeftovers, setSelectedLeftovers] = useState<Set<string>>(new Set())
  const [selectedRepositories, setSelectedRepositories] = useState<Set<string>>(new Set())
  const [cleanCache, setCleanCache] = useState(false)
  const [confirmed, setConfirmed] = useState(false)
  const [error, setError] = useState('')
  const [reviewNotice, setReviewNotice] = useState('')
  const [progress, setProgress] = useState<UninstallProgress | null>(null)
  const [showAllRemoved, setShowAllRemoved] = useState(false)
  const packageIds = useMemo(() => packages.map((pkg) => pkg.id), [packages])
  const packageKey = packageIds.join('|')
  const targets = preview?.targets ?? packages
  const isBatch = targets.length > 1
  const totalSize = targets.reduce((sum, pkg) => sum + pkg.sizeBytes, 0)
  const selectedBaseNames = useMemo(
    () => new Set(targets.map((pkg) => pkg.name.split(':')[0])),
    [targets]
  )

  useEffect(() => {
    let active = true
    void window.packageUninstaller
      .previewUninstall(packageIds)
      .then((result) => {
        if (!active) return
        setPreview(result)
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
  }, [packageKey])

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

  const toggleRepository = (id: string) => {
    setSelectedRepositories((current) => {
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
    setReviewNotice('')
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
        previewId: preview.previewId,
        packageIds: preview.packageIds,
        leftoverIds: [...selectedLeftovers],
        repositoryIds: [...selectedRepositories],
        cleanCache
      })
      if (result.success) {
        setPhase('success')
      } else if (result.updatedPreview) {
        setPreview(result.updatedPreview)
        setConfirmed(false)
        setSelectedLeftovers(new Set())
        setSelectedRepositories(new Set())
        setCleanCache(false)
        setProgress(null)
        setReviewNotice(result.message)
        setPhase(result.updatedPreview.blocked ? 'blocked' : 'ready')
      } else {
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
    <Modal labelledBy="uninstall-title" className="uninstall-modal" busy={busy} onClose={onClose}>
        <header className="modal-header">
          <div className="modal-title-wrap">
            <div className={`modal-icon ${phase === 'error' || phase === 'blocked' ? 'danger' : phase === 'success' ? 'success' : ''}`}>
              {phase === 'success' ? <CheckCircle2 size={23} /> : phase === 'blocked' ? <LockKeyhole size={23} /> : phase === 'error' ? <CircleAlert size={23} /> : <Trash2 size={23} />}
            </div>
            <div>
              <span className="eyebrow">{phase === 'running' ? 'DEEPER UNINSTALL LÄUFT' : 'DEEPER UNINSTALL'}</span>
              <h2 id="uninstall-title">{isBatch ? `${targets.length} Pakete` : targets[0].displayName}</h2>
              <p>
                {isBatch
                  ? targets.map((pkg) => pkg.name).join(' · ')
                  : `${targets[0].name} · ${targets[0].version}`}
              </p>
            </div>
          </div>
          <button type="button" className="icon-button close-button" onClick={onClose} disabled={busy} aria-label="Dialog schließen">
            <X size={20} />
          </button>
        </header>

        <div className="modal-body">
          {reviewNotice && (
            <div className="repo-warning" role="status">
              <AlertTriangle size={16} />
              <span>{reviewNotice}</span>
            </div>
          )}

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
              <strong>Deinstallation sicherheitsbedingt gesperrt</strong>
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
                  <span>{isBatch ? 'Ausgewählte Pakete' : 'Zu entfernendes Paket'}</span>
                  {isBatch ? (
                    <div className="batch-target-list">
                      {targets.map((pkg) => (
                        <div key={pkg.id}>
                          <strong>{pkg.displayName}</strong>
                          <small>{pkg.name} · {pkg.version}</small>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <>
                      <strong>{targets[0].displayName}</strong>
                      <small>{targets[0].description}</small>
                    </>
                  )}
                </div>
                <div className="target-size">
                  <span>{isBatch ? 'Gesamtgröße' : 'Paketgröße'}</span>
                  <strong>{formatBytes(totalSize)}</strong>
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
                <p className="section-description">Die Vorschau enthält die ausgewählten Pakete sowie die von APT ermittelten Abhängigkeiten.</p>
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
                      Die aufgeführten Ordner bleiben standardmäßig erhalten. Wähle aus, welche zusätzlich entfernt werden sollen.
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

              {preview.repositories.length > 0 && (
                <div className="plan-section">
                  <div className="section-title">
                    <Globe size={17} />
                    <h3>Paketquelle und Schlüssel</h3>
                    <span>{preview.repositories.length}</span>
                  </div>
                  <p className="section-description">
                    Paketquellen und Schlüssel bleiben standardmäßig erhalten. Wähle eine Quelle nur aus,
                    wenn keine anderen installierten Pakete sie benötigen.
                  </p>
                  <div className="leftover-list">
                    {preview.repositories.map((repo) => (
                      <RepositoryRow
                        key={repo.id}
                        repo={repo}
                        packageNames={selectedBaseNames}
                        checked={selectedRepositories.has(repo.id)}
                        onToggle={() => toggleRepository(repo.id)}
                      />
                    ))}
                  </div>
                </div>
              )}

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
              <strong>Tiefdeinstallation abgeschlossen</strong>
              <p>
                {isBatch
                  ? `${targets.length} Pakete wurden entfernt. Systemkonfiguration und ausgewählte Daten wurden bereinigt.`
                  : `${targets[0].displayName} wurde entfernt. Systemkonfiguration und ausgewählte Daten wurden bereinigt.`}
              </p>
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
    </Modal>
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

function RepositoryRow({
  repo,
  packageNames,
  checked,
  onToggle
}: {
  repo: RepositoryCandidate
  packageNames: Set<string>
  checked: boolean
  onToggle: () => void
}) {
  const others = repo.usedBy.filter((name) => !packageNames.has(name))
  const sharedNote =
    others.length === 0
      ? 'Wird nur von der Auswahl genutzt.'
      : `Auch genutzt von: ${others.slice(0, 3).join(', ')}${others.length > 3 ? ` + ${others.length - 3} weitere` : ''}`
  const keyrings = repo.keyrings.map((path) => path.split('/').pop() ?? path)

  return (
    <label className={`leftover-row repo-row ${checked ? 'selected' : ''} ${repo.removable ? '' : 'disabled'}`}>
      <input type="checkbox" checked={checked} onChange={onToggle} disabled={!repo.removable} />
      <span className="leftover-icon repo-icon"><Globe size={16} /></span>
      <span className="leftover-copy">
        <strong>{repo.label || repo.uris.join(', ')}</strong>
        <small>{repo.file}</small>
        <small>
          {repo.suites.join(' ') || '—'}
          {repo.components.length > 0 ? `/${repo.components.join(' ')}` : ''}
          {keyrings.length > 0 ? ` · ${keyrings.join(', ')}` : ''}
        </small>
        <small className={others.length > 0 ? 'repo-note' : undefined}>
          {others.length > 0 && <KeyRound size={12} />} {sharedNote}
        </small>
        {!repo.removable && repo.blockedReason && (
          <small className="repo-blocked">{repo.blockedReason}</small>
        )}
        {repo.sharedKeyrings.length > 0 && (
          <small className="repo-note">Schlüssel wird auch von anderen Quellen genutzt und bleibt erhalten.</small>
        )}
      </span>
      {others.length > 0 && <span className="repo-badge used">geteilt</span>}
      {!repo.removable && <span className="repo-badge blocked">manuell</span>}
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
        Bitte schließe die App nicht. Falls ein Systemdialog für Administratorrechte erscheint, kannst du ihn separat bestätigen.
      </div>
    </div>
  )
}

function RefreshIcon() {
  return <ChevronRight size={17} />
}
