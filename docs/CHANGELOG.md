# Versionsverlauf

## 0.7.0 – Native Rust/GTK-App (in Arbeit)

- Neuer GTK-freier Core unter `crates/deep-uninstaller-core`
- Native Oberfläche unter `crates/deep-uninstaller-ui` (GTK 3, ohne Electron/WebView)
- Pakete, Schutzregeln, Vorschauen, Rückstände, Paketquellen, Autoremove und portable Archiv-Apps im Rust-Core
- Die Electron-Version bleibt während der Migration erhalten

## 0.6.0

- Portable Archive (`.tar.gz`, `.tar.xz`, `.tar.zst`) per Drag-and-drop oder Archivauswahl installieren
- Prüfung auf Pfad-Traversal, Links, Sonderdateien und echten ELF-Startpunkt
- Installation ohne Root nach `~/.local/opt/deep-uninstaller-apps`
- Desktop-Starter und Verwaltung über ein Manifest

## 0.5.1

- Kopfzeile korrigiert: Titel und Untertitel werden wieder zuverlässig untereinander dargestellt

## 0.5.0

- Bis zu 25 Pakete gleichzeitig auswählen und in einer gemeinsamen Vorschau deinstallieren
- Auswahl bleibt über Seiten und Filter hinweg erhalten
- Geschützte Pakete lassen sich nicht auswählen
- Sortierbare Tabellenspalten inkl. Paketgrößen auch für Snaps
- Tastaturkürzel: `/` oder `Strg+F` für die Suche, `Esc` für Dialoge
- Eigener Dialog für verwaiste APT-Abhängigkeiten (`autoremove`)
- Optionale Auswahl von Flatpak-Sandbox-Daten (`~/.var/app`)

## 0.4.0

- Findet Pakete im dpkg-Zustand `rc` (deinstalliert, aber Datenbankeintrag oder Konfiguration noch vorhanden)
- Zeigt nur paketregistrierte Dateien; eigene Dateien unter `~/.config` und `~/.local/share` bleiben unberührt

## 0.3.0

- Erkennt Drittanbieter-Paketquellen in `/etc/apt/sources.list.d` samt zugehöriger Schlüssel
- Zeigt, welche installierten Pakete eine Quelle nutzen
- Entfernt nur ausdrücklich ausgewählte Quelldateien; gemeinsam genutzte Schlüssel bleiben erhalten

## 0.1.0 – 0.2.x

- Erste Version: installierte APT-, Flatpak- und Snap-Pakete auflisten
- Bestätigte Deep-Deinstallation mit Vorschau
