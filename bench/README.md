# Geschwindigkeitsvergleich

Gemessen wird ein lokales Formular mit Chromium Headless Shell 161.0.8219.4 auf macOS mit Apple Silicon. Der Code des Formulars verzögert die Begrüßung jedes Gastes per `setTimeout` um 30 ms. UI-Eingaben, der Inhalt des Ergebnisses und der Zeitablauf sind Teil der Aufgabe.

## Zehn Einträge im selben Tab

`./run.sh series` vergleicht den vorkompilierten [Blood-Treiber](../series.blood), einen [TypeScript-Treiber direkt am Chrome DevTools Protocol](direct.ts) und [Playwright Core 1.66.1](series.mjs). Alle drei erhalten die beiden zusätzlichen Chromium-Optionen für schnelle Frames. Der TypeScript-Treiber verwendet dieselbe DOM-Prüfung aus Blood, entsprechende Protokollaufrufe und denselben Beobachter für Ergebnisfolgen. Der Vergleich mit ihm ist aussagekräftiger für den Einfluss der Laufzeit als der Vergleich mit der umfangreicheren Playwright-Bibliothek.

Die [Rohdaten](series.json) enthalten Zeiten in Millisekunden pro zehn Einträge. Für jede Variante wird jede der sechs möglichen Startreihenfolgen einmal verwendet. Jeder neue Prozess führt zuerst zehn Eingaben zum Aufwärmen aus. Dann werden fünf Serien zu zehn Einträgen gemessen. Pro Feld ergeben sich 30 Serien und 300 geprüfte Ergebnisse. Browserstart und Navigation vor dem Aufwärmen werden nicht mitgemessen. Die aktive Seite wird innerhalb des Prozesses wiederverwendet.

| Messung | Bedeutung |
| --- | --- |
| serial | Auf jede der zehn Antworten warten, bevor die nächste Eingabe beginnt. |
| pipeline | Der Beobachter startet vor der ersten Eingabe. Eingabe und Klick folgen je Gast in Reihenfolge, die Wartezeiten dürfen sich überlappen. Jede Antwort muss in der richtigen Reihenfolge sichtbar im DOM ankommen. |
| instant | Separate temporäre Kopie ohne künstliche Verzögerung, um den Aufwand von Eingaben und Prüfungen zu messen. Die Referenzdatei bleibt unverändert. |
| virtual | Chromium pausiert die virtuelle Uhr. Nach jedem Klick rückt die simulierte Zeit um 50 ms vor. Die angegebene Messdauer ist die reale Laufzeit dieses simulierten Tests. |

Lokale Mediane in Millisekunden pro zehn Einträge am 25.12.2026.

| Variante | Blood | Direktes TypeScript | Playwright 1.66.1 |
| --- | ---: | ---: | ---: |
| serial | 327,62 | 330,21 | 384,78 |
| pipeline | 40,87 | 44,14 | 83,36 |
| instant | 10,06 | 15,36 | 57,19 |
| virtual | 11,24 | 14,26 | 53,38 |

Die Umstellung der Reihenfolge von seriell auf überlappend hat bei unabhängigen Vorgängen den größten Einfluss. Der kleinere Abstand zwischen Blood und direktem TypeScript umfasst weiterhin verschiedene Laufzeitbibliotheken und Implementierungen. Die Messung isoliert keinen allgemeinen Sprachvorteil.

Für den Vergleich mit realen Nutzern sind die ersten beiden Varianten relevant. Überlappung geht nur, wenn der nächste Schritt nicht von der vorherigen Antwort abhängt. Bei einer Anmeldung kann man beispielsweise erst nach Erfolg den geschützten Bereich öffnen. Die verkürzte Gesamtzeit einer Serie sagt nichts über die Latenz der einzelnen Serverantwort aus.

Die virtuelle Uhr ist experimentell und nur für lokale Chromium-Tests gedacht. Ein erster Versuch mit 31 ms virtuellem Fortschritt verfehlte sporadisch die Antwort. Die Messung verwendet 50 ms für alle drei Treiber und wartet auf Chromiums Bestätigung über den Ablauf des Zeitbudgets. Im pausierten Modus werden unerfüllte Bedingungen unmittelbar gemeldet. Vor weiteren Navigationen eine neue Browserinstanz starten.

## Vorherige Einzelmessungen

- [Erste Messung](baseline.json) vor der Optimierung mit je 40 Wiederholungen im offenen Tab.
- [Mit Navigation](results.json) und [ohne Navigation](in-place.json) nach Überlappung von Hover und Stabilitätsprüfung. Je sechs Prozesse mit einem Aufwärmdurchlauf und zehn Messungen. Ohne Navigation wechselt der eingegebene Name, damit ein früherer Erfolg nicht versehentlich zählt.
- `./run.sh bench` und `./run.sh in-place` aktualisieren diese beiden Dateien. Der zusätzliche Kaltstarttest misst bei zwölf Aufrufen vom Prozessstart bis zum Ende einschließlich Aufräumen. Das Blood-Programm ist vorkompiliert.

Der Modus `BLOOD_FAST_FRAMES=1` verwendet `--disable-frame-rate-limit` und `--run-all-compositor-stages-before-draw`. Das kann CPU-Last und Animationsverhalten verändern. Die Zeitwerte sind lokale Messungen auf einer kleinen Seite. Sie sind keine allgemeine Leistungszusage für andere Anwendungen, Browser oder Geräte.
