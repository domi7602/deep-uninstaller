import { useCallback, useEffect, useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  CircleAlert,
  Layers3,
  LoaderCircle,
  Package,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  X
} from 'lucide-react'
import type { AutoremoveRemovalResult, AutoremoveScanResult } from '@shared/types'
import { formatBytes } from '../format'
import Modal from './Modal'

type Phase = 'loading' | 'ready' | 'blocked' | 'running' | 'success' | 'error'

export default function AutoremoveDialog({
  onClose,
  onRemoved
}: {
  onClose: () => void
  onRemoved: () => void
}) {
  const [phase, setPhase] = useState<Phase>('loading')
  const [scan, setScan] = useState<AutoremoveScanResult | null>(null)
  const [confirmed, setConfirmed] = useState(false)
  const [error, setError] = useState('')
  const [reviewRequired, setReviewRequired] = useState(false)
  const [result, setResult] = useState<AutoremoveRemovalResult | null>(null)

  const load = useCallback(async () => {
    setPhase('loading')
    setError('')
    setReviewRequired(false)
    try {
      const data = await window.packageUninstaller.listAutoremove(true)
      setScan(data)
      setConfirmed(false)
      setPhase(data.blocked ? 'blocked' : 'ready')
    } catch (loadError) {
      setError((loadError as Error).message)
      setPhase('error')
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const execute = async () => {
    if (!confirmed || !scan || scan.blocked || scan.packages.length === 0) return
    setPhase('running')
    setError('')
    setReviewRequired(false)
    try {
      const removeResult = await window.packageUninstaller.executeAutoremove(scan.previewId)
      if ('updatedScan' in removeResult) {
        setScan(removeResult.updatedScan)
        setConfirmed(false)
        setReviewRequired(true)
        setPhase(removeResult.updatedScan.blocked ? 'blocked' : 'ready')
        return
      }
      setResult(removeResult)
      setPhase('success')
      onRemoved()
    } catch (removeError) {
      setError((removeError as Error).message)
      setPhase('error')
    }
  }

  const busy = phase === 'running'

  return (
    <Modal labelledBy="autoremove-title" className="repo-modal" busy={busy} onClose={onClose}>
      <header className="modal-header">
        <div className="modal-title-wrap">
          <div className={`modal-icon ${phase === 'success' ? 'success' : phase === 'error' || phase === 'blocked' ? 'danger' : 'repo'}`}>
            {phase === 'success' ? (
              <CheckCircle2 size={23} />
            ) : phase === 'blocked' ? (
              <ShieldAlert size={23} />
            ) : phase === 'error' ? (
              <CircleAlert size={23} />
            ) : (
              <Layers3 size={23} />
            )}
          </div>
          <div>
            <span className="eyebrow">APT-ABHÄNGIGKEITEN</span>
            <h2 id="autoremove-title">Verwaiste Abhängigkeiten</h2>
            <p>Automatisch installierte Pakete prüfen, die kein anderes Programm mehr benötigt.</p>
          </div>
        </div>
        <button type="button" className="icon-button close-button" onClick={onClose} disabled={busy} aria-label="Dialog schließen">
          <X size={20} />
        </button>
      </header>

      <div className="modal-body">
        {reviewRequired && (
          <div className="repo-warning" role="status">
            <AlertTriangle size={16} />
            <span>Die APT-Vorschau hat sich geändert. Prüfe die aktualisierte Paketliste erneut.</span>
          </div>
        )}

        {phase === 'loading' && (
          <div className="dialog-state">
            <LoaderCircle className="spin" size={30} />
            <strong>Abhängigkeiten werden simuliert</strong>
            <span>APT prüft nicht mehr benötigte Pakete …</span>
          </div>
        )}

        {phase === 'error' && (
          <div className="dialog-state danger-state">
            <CircleAlert size={36} />
            <strong>Bereinigung nicht abgeschlossen</strong>
            <p>{error}</p>
            <button type="button" className="button button-secondary" onClick={() => void load()}>
              <RefreshCw size={16} /> Erneut prüfen
            </button>
          </div>
        )}

        {phase === 'blocked' && scan && (
          <div className="dialog-state danger-state">
            <ShieldAlert size={36} />
            <strong>Bereinigung sicherheitsbedingt gesperrt</strong>
            <p>{scan.blockedReason ?? 'Die Simulation betrifft geschützte Systempakete.'}</p>
            <button type="button" className="button button-secondary" onClick={onClose}>
              Verstanden
            </button>
          </div>
        )}

        {phase === 'success' && result && (
          <div className="dialog-state success-state">
            <CheckCircle2 size={48} />
            <strong>Abhängigkeiten bereinigt</strong>
            <p>
              {result.removed.length} {result.removed.length === 1 ? 'Paket wurde' : 'Pakete wurden'} entfernt
              {result.freedBytes > 0 ? `, ca. ${formatBytes(result.freedBytes)} freigegeben` : ''}.
            </p>
            <button type="button" className="button button-secondary" onClick={onClose}>
              Schließen
            </button>
          </div>
        )}

        {phase === 'ready' && scan && (
          <>
            <div className="target-summary">
              <div>
                <span>Verwaiste Pakete</span>
                <strong>
                  {scan.packages.length} {scan.packages.length === 1 ? 'Paket' : 'Pakete'}
                </strong>
                <small>Ermittelt über eine unprivilegierte APT-Simulation (apt-get -s autoremove --purge).</small>
              </div>
              <div className="target-size">
                <span>Freigebbarer Speicher</span>
                <strong>{formatBytes(scan.totalBytes)}</strong>
              </div>
            </div>

            {scan.packages.length === 0 ? (
              <div className="no-leftovers repo-empty">
                <CheckCircle2 size={17} />
                Keine verwaisten Abhängigkeiten gefunden.
              </div>
            ) : (
              <>
                <div className="plan-section">
                  <div className="section-title">
                    <Package size={17} />
                    <h3>Nicht mehr benötigte Pakete</h3>
                    <span>{scan.packages.length}</span>
                  </div>
                  <p className="section-description">
                    Diese Pakete wurden automatisch als Abhängigkeit installiert und werden von keinem manuell
                    installierten Paket mehr referenziert.
                  </p>
                  <div className="leftover-list">
                    {scan.packages.map((pkg) => (
                      <div className="leftover-row repo-row static-row" key={pkg.name}>
                        <span className="leftover-icon residue-icon">
                          <Package size={16} />
                        </span>
                        <span className="leftover-copy">
                          <strong>
                            {pkg.name} <span className="residue-version">{pkg.version}</span>
                          </strong>
                          <small>{pkg.summary}</small>
                        </span>
                        <span className="repo-badge unused">{formatBytes(pkg.sizeBytes)}</span>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="repo-warning">
                  <AlertTriangle size={16} />
                  <span>
                    Beim Bereinigen wird <code>apt-get -y autoremove --purge</code> ausgeführt. Falls du ein
                    Paket davon direkt behalten willst, markiere es zuerst über APT als manuell installiert.
                  </span>
                </div>

                <label className="confirmation-check">
                  <input
                    type="checkbox"
                    checked={confirmed}
                    onChange={(event) => setConfirmed(event.target.checked)}
                  />
                  <ShieldCheck size={18} />
                  <span>
                    Ich habe die Liste geprüft und möchte diese nicht mehr benötigten Abhängigkeiten mit
                    Administratorrechten entfernen.
                  </span>
                </label>
              </>
            )}
          </>
        )}

        {phase === 'running' && (
          <div className="dialog-state">
            <LoaderCircle className="spin" size={34} />
            <strong>Abhängigkeiten werden bereinigt</strong>
            <span>Falls ein Systemdialog erscheint, bestätige ihn. Anschließend werden die Pakete entfernt.</span>
          </div>
        )}
      </div>

      <footer className="modal-footer">
        <div className="footer-security">
          <ShieldCheck size={15} /> Prüft vorab gegen geschützte Systempakete
        </div>
        <div className="modal-actions">
          <button type="button" className="button button-secondary" onClick={onClose} disabled={busy}>
            {phase === 'success' ? 'Fertig' : 'Abbrechen'}
          </button>
          {phase === 'ready' && scan && scan.packages.length > 0 && (
            <button
              type="button"
              className="button button-danger"
              onClick={() => void execute()}
              disabled={!confirmed || busy}
            >
              <Trash2 size={17} />
              Abhängigkeiten entfernen
            </button>
          )}
        </div>
      </footer>
    </Modal>
  )
}
