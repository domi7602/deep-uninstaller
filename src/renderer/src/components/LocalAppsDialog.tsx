import { useCallback, useEffect, useState } from 'react'
import {
  AppWindow,
  CheckCircle2,
  CircleAlert,
  FolderOpen,
  LoaderCircle,
  PackageOpen,
  RefreshCw,
  ShieldCheck,
  Trash2,
  X
} from 'lucide-react'
import type { LocalApp } from '@shared/types'
import { formatBytes } from '../format'
import Modal from './Modal'

type Phase = 'loading' | 'ready' | 'error'

export default function LocalAppsDialog({
  onClose,
  onChanged
}: {
  onClose: () => void
  onChanged: () => void
}) {
  const [phase, setPhase] = useState<Phase>('loading')
  const [apps, setApps] = useState<LocalApp[]>([])
  const [error, setError] = useState('')
  const [folderError, setFolderError] = useState('')
  const [confirmId, setConfirmId] = useState<string | null>(null)
  const [removingId, setRemovingId] = useState<string | null>(null)

  const load = useCallback(async () => {
    setPhase('loading')
    setError('')
    setFolderError('')
    try {
      const result = await window.packageUninstaller.listLocalApps()
      setApps(result.apps)
      setPhase('ready')
    } catch (loadError) {
      setError((loadError as Error).message)
      setPhase('error')
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const remove = async (app: LocalApp) => {
    setRemovingId(app.id)
    setError('')
    setFolderError('')
    try {
      await window.packageUninstaller.removeLocalApp(app.id)
      setConfirmId(null)
      await load()
      onChanged()
    } catch (removeError) {
      setError((removeError as Error).message)
      setPhase('error')
    } finally {
      setRemovingId(null)
    }
  }

  const openFolder = async (app: LocalApp) => {
    setFolderError('')
    try {
      await window.packageUninstaller.openLocalAppFolder(app.id)
    } catch (openError) {
      setFolderError((openError as Error).message)
    }
  }

  return (
    <Modal labelledBy="local-apps-title" className="repo-modal" busy={removingId !== null} onClose={onClose}>
      <header className="modal-header">
        <div className="modal-title-wrap">
          <div className="modal-icon repo"><PackageOpen size={23} /></div>
          <div>
            <span className="eyebrow">LOKALE APPS</span>
            <h2 id="local-apps-title">Portable Installationen</h2>
            <p>Von Deep Uninstaller verwaltete Archiv-Programme.</p>
          </div>
        </div>
        <button type="button" className="icon-button close-button" onClick={onClose} disabled={removingId !== null} aria-label="Dialog schließen">
          <X size={20} />
        </button>
      </header>

      <div className="modal-body">
        {phase === 'loading' && (
          <div className="dialog-state">
            <LoaderCircle className="spin" size={30} />
            <strong>Lokale Apps werden gelesen</strong>
            <span>Installationsmanifeste werden geprüft …</span>
          </div>
        )}

        {phase === 'error' && (
          <div className="dialog-state danger-state">
            <CircleAlert size={36} />
            <strong>Lokale Apps konnten nicht gelesen werden</strong>
            <p>{error}</p>
            <button type="button" className="button button-secondary" onClick={() => void load()}>
              <RefreshCw size={16} /> Erneut versuchen
            </button>
          </div>
        )}

        {phase === 'ready' && apps.length === 0 && (
          <div className="dialog-state">
            <PackageOpen size={42} />
            <strong>Noch keine portablen Apps installiert</strong>
            <span>Ziehe ein fertiges tar.gz-, tar.xz- oder tar.zst-Archiv in das App-Fenster, um es zu installieren.</span>
          </div>
        )}

        {phase === 'ready' && apps.length > 0 && (
          <>
            <div className="target-summary">
              <div>
                <span>Verwaltete portable Apps</span>
                <strong>{apps.length} {apps.length === 1 ? 'App' : 'Apps'}</strong>
                <small>Programmordner und Desktop-Starter werden gemeinsam entfernt.</small>
              </div>
              <div className="target-size">
                <span>Installierter Umfang</span>
                <strong>{formatBytes(apps.reduce((sum, app) => sum + app.totalBytes, 0))}</strong>
              </div>
            </div>

            {folderError && (
              <div className="inline-error local-folder-error" role="alert">
                <CircleAlert size={18} />
                <div>
                  <strong>Ordner konnte nicht geöffnet werden</strong>
                  <span>{folderError}</span>
                </div>
              </div>
            )}

            <div className="local-app-list">
              {apps.map((app) => (
                <article className="local-app-row" key={app.id}>
                  <span className="leftover-icon repo-icon"><AppWindow size={17} /></span>
                  <div className="local-app-copy">
                    <strong>{app.name}</strong>
                    <small>{app.sourceArchive}</small>
                    <code>{app.targetDir}</code>
                    <small>
                      Installiert am {new Date(app.installedAt).toLocaleDateString('de-DE')} · {formatBytes(app.totalBytes)}
                    </small>
                    {!app.available && <span className="repo-note">Programmordner fehlt; nur noch Manifest und Starter entfernen.</span>}
                  </div>
                  {confirmId === app.id ? (
                    <div className="local-app-confirm">
                      <span>Wirklich entfernen?</span>
                      <button type="button" className="button button-secondary" onClick={() => setConfirmId(null)} disabled={removingId !== null}>
                        Abbrechen
                      </button>
                      <button type="button" className="button button-danger" onClick={() => void remove(app)} disabled={removingId !== null}>
                        {removingId === app.id ? <LoaderCircle size={15} className="spin" /> : <Trash2 size={15} />}
                        Entfernen
                      </button>
                    </div>
                  ) : (
                    <div className="local-app-actions">
                      {app.available && (
                        <button
                          type="button"
                          className="button button-secondary open-folder-button"
                          onClick={() => void openFolder(app)}
                          disabled={removingId !== null}
                        >
                          <FolderOpen size={15} />
                          Ordner öffnen
                        </button>
                      )}
                      <button type="button" className="uninstall-button" onClick={() => setConfirmId(app.id)} disabled={removingId !== null}>
                        <Trash2 size={15} /> Entfernen
                      </button>
                    </div>
                  )}
                </article>
              ))}
            </div>

            <div className="process-note">
              <ShieldCheck size={16} />
              Es werden nur die von Deep Uninstaller erfassten Ordner und Starter gelöscht.
            </div>
          </>
        )}
      </div>

      <footer className="modal-footer">
        <div className="footer-security"><CheckCircle2 size={15} /> Eigene Dateien außerhalb des App-Ordners bleiben unberührt</div>
        <div className="modal-actions">
          <button type="button" className="button button-secondary" onClick={onClose} disabled={removingId !== null}>
            Schließen
          </button>
        </div>
      </footer>
    </Modal>
  )
}
