import { useCallback, useEffect, useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  CircleAlert,
  Globe,
  KeyRound,
  LoaderCircle,
  RefreshCw,
  ShieldCheck,
  Trash2,
  X
} from 'lucide-react'
import type { RepositoryCandidate, RepositoryScanResult } from '@shared/types'

type Phase = 'loading' | 'ready' | 'running' | 'success' | 'error'

function keyName(path: string): string {
  return path.split('/').pop() ?? path
}

function countLabel(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`
}

function RepositoryRow({
  repo,
  checked,
  onToggle
}: {
  repo: RepositoryCandidate
  checked: boolean
  onToggle: () => void
}) {
  const usage =
    repo.usedBy.length === 0
      ? 'keine installierten Pakete'
      : `${repo.usedBy.length} installierte${repo.usedBy.length === 1 ? 's' : ''} Paket${repo.usedBy.length === 1 ? '' : 'e'}`
  const packageNames = repo.usedBy.slice(0, 4).join(', ')
  const morePackages = repo.usedBy.length > 4 ? ` + ${repo.usedBy.length - 4} weitere` : ''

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
          {repo.keyrings.length > 0 ? ` · Schlüssel: ${repo.keyrings.map(keyName).join(', ')}` : ''}
        </small>
        <small>
          {usage}
          {packageNames ? `: ${packageNames}${morePackages}` : ''}
        </small>
        {!repo.removable && repo.blockedReason && (
          <small className="repo-blocked"><AlertTriangle size={12} /> {repo.blockedReason}</small>
        )}
        {repo.sharedKeyrings.length > 0 && (
          <small className="repo-note">
            <KeyRound size={12} /> Schlüssel wird von anderen Quellen mitgenutzt und bleibt erhalten.
          </small>
        )}
      </span>
      {repo.usedBy.length === 0 && repo.removable && <span className="repo-badge unused">ungenutzt</span>}
      {repo.usedBy.length > 0 && <span className="repo-badge used">in Benutzung</span>}
      {!repo.removable && <span className="repo-badge blocked">manuell</span>}
    </label>
  )
}

export default function RepositoryDialog({
  onClose,
  onRemoved
}: {
  onClose: () => void
  onRemoved: () => void
}) {
  const [phase, setPhase] = useState<Phase>('loading')
  const [scan, setScan] = useState<RepositoryScanResult | null>(null)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [confirmed, setConfirmed] = useState(false)
  const [error, setError] = useState('')
  const [removed, setRemoved] = useState<{ files: number; keyrings: number } | null>(null)

  const load = useCallback(async () => {
    setPhase('loading')
    setError('')
    try {
      const result = await window.packageUninstaller.listRepositories()
      setScan(result)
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

  const remove = async () => {
    if (selected.size === 0 || !confirmed) return
    setPhase('running')
    setError('')
    try {
      const result = await window.packageUninstaller.removeRepositories([...selected])
      setRemoved({ files: result.removedFiles.length, keyrings: result.removedKeyrings.length })
      setPhase('success')
      onRemoved()
    } catch (removeError) {
      setError((removeError as Error).message)
      setPhase('error')
    }
  }

  const busy = phase === 'running'
  const removableCount = scan?.repositories.filter((repo) => repo.removable).length ?? 0

  return (
    <div className="modal-backdrop" role="presentation">
      <section className="modal repo-modal" role="dialog" aria-modal="true" aria-labelledby="repo-title">
        <header className="modal-header">
          <div className="modal-title-wrap">
            <div className={`modal-icon ${phase === 'success' ? 'success' : phase === 'error' ? 'danger' : 'repo'}`}>
              {phase === 'success' ? <CheckCircle2 size={23} /> : phase === 'error' ? <CircleAlert size={23} /> : <Globe size={23} />}
            </div>
            <div>
              <span className="eyebrow">PAKETQUELLEN</span>
              <h2 id="repo-title">Drittanbieter-Quellen</h2>
              <p>Quellen außerhalb von Ubuntu und Linux Mint prüfen und entfernen.</p>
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
              <strong>Paketquellen werden geprüft</strong>
              <span>Quelldateien, Schlüssel und installierte Pakete werden abgeglichen …</span>
            </div>
          )}

          {phase === 'error' && (
            <div className="dialog-state danger-state">
              <CircleAlert size={36} />
              <strong>Paketquellen konnten nicht geprüft werden</strong>
              <p>{error}</p>
              <button type="button" className="button button-secondary" onClick={() => void load()}>
                <RefreshCw size={16} /> Erneut versuchen
              </button>
            </div>
          )}

          {phase === 'success' && (
            <div className="dialog-state success-state">
              <CheckCircle2 size={48} />
              <strong>Paketquelle entfernt</strong>
              <p>
                {countLabel(removed?.files ?? 0, 'Quelldatei', 'Quelldateien')} und{' '}
                {countLabel(removed?.keyrings ?? 0, 'Schlüsseldatei', 'Schlüsseldateien')} wurden gelöscht.
                Bereits installierte Programme bleiben erhalten.
              </p>
              <p className="repo-update-hint">
                <ShieldCheck size={15} /> Beim nächsten <code>apt-get update</code> verschwinden auch die zwischengespeicherten Listen.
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
                  <span>Gefundene Drittanbieter-Quellen</span>
                  <strong>{scan.repositories.length} {scan.repositories.length === 1 ? 'Quelle' : 'Quellen'}</strong>
                  <small>{scan.sourceCount} Einträge in sources.list und sources.list.d insgesamt geprüft.</small>
                </div>
                <div className="target-size">
                  <span>Automatisch entfernbar</span>
                  <strong>{removableCount}</strong>
                </div>
              </div>

              {scan.repositories.length === 0 ? (
                <div className="no-leftovers repo-empty">
                  <CheckCircle2 size={17} />
                  Keine Drittanbieter-Paketquellen gefunden. Es bleibt nur, was zu Ubuntu und Linux Mint gehört.
                </div>
              ) : (
                <div className="plan-section">
                  <div className="section-title">
                    <KeyRound size={17} />
                    <h3>Quellen und Schlüssel</h3>
                    <span>{scan.repositories.length}</span>
                  </div>
                  <p className="section-description">
                    Entfernt werden nur ausdrücklich ausgewählte Dateien in <code>/etc/apt/sources.list.d</code>.
                    Gemeinsam genutzte Schlüssel bleiben erhalten.
                  </p>
                  <div className="leftover-list">
                    {scan.repositories.map((repo) => (
                      <RepositoryRow
                        key={repo.id}
                        repo={repo}
                        checked={selected.has(repo.id)}
                        onToggle={() => toggle(repo.id)}
                      />
                    ))}
                  </div>
                </div>
              )}

              {scan.repositories.length > 0 && (
                <>
                  <div className="repo-warning">
                    <AlertTriangle size={16} />
                    <span>
                      Das Entfernen einer Paketquelle deinstalliert keine Programme. Updates aus dieser Quelle
                      sind danach aber nicht mehr möglich.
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
                      Ich habe die Auswahl geprüft. Die Quelldateien und die zugehörigen, nicht geteilten
                      Schlüssel werden mit Administratorrechten gelöscht.
                    </span>
                  </label>
                </>
              )}
            </>
          )}

          {phase === 'running' && (
            <div className="dialog-state">
              <LoaderCircle className="spin" size={34} />
              <strong>Administratorrechte werden angefordert</strong>
              <span>Falls ein Systemdialog erscheint, bestätige ihn. Anschließend werden die Quelldateien entfernt.</span>
            </div>
          )}
        </div>

        <footer className="modal-footer">
          <div className="footer-security"><ShieldCheck size={15} /> Löscht nur geprüfte Dateien in sources.list.d</div>
          <div className="modal-actions">
            <button type="button" className="button button-secondary" onClick={onClose} disabled={busy}>
              {phase === 'success' ? 'Fertig' : 'Abbrechen'}
            </button>
            {phase === 'ready' && scan && scan.repositories.length > 0 && (
              <button
                type="button"
                className="button button-danger"
                onClick={() => void remove()}
                disabled={selected.size === 0 || !confirmed || busy}
              >
                <Trash2 size={17} />
                {selected.size === 0 ? 'Quelle auswählen' : `${selected.size} Quelle${selected.size === 1 ? '' : 'n'} entfernen`}
              </button>
            )}
          </div>
        </footer>
      </section>
    </div>
  )
}
