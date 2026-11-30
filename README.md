# Deep Uninstaller

Electron-basierter Paket-Uninstaller für Linux Mint. Die App listet installierte APT-, Flatpak- und – sofern vorhanden – Snap-Pakete auf und unterstützt eine bestätigte Deep-Deinstallation.

Seit 0.3.0 erkennt die App zusätzlich Drittanbieter-Paketquellen in `/etc/apt/sources.list.d` samt zugehöriger Schlüssel. Sie zeigt, welche installierten Pakete eine Quelle nutzen, und entfernt nur ausdrücklich ausgewählte Quelldateien – gemeinsam genutzte Schlüssel bleiben erhalten.

Seit 0.4.0 findet sie außerdem Pakete im dpkg-Zustand `rc` (deinstalliert, aber Datenbankeintrag oder Konfiguration noch vorhanden). Angezeigt werden nur paketregistrierte Dateien; eigene Dateien unter `~/.config` und `~/.local/share` bleiben unberührt.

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
chmod +x "Deep Uninstaller-0.4.0.AppImage"
./"Deep Uninstaller-0.4.0.AppImage"
```

Installieren der Debian-Datei:

```bash
sudo apt install ./deep-uninstaller_0.4.0_amd64.deb
```

## Oberflächentest

`npm run check:ui` testet die **installierte** Version von Deep Uninstaller. Mit `npm run check:ui:build` wird der aktuelle Projektstand gebaut und ohne Installation getestet. Beide Varianten benötigen eine aktive Linux-Desktopsitzung, `agent-desktop` im PATH und das installierte APT-Paket `google-chrome-stable`.

Der Test startet eine eigene App-Instanz mit temporärem Profil, sucht Chrome, öffnet die APT-Vorschau, prüft die Paketliste und die deaktivierte Bestätigung und bricht den Dialog ab. Danach vergleicht er den Paketstatus mit dem Ausgangszustand. Die Suche nutzt kurz Electrons lokale Debug-Schnittstelle; die Testinstanz wird am Ende beendet.

## Sicherheitskonzept

- Die Renderer-Oberfläche hat keinen direkten Node.js-Zugriff.
- Systembefehle laufen nur im kontrollierten Hauptprozess.
- Paketnamen und Datenpfade werden validiert.
- Kritische Systempakete sind gesperrt.
- Vor jeder Deinstallation wird eine APT-Simulation angezeigt.
- Administrative Aktionen laufen ausschließlich über `pkexec`.
- Benutzerdaten werden nur nach ausdrücklicher Auswahl gelöscht.
- Paketquellen werden anhand der Quelldateien neu bestimmt; der Renderer kann keine eigenen Pfade einschleusen.
- Gelöscht werden nur Dateien in `sources.list.d` und Schlüssel in den bekannten Keyring-Verzeichnissen, die keine andere Quelle mehr nutzt.

> Eine Deinstallation mit `purge` ist nicht garantiert umkehrbar. Vor dem Ausführen sollte die Vorschau sorgfältig geprüft werden.
