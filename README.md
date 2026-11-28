# Deep Uninstaller

Electron-basierter Paket-Uninstaller für Linux Mint. Die App listet installierte APT-, Flatpak- und – sofern vorhanden – Snap-Pakete auf und unterstützt eine bestätigte Deep-Deinstallation.

Getestet unter Linux Mint 22.3 Zena mit X-Cinnamon. Linux-Mint-Standardprogramme werden mit einem eigenen Filter und Badge gekennzeichnet.

## Entwicklung

Benötigt Node.js 24 LTS oder neuer.

```bash
npm install
npm run dev
```

## Build

```bash
npm run build
npm run build:linux
```

Die fertigen Pakete entstehen in `release/`:

- `*.AppImage` – portable Anwendung
- `*.deb` – Installation über das Linux-Mint-Paketmanagement

Starten der AppImage:

```bash
chmod +x "Deep Uninstaller-0.2.0.AppImage"
./"Deep Uninstaller-0.2.0.AppImage"
```

Installieren der Debian-Datei:

```bash
sudo apt install ./deep-uninstaller_0.2.0_amd64.deb
```

## Sicherheitskonzept

- Die Renderer-Oberfläche hat keinen direkten Node.js-Zugriff.
- Systembefehle laufen nur im kontrollierten Hauptprozess.
- Paketnamen und Datenpfade werden validiert.
- Kritische Systempakete sind gesperrt.
- Vor jeder Deinstallation wird eine APT-Simulation angezeigt.
- Administrative Aktionen laufen ausschließlich über `pkexec`.
- Benutzerdaten werden nur nach ausdrücklicher Auswahl gelöscht.

> Eine Deinstallation mit `purge` ist nicht garantiert umkehrbar. Vor dem Ausführen sollte die Vorschau sorgfältig geprüft werden.
