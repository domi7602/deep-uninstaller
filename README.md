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

## Installation

Fertige `.AppImage`- und `.deb`-Pakete entstehen mit:

```bash
npm install
npm run build:linux
```

Die Dateien liegen anschließend in `release/`.

## Entwicklung

Benötigt Node.js 24 LTS oder neuer.

```bash
npm install
npm run dev
```

## Native Rust-App

Der Rewrite liegt unter `crates/` und startet ohne Electron, Node.js oder WebView:

```bash
cargo run -p deep-uninstaller-ui
```

Benötigt Rust 1.100+ und die GTK-3-Entwicklungsbibliotheken.

```bash
cargo fmt --all
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
```

## Dokumentation

- [Versionsverlauf](docs/CHANGELOG.md)
- [Sicherheitskonzept](docs/security.md)
- [Migration nach Rust](docs/rust-migration.md)

## Lizenz

MIT – siehe [LICENSE](LICENSE).
