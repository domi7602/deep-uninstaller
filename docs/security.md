# Sicherheitskonzept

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

## Portable Archiv-Apps

- Unterstützt werden `.tar.gz`, `.tgz`, `.tar.xz`, `.txz`, `.tar.zst` und `.tzst`.
- Nur fertige Linux-Programme mit einem erkennbaren ELF-Startpunkt.
- Quellcode, reine Installationsskripte, Symlinks, Hardlinks und Sonderdateien werden nicht automatisch installiert.
- Maximale Archivgröße: 512 MiB; maximal entpackte Größe: 2 GiB.
- Die Installation erfolgt ohne Administratorrechte im Home-Verzeichnis.
- **Lokale Apps** zeigt alle verwalteten Installationen, öffnet auf Wunsch den Zielordner und entfernt Programmordner sowie Desktop-Starter.

> Eine Deinstallation mit `purge` ist nicht garantiert umkehrbar. Vor dem Ausführen sollte die Vorschau sorgfältig geprüft werden.
