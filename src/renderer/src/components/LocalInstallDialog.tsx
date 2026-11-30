import { useEffect, useState } from 'react'
import {
  CheckCircle2,
  CircleAlert,
  FileArchive,
  FolderInput,
  LoaderCircle,
  PackageCheck,
  ShieldCheck,
  Terminal,
  X
} from 'lucide-react'
import type {
  LocalInstallPreview,
  LocalInstallProgress,
  LocalInstallResult
} from '@shared/types'
import { formatBytes } from '../format'

type Phase = 'loading' | 'ready' | 'blocked' | 'running' | 'success' | 'error'

export default function LocalInstallDialog({
  archivePath,
  onClose,
  onInstalled
}: {
  archivePath: string
  onClose: () => void
  onInstalled: () => void
}) {
  const [phase, setPhase] = useState<Phase>('loading')
  const [preview, setPreview] = useState<LocalInstallPreview | null>(null)
  const [confirmed, setConfirmed] = useState(false)
  const [progress, setProgress] = useState<LocalInstallProgress | null>(null)
  const [result, setResult] = useState<LocalInstallResult | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    let active = true
    setPhase('loading')
    setError('')
    void window.packageUninstaller
      .previewLocalInstall(archivePath)
      .then((data) => {
        if (!active) return
        setPreview(data)
        setPhase(data.blocked ? 'blocked' : 'ready')
      })
      .catch((previewError: Error) => {
        if (!active) return
        setError(previewError.message)
        setPhase('error')
      })
    return () => {
      active = false
    }
  }, [archivePath])

  const install = async () => {
    if (!confirmed || !preview || preview.blocked) return
    setPhase('running')
    setError('')
    setProgress({ state: 'running', message: 'Installation wird vorbereitet …', progress: 2 })
    const unsubscribe = window.packageUninstaller.onLocalInstallProgress((event) => setProgress(event))
    try {
      const installResult = await window.packageUninstaller.installLocalApp(preview.id)
      setResult(installResult)
      setPhase('success')
    } catch (installError) {
      setError((installError as Error).message)
      setPhase('error')
    } finally {
      unsubscribe()
    }
  }

  const busy = phase === 'running'

  return (
    <div className="modal-backdrop" role="presentation">
      <section className="modal repo-modal" role="dialog" aria-modal="true" aria-labelledby="local-install-title">
        <header className="modal-header">
          <div className="modal-title-wrap">
            <div className={`modal-icon ${phase === 'success' ? 'success' : phase === 'error' || phase === 'blocked' ? 'danger' : 'repo'}`}>
              {phase === 'success' ? <CheckCircle2 size={23} /> : phase === 'error' || phase === 'blocked' ? <CircleAlert size={23} /> : <FolderInput size={23} />}
            </div>
            <div>
              <span className="eyebrow">LOKALE INSTALLATION</span>
              <h2 id="local-install-title">Portable tar.gz-App</h2>
              <p>Fertige Programme sicher im Home-Verzeichnis installieren.</p>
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
              <strong>Archiv wird untersucht</strong>
              <span>Pfade, Dateitypen, Größe und Startpunkt werden geprüft …</span>
            </div>
          )}

          {phase === 'error' && !preview && (
            <div className="dialog-state danger-state">
              <CircleAlert size={36} />
              <strong>Archiv konnte nicht geprüft werden</strong>
              <p>{error}</p>
              <button type="button" className="button button-secondary" onClick={onClose}>Schließen</button>
            </div>
          )}

          {phase === 'blocked' && preview && (
            <div className="dialog-state danger-state">
              <ShieldCheck size={36} />
              <strong>Dieses Archiv wird nicht installiert</strong>
              <p>{preview.blockReason}</p>
              {preview.warnings.length > 0 && (
                <ul className="warning-list compact">
                  {preview.warnings.map((warning) => <li key={warning}>{warning}</li>)}
                </ul>
              )}
              <button type="button" className="button button-secondary" onClick={onClose}>Verstanden</button>
            </div>
          )}

          {(phase === 'ready' || phase === 'running' || phase === 'success' || phase === 'error') && preview && phase !== 'running' && phase !== 'success' && (
            <>
              <div className="target-summary">
                <div>
                  <span>Erkannte portable App</span>
                  <strong>{preview.name}</strong>
                  <small>{preview.archiveName}</small>
                </div>
                <div className="target-size">
                  <span>Archivgröße</span>
                  <strong>{preview.fileCount.toLocaleString('de-DE')} Dateien · {formatBytes(preview.totalBytes)}</strong>
                </div>
              </div>

              {phase === 'error' && (
                <div className="inline-error" role="alert">
                  <CircleAlert size={19} />
                  <div>
                    <strong>Installation nicht abgeschlossen</strong>
                    <span>{error}</span>
                  </div>
                </div>
              )}

              <div className="plan-section">
                <div className="section-title">
                  <FolderInput size={17} />
                  <h3>Installationsziel</h3>
                </div>
                <div className="local-path-list">
                  <code>{preview.targetDir}</code>
                  <code>{preview.desktopEntry}</code>
                </div>
                <p className="section-description">
                  Die App wird ohne Administratorrechte in deinem Home-Verzeichnis installiert.
                  Alle Dateien werden für die spätere Entfernung erfasst.
                </p>
              </div>

              <div className="plan-section">
                <div className="section-title">
                  <PackageCheck size={17} />
                  <h3>Erkannter Startpunkt</h3>
                </div>
                <div className="removed-packages"><code>{preview.entrypointRelative}</code></div>
                <p className="section-description">
                  Es wird ein Desktop-Starter erstellt. Installationsskripte werden nicht ausgeführt.
                </p>
              </div>

              {preview.warnings.length > 0 && (
                <details className="warnings-details">
                  <summary>Hinweise prüfen</summary>
                  <ul className="warning-list">
                    {preview.warnings.map((warning) => <li key={warning}>{warning}</li>)}
                  </ul>
                </details>
              )}

              <label className="confirmation-check">
                <input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
                <ShieldCheck size={18} />
                <span>Ich habe Ziel und Startpunkt geprüft und möchte die portable App installieren.</span>
              </label>
            </>
          )}

          {phase === 'running' && progress && (
            <div className="progress-panel">
              <div className="progress-heading">
                <div className="progress-spinner"><LoaderCircle className="spin" size={25} /></div>
                <div>
                  <strong>Portable Installation</strong>
                  <span>{progress.message}</span>
                </div>
                {typeof progress.progress === 'number' && <b>{progress.progress}%</b>}
              </div>
              <div className="progress-track"><span style={{ width: `${progress.progress ?? 5}%` }} /></div>
              <div className="process-note">
                <FileArchive size={16} />
                Bitte schließe die App nicht, während die Dateien installiert werden.
              </div>
            </div>
          )}

          {phase === 'success' && result && (
            <div className="dialog-state success-state">
              <CheckCircle2 size={48} />
              <strong>Portable App installiert</strong>
              <p>{result.app.name} wurde installiert und kann über den Desktop-Starter geöffnet werden.</p>
              <button type="button" className="button button-primary" onClick={onInstalled}>
                <Terminal size={17} /> Fertig
              </button>
            </div>
          )}
        </div>

        <footer className="modal-footer">
          <div className="footer-security"><ShieldCheck size={15} /> Installation ohne Root</div>
          <div className="modal-actions">
            <button type="button" className="button button-secondary" onClick={onClose} disabled={busy}>
              {phase === 'success' ? 'Schließen' : 'Abbrechen'}
            </button>
            {phase === 'ready' && (
              <button
                type="button"
                className="button button-primary"
                onClick={() => void install()}
                disabled={!confirmed || !preview || preview.blocked}
              >
                <FolderInput size={17} />
                Portabel installieren
              </button>
            )}
            {phase === 'running' && (
              <button type="button" className="button button-primary" disabled>
                <LoaderCircle size={17} className="spin" /> Wird installiert …
              </button>
            )}
          </div>
        </footer>
      </section>
    </div>
  )
}
