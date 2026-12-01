# Migration nach Rust

## Ziel

Deep Uninstaller wird zu einer vollständig nativen Linux-Anwendung:

- **Rust** für Systemlogik, Paketmanager, Dateioperationen und Tests
- **GTK 3** für die Oberfläche, passend zu Linux Mint/Cinnamon
- keine Electron-, Node.js- oder WebView-Schicht zur Laufzeit

Die bestehende TypeScript-Version bleibt während der Migration erhalten. Erst nach funktionaler Gleichwertigkeit wird sie entfernt.

## Architektur

```text
crates/
  deep-uninstaller-core/   # GTK-freie Systemlogik
    command.rs             # sichere Prozessaufrufe ohne Shell
    models.rs              # gemeinsame Datenmodelle
    packages.rs            # dpkg, Flatpak, Snap
    protection.rs          # geschützte Pakete und Namensvalidierung
    preview.rs             # signierte Deinstallationsvorschauen
    leftovers.rs           # Benutzerdaten erkennen und sicher entfernen
    repositories.rs        # Drittanbieter-Paketquellen
    residues.rs            # dpkg-Rückstände im Zustand rc
    autoremove.rs          # verwaiste APT-Abhängigkeiten
    local_installer.rs     # portable Archiv-Apps
  deep-uninstaller-ui/     # GTK-3-Oberfläche
```

## Sicherheitsinvarianten

Diese Regeln werden aus der Electron-Version übernommen und dürfen nicht aufgeweicht werden:

1. Externe Befehle laufen ohne Shell (`shell: false`-Äquivalent).
2. Paketnamen, Paket-IDs und Dateipfade werden validiert.
3. Kritische Systempakete sind gesperrt.
4. maximal 25 Pakete pro Deinstallationsvorschau
5. administrative Aktionen ausschließlich über `pkexec`
6. Benutzerdaten nur nach ausdrücklicher Auswahl löschen
7. Löschpfade müssen innerhalb der erlaubten Home-/Systemverzeichnisse liegen
8. Symlinks dürfen nicht aus dem geschützten Bereich herausführen
9. Archiv-Inhalte werden vor der Installation geprüft; keine Installationsskripte ausführen
10. Vorschauen werden vor der Ausführung neu berechnet und verglichen

## Phasen

1. **Fundament** – Workspace, Fehlerbehandlung, sicherer Command-Runner, Modelle, Schutzregeln
2. **Paketliste** – dpkg/Flatpak/Snap lesen, Desktop-Metadaten und Icons, Suche und Filter
3. **Deinstallation** – Vorschau, Root-Schritte, Fortschritt, Protokoll und Fehlerbehandlung
4. **Bereinigung** – Rückstände, Paketquellen, Autoremove und APT-Cache
5. **Lokale Apps** – Archivprüfung, Installation, Manifeste und Entfernung
6. **Oberflächen-Parität** – Dialoge, Tastaturkürzel, Mehrfachauswahl und Detailansicht
7. **Abschluss** – Tests, Paketierung, Dokumentation und Entfernung der Electron-Dateien

## Entwicklung

```bash
cargo fmt --all
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
cargo run -p deep-uninstaller-ui
```
