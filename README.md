<p align="center"><img src="resources/icon.png" width="96" alt="Deep Uninstaller"></p>

<h1 align="center">Deep Uninstaller</h1>

<p align="center">Sicherer Paket-Uninstaller für Linux Mint – APT, Flatpak, Snap und Reste.</p>

## Funktionen

- Listet installierte **APT-, Flatpak- und Snap-Pakete** in einer Oberfläche
- **Deep-Deinstallation** mit vollständiger Vorschau – bis zu 25 Pakete gleichzeitig
- Findet **dpkg-Reste** im Zustand `rc` und verwaiste Abhängigkeiten (`autoremove`)
- Erkennt **Drittanbieter-Paketquellen** und entfernt nur ausdrücklich ausgewählte Quelldateien
- Installiert **portable Archive** (`.tar.gz`, `.tar.xz`, `.tar.zst`) ohne Root im Home-Verzeichnis
- Schützt kritische Systempakete, administrative Aktionen laufen über `pkexec`
- Filtert Linux-Mint-Standardprogramme und bietet Tastaturkürzel für die Suche

## Welche Variante soll ich verwenden?

| Variante | Zweck | Einstieg |
| --- | --- | --- |
| Native Rust-/GTK-App | Neuer Desktop-Client ohne Electron | `cargo run -p deep-uninstaller-ui` |
| Electron-/React-App | Bestehende Variante mit AppImage- und DEB-Build | `npm run dev` |

Beide Implementierungen befinden sich im selben Repository. Der Funktionsumfang muss nicht identisch sein; die [Rust-Migration](docs/rust-migration.md) dokumentiert den Übergang.

## Vor einer Deinstallation

1. Suche das Paket und prüfe die vollständige Vorschau einschließlich Abhängigkeiten.
2. Kontrolliere, ob persönliche Daten, Konfigurationen oder Paketquellen betroffen sind.
3. Bestätige nur die ausdrücklich gewünschten Änderungen. Erstelle bei wichtigen Systemen vorher ein Backup.
4. Brich bei unerwarteten Paketlisten oder Meldungen des Paketmanagers ab.

Schutzmechanismen ersetzen keine Datensicherung. Starte nicht die gesamte Oberfläche als Root. Mehr Details: [Sicherheitskonzept](docs/security.md).

## Installation

Fertige `.AppImage`- und `.deb`-Pakete entstehen mit:

```bash
npm ci
npm run build:linux
```

Die Dateien liegen anschließend in `release/`.

## Entwicklung

Benötigt Node.js 24 LTS oder neuer.

```bash
npm ci
npm run dev
```

## Native Rust-App

Der Rewrite liegt unter `crates/` und startet ohne Electron, Node.js oder WebView:

```bash
cargo run -p deep-uninstaller-ui
```

Als Benutzer-App inklusive Menüeintrag installieren:

```bash
cargo build --release -p deep-uninstaller-ui
install -Dm755 target/release/deep-uninstaller-ui "$HOME/.local/bin/deep-uninstaller"
install -Dm644 resources/icon.png "$HOME/.local/share/icons/hicolor/512x512/apps/deep-uninstaller.png"
install -Dm644 deep-uninstaller.desktop "$HOME/.local/share/applications/deep-uninstaller.desktop"
update-desktop-database "$HOME/.local/share/applications"
```

Benötigt Rust 1.100+ und die GTK-3-Entwicklungsbibliotheken.

```bash
cargo fmt --all
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
```

## Projektstruktur und Prüfungen

- [crates/deep-uninstaller-core/](crates/deep-uninstaller-core/): native Kernlogik.
- [crates/deep-uninstaller-ui/](crates/deep-uninstaller-ui/): native GTK-Oberfläche.
- [src/](src/): Electron-/React-Implementierung.
- [scripts/](scripts/): Prüfskripte für die Electron-Variante.

Für Electron stehen `npm run typecheck`, `npm run check` und `npm run check:ui` bereit. Die Rust-Prüfungen stehen im vorangegangenen Abschnitt. Administrative Aktionen nur in einer Testumgebung oder mit entbehrlichen Paketen ausprobieren.

## Dokumentation

- [Versionsverlauf](docs/CHANGELOG.md)
- [Sicherheitskonzept](docs/security.md)
- [Migration nach Rust](docs/rust-migration.md)

## Lizenz

MIT – siehe [LICENSE](LICENSE).
