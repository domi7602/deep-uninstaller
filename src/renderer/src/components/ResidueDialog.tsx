import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  CircleAlert,
  FileClock,
  LoaderCircle,
  Package,
  RefreshCw,
  ShieldCheck,
  Trash2,
  X
} from 'lucide-react'
import type { ConfigResidue, ResiduePurgeResult, ResidueScanResult } from '@shared/types'
import { formatBytes } from '../format'

type Phase = 'loading' | 'ready' | 'running' | 'success' | 'error'

function fileSummary(residue: ConfigResidue): string {
  if (residue.fileCount === 0) {
    return 'Keine registrierten Dateien – es bleibt nur der dpkg-Datenbankeintrag.'
  }
  const visible = residue.files.slice(0, 3).join(', ')
  const more = residue.fileCount > 3 ? ` + ${residue.fileCount - 3} weitere` : ''
  return `${visible}${more}`
}

function ResidueRow({
  residue,
  checked,
  onToggle
}: {
  residue: ConfigResidue
  checked: boolean
  onToggle: () => void
}) {
  return (
    <label className={`leftover-row repo-row ${checked ? 'selected' : ''}`}>
      <input type="checkbox" checked={checked} onChange={onToggle} />
      <span className="leftover-icon residue-icon"><FileClock size={16} /></span>
      <span className="leftover-copy">
        <strong>{residue.name} <span className="residue-version">{residue.version}</span></strong>
        <small>{residue.summary}</small>
        <small>{fileSummary(residue)}</small>
      </span>
      <span className={`repo-badge ${residue.fileCount === 0 ? 'unused' : 'used'}`}>
        {residue.fileCount === 0 ? 'nur Eintrag' : `${residue.fileCount} ${residue.fileCount === 1 ? 'Datei' : 'Dateien'} · ${formatBytes(residue.sizeBytes)}`}
      </span>
    </label>
  )
}

export default function ResidueDialog({
  onClose,
  onRemoved
}: {
  onClose: () => void
  onRemoved: () => void
}) {
  const [phase, setPhase] = useState<Phase>('loading')
  const [scan, setScan] = useState<ResidueScanResult | null>(null)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [confirmed, setConfirmed] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<ResiduePurgeResult | null>(null)
  const [resultCount, setResultCount] = useState(0)

  const load = useCallback(async () => {
    setPhase('loading')
    setError('')
    try {
      const data = await window.packageUninstaller.listConfigResidues()
      setScan(data)
      setSelected(new Set())
      setConfirmed(false)
      setPhase('ready')
    } catch (loadError) {
      setError((loadError as Error).message)
      setPhase('error')
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const toggle = (id: string) => {
    setSelected((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const totalSize = useMemo(
    () => scan?.residues.filter((residue) => selected.has(residue.id)).reduce((sum, residue) => sum + residue.sizeBytes, 0) ?? 0,
    [scan, selected]
  )

  const remove = async () => {
    if (selected.size === 0 || !confirmed || !scan) return
    setPhase('running')
    setError('')
    const count = selected.size
    try {
      const purgeResult = await window.packageUninstaller.purgeConfigResidues([...selected])
      setResult(purgeResult)
      setResultCount(count)
      setPhase('success')
      onRemoved()
    } catch (removeError) {
      setError((removeError as Error).message)
      setPhase('error')
    }
  }

  const busy = phase === 'running'

  return (
    <div className="modal-backdrop" role="presentation">
      <section className="modal repo-modal" role="dialog" aria-modal="true" aria-labelledby="residue-title">
        <header className="modal-header">
          <div className="modal-title-wrap">
            <div className={`modal-icon ${phase === 'success' ? 'success' : phase === 'error' ? 'danger' : 'repo'}`}>
              {phase === 'success' ? <CheckCircle2 size={23} /> : phase === 'error' ? <CircleAlert size={23} /> : <FileClock size={23} />}
            </div>
            <div>
              <span className="eyebrow">DEINSTALLATIONS-RESTE</span>
              <h2 id="residue-title">Konfigurationsreste</h2>
              <p>Pakete im Zustand „rc“: deinstalliert, aber mit Datenbankeintrag oder Konfiguration.</p>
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
              <strong>Konfigurationsreste werden gesucht</strong>
              <span>Der dpkg-Status und registrierte Dateien werden geprüft …</span>
            </div>
          )}

          {phase === 'error' && (
            <div className="dialog-state danger-state">
              <CircleAlert size={36} />
              <strong>Reste konnten nicht geprüft werden</strong>
              <p>{error}</p>
              <button type="button" className="button button-secondary" onClick={() => void load()}>
                <RefreshCw size={16} /> Erneut versuchen
              </button>
            </div>
          )}

          {phase === 'success' && (
            <div className="dialog-state success-state">
              <CheckCircle2 size={48} />
              <strong>{resultCount === 1 ? 'Rest entfernt' : 'Reste entfernt'}</strong>
              <p>
                {resultCount} {resultCount === 1 ? 'Paketrest wurde' : 'Paketreste wurden'} entfernt
                {result && result.freedBytes > 0 ? `, ${formatBytes(result.freedBytes)} freigegeben` : ''}.
                Benutzerdaten in deinem Home-Verzeichnis bleiben unberührt.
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
                  <span>Gefundene Paketreste</span>
                  <strong>{scan.residues.length} {scan.residues.length === 1 ? 'Eintrag' : 'Einträge'}</strong>
                  <small>Nur registrierte Paketdateien und dpkg-Einträge – keine Daten aus deinem Home-Verzeichnis.</small>
                </div>
                <div className="target-size">
                  <span>Ausgewählt</span>
                  <strong>{selected.size} ausgewählt{totalSize > 0 ? ` · ${formatBytes(totalSize)}` : ''}</strong>
                </div>
              </div>

              {scan.residues.length === 0 ? (
                <div className="no-leftovers repo-empty">
                  <CheckCircle2 size={17} />
                  Keine Konfigurationsreste gefunden. Die dpkg-Datenbank ist sauber.
                </div>
              ) : (
                <div className="plan-section">
                  <div className="section-title">
                    <Package size={17} />
                    <h3>Deinstallierte Pakete mit Resten</h3>
                    <span>{scan.residues.length}</span>
                  </div>
                  <p className="section-description">
                    Diese Pakete sind bereits entfernt. Übrig sind nur der dpkg-Eintrag und gegebenenfalls
                    registrierte Konfigurationsdateien.
                  </p>
                  <div className="leftover-list">
                    {scan.residues.map((residue) => (
                      <ResidueRow
                        key={residue.id}
                        residue={residue}
                        checked={selected.has(residue.id)}
                        onToggle={() => toggle(residue.id)}
                      />
                    ))}
                  </div>
                </div>
              )}

              {scan.residues.length > 0 && (
                <>
                  <div className="repo-warning">
                    <AlertTriangle size={16} />
                    <span>
                      Das Entfernen ist endgültig: registrierte Konfigurationsdateien des Pakets werden gelöscht.
                      Eigene Dateien unter <code>~/.config</code> oder <code>~/.local/share</code> werden nicht angefasst.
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
                      Ich habe die Auswahl geprüft. Die verbliebenen Paketdateien und dpkg-Einträge werden
                      mit Administratorrechten entfernt.
                    </span>
                  </label>
                </>
              )}
            </>
          )}

          {phase === 'running' && (
            <div className="dialog-state">
              <LoaderCircle className="spin" size={34} />
              <strong>Paketreste werden entfernt</strong>
              <span>Falls ein Systemdialog erscheint, bestätige ihn. Anschließend wird der dpkg-Eintrag bereinigt.</span>
            </div>
          )}
        </div>

        <footer className="modal-footer">
          <div className="footer-security"><ShieldCheck size={15} /> Löscht nur paketregistrierte Dateien</div>
          <div className="modal-actions">
            <button type="button" className="button button-secondary" onClick={onClose} disabled={busy}>
              {phase === 'success' ? 'Fertig' : 'Abbrechen'}
            </button>
            {phase === 'ready' && scan && scan.residues.length > 0 && (
              <button
                type="button"
                className="button button-danger"
                onClick={() => void remove()}
                disabled={selected.size === 0 || !confirmed || busy}
              >
                <Trash2 size={17} />
                {selected.size === 0 ? 'Reste auswählen' : `${selected.size} Rest${selected.size === 1 ? '' : 'e'} entfernen`}
              </button>
            )}
          </div>
        </footer>
      </section>
    </div>
  )
}
