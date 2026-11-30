# Deep Uninstaller

Electron-basierter Paket-Uninstaller für Linux Mint. Die App listet installierte APT-, Flatpak- und – sofern vorhanden – Snap-Pakete auf und unterstützt eine bestätigte Deep-Deinstallation.

Seit 0.3.0 erkennt die App zusätzlich Drittanbieter-Paketquellen in `/etc/apt/sources.list.d` samt zugehöriger Schlüssel. Sie zeigt, welche installierten Pakete eine Quelle nutzen, und entfernt nur ausdrücklich ausgewählte Quelldateien – gemeinsam genutzte Schlüssel bleiben erhalten.

Seit 0.4.0 findet sie außerdem Pakete im dpkg-Zustand `rc` (deinstalliert, aber Datenbankeintrag oder Konfiguration noch vorhanden). Angezeigt werden nur paketregistrierte Dateien; eigene Dateien unter `~/.config` und `~/.local/share` bleiben unberührt.

Seit 0.5.0 können bis zu 25 Pakete gleichzeitig ausgewählt und in einer gemeinsamen Vorschau tief deinstalliert werden. Die Auswahl bleibt über Seiten und Filter hinweg erhalten; geschützte Pakete lassen sich nicht auswählen.

Version 0.5.1 korrigiert außerdem die Kopfzeile: Titel und Untertitel werden wieder zuverlässig untereinander dargestellt.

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
chmod +x "Deep Uninstaller-0.5.1.AppImage"
./"Deep Uninstaller-0.5.1.AppImage"
```

Installieren der Debian-Datei:

```bash
sudo apt install ./deep-uninstaller_0.5.1_amd64.deb
```

## Oberflächentest

`npm run check:ui` testet die **installierte** Version von Deep Uninstaller. Mit `npm run check:ui:build` wird der aktuelle Projektstand gebaut und ohne Installation getestet. Beide Varianten benötigen eine aktive Linux-Desktopsitzung, `agent-desktop` im PATH und das installierte APT-Paket `google-chrome-stable`.

Der Test startet eine eigene App-Instanz mit temporärem Profil, wählt Deep Uninstaller und Chrome aus, prüft die gemeinsame Mehrfach-Vorschau und bricht sie ab. Anschließend prüft er auch die Einzelvorschau für Chrome. Beide Bestätigungen müssen ohne Häkchen gesperrt sein; danach vergleicht er die Paketstatus beider Pakete mit dem Ausgangszustand. Die Suche nutzt kurz Electrons lokale Debug-Schnittstelle; der Test prüft außerdem, dass Kopfzeilentitel und Untertitel untereinander stehen. Die Testinstanz wird am Ende beendet.

## Sicherheitskonzept

- Die Renderer-Oberfläche hat keinen direkten Node.js-Zugriff.
- Systembefehle laufen nur im kontrollierten Hauptprozess.
- Paketnamen und Datenpfade werden validiert.
- Kritische Systempakete sind gesperrt.
- Eine Mehrfachauswahl ist auf maximal 25 Pakete begrenzt.
- Vor jeder Deinstallation wird eine APT-Simulation angezeigt.
- Administrative Aktionen laufen ausschließlich über `pkexec`.
- Benutzerdaten werden nur nach ausdrücklicher Auswahl gelöscht.
- Paketquellen werden anhand der Quelldateien neu bestimmt; der Renderer kann keine eigenen Pfade einschleusen.
- Gelöscht werden nur Dateien in `sources.list.d` und Schlüssel in den bekannten Keyring-Verzeichnissen, die keine andere Quelle mehr nutzt.

> Eine Deinstallation mit `purge` ist nicht garantiert umkehrbar. Vor dem Ausführen sollte die Vorschau sorgfältig geprüft werden.
