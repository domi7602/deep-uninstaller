# Deep Uninstaller

Electron-basierter Paket-Uninstaller für Linux Mint. Die App listet installierte APT-, Flatpak- und – sofern vorhanden – Snap-Pakete auf und unterstützt eine bestätigte Deep-Deinstallation.

Seit 0.3.0 erkennt die App zusätzlich Drittanbieter-Paketquellen in `/etc/apt/sources.list.d` samt zugehöriger Schlüssel. Sie zeigt, welche installierten Pakete eine Quelle nutzen, und entfernt nur ausdrücklich ausgewählte Quelldateien – gemeinsam genutzte Schlüssel bleiben erhalten.

Seit 0.4.0 findet sie außerdem Pakete im dpkg-Zustand `rc` (deinstalliert, aber Datenbankeintrag oder Konfiguration noch vorhanden). Angezeigt werden nur paketregistrierte Dateien; eigene Dateien unter `~/.config` und `~/.local/share` bleiben unberührt.

Seit 0.5.0 können bis zu 25 Pakete gleichzeitig ausgewählt und in einer gemeinsamen Vorschau tief deinstalliert werden. Die Auswahl bleibt über Seiten und Filter hinweg erhalten; geschützte Pakete lassen sich nicht auswählen.

Version 0.5.1 korrigiert außerdem die Kopfzeile: Titel und Untertitel werden wieder zuverlässig untereinander dargestellt.

Seit 0.6.0 können fertige portable Archive (`.tar.gz`, `.tar.xz`, `.tar.zst`) per Drag-and-drop oder Archivauswahl installiert werden. Die App prüft das Archiv, installiert ohne Root nach `~/.local/opt/deep-uninstaller-apps`, erstellt einen Desktop-Starter und verwaltet die Entfernung über ein Manifest.

Darüber hinaus bietet die App sortierbare Tabellenspalten (inkl. Paketgrößen auch für Snaps), Tastaturkürzel (`/` oder `Strg+F` für die Suche, `Esc` für Dialoge), einen eigenen Dialog für verwaiste APT-Abhängigkeiten (`autoremove`) sowie eine optionale Auswahl von Flatpak-Sandbox-Daten (`~/.var/app`).

Getestet unter Linux Mint 22.3 Zena mit X-Cinnamon. Linux-Mint-Standardprogramme werden mit einem eigenen Filter und Badge gekennzeichnet.

## Entwicklung

Benötigt Node.js 24 LTS oder neuer.

```bash
npm install
npm run dev
```

## Build & Tests

```bash
npm run typecheck
npm run check
npm run build
npm run build:linux
```

Die fertigen Pakete entstehen in `release/`:

- `*.AppImage` – portable Anwendung
- `*.deb` – Installation über das Linux-Mint-Paketmanagement

Starten der AppImage:

```bash
chmod +x "Deep Uninstaller-0.6.0.AppImage"
./"Deep Uninstaller-0.6.0.AppImage"
```

Installieren der Debian-Datei:

```bash
sudo apt install ./deep-uninstaller_0.6.0_amd64.deb
```

## Oberflächentest

`npm run check:ui` testet die **installierte** Version von Deep Uninstaller. Mit `npm run check:ui:build` wird der aktuelle Projektstand gebaut und ohne Installation getestet. Beide Varianten benötigen eine aktive Linux-Desktopsitzung, `agent-desktop` im PATH und das installierte APT-Paket `google-chrome-stable`.

Der Test startet eine eigene App-Instanz mit temporärem Profil, wählt Deep Uninstaller und Chrome aus, prüft die gemeinsame Mehrfach-Vorschau und bricht sie ab. Anschließend prüft er die Einzelvorschau, installiert ein temporäres portables tar.gz-Programm in einem isolierten Testordner und entfernt es über „Lokale Apps“ wieder. Die Suche nutzt kurz Electrons lokale Debug-Schnittstelle; der Test prüft außerdem die Kopfzeile und vergleicht die Paketstatus mit dem Ausgangszustand.

## Portable Archiv-Apps

- Ziehe ein `.tar.gz`-, `.tgz`-, `.tar.xz`-, `.txz`-, `.tar.zst`- oder `.tzst`-Archiv in das Fenster oder nutze **Lokal installieren**.
- Unterstützt werden fertige Linux-Programme mit einem erkennbaren ELF-Startpunkt.
- Quellcode, reine Installationsskripte, Symlinks, Hardlinks und Sonderdateien werden nicht automatisch installiert.
- Maximale Archivgröße: 512 MiB; maximal entpackte Größe: 2 GiB.
- Die Installation erfolgt ohne Administratorrechte im Home-Verzeichnis.
- **Lokale Apps** zeigt alle verwalteten Installationen, öffnet auf Wunsch den Zielordner und entfernt Programmordner sowie Desktop-Starter.

## Sicherheitskonzept

- Die Renderer-Oberfläche hat keinen direkten Node.js-Zugriff.
- Systembefehle laufen nur im kontrollierten Hauptprozess (`shell: false`).
- Paketnamen und Datenpfade werden validiert.
- Kritische Systempakete sind gesperrt.
- Eine Mehrfachauswahl ist auf maximal 25 Pakete begrenzt.
- Bei APT-Deinstallationen und der Bereinigung verwaister Abhängigkeiten wird die Paketliste simuliert. Ändert sie sich bei der erneuten Prüfung, muss die aktualisierte Vorschau bestätigt werden.
- Administrative Aktionen laufen ausschließlich über `pkexec`.
- Benutzerdaten (inkl. Flatpak-Daten unter `~/.var/app` und XDG-Pfade) werden nur nach ausdrücklicher Auswahl gelöscht.
- Paketquellen werden anhand der Quelldateien neu bestimmt; der Renderer kann keine eigenen Pfade einschleusen.
- Lokale Archive werden auf Pfad-Traversal, Links, Sonderdateien, Größe und einen echten ELF-Startpunkt geprüft.
- Installationsskripte aus Archiven werden nicht ausgeführt.
- Gelöscht werden nur Dateien in `sources.list.d` und Schlüssel in den bekannten Keyring-Verzeichnissen, die keine andere Quelle mehr nutzt.

> Eine Deinstallation mit `purge` ist nicht garantiert umkehrbar. Vor dem Ausführen sollte die Vorschau sorgfältig geprüft werden.

## Native Rust-App (GTK 3)

Der Rewrite liegt unter `crates/` und startet ohne Electron, Node.js oder WebView:

```bash
cargo run -p deep-uninstaller-ui
```

- `deep-uninstaller-core`: GTK-freier Rust-Core für Pakete, Schutzregeln, sichere Prozessaufrufe, Vorschauen, Rückstände, Paketquellen, Autoremove und portable Archiv-Apps
- `deep-uninstaller-ui`: native Linux-Oberfläche mit GTK 3
- Rust 1.100+ und GTK-3-Entwicklungsbibliotheken werden benötigt

```bash
cargo fmt --all
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
cargo build --release --workspace
```

Die bisherige Electron-Version bleibt während der Migration im Repository erhalten. Die native App ist ein eigenständiger Rust-Binary und nutzt die Electron-Laufzeit nicht.
