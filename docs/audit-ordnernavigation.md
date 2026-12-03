# AIdesk – Ordnernavigation und Löschdialoge

Stand der Ausgangsprüfung: Apple-App 0.21.0 und Server nach dem Merge von #356. Untersucht wurden die Navigation in der Arbeitsliste, die Aktionen in Listen und Detailansichten sowie der Umgang mit gespeicherten und konkurrierenden Entwürfen.

| Priorität | Beobachtung | Auswirkung |
| --- | --- | --- |
| Hoch | „Wiedervorlagen“ ersetzte per Umschalter den Posteingang. Spam öffnete ein separates Fensterblatt. Lokale Entwürfe standen in der Arbeitsliste. | Drei unterschiedliche Navigationsmuster für fachlich gleichartige Ziele. Der Projektrahmen war bei einem Wechsel schwer erkennbar. |
| Hoch | „Endgültig löschen“ war direkt in der Ticketansicht erreichbar. Der Server kannte Spam und die unmittelbare datenschutzrechtliche Löschung, aber keinen wiederherstellbaren Papierkorb. | Nach einem versehentlichen Löschen konnte ein Operator das Ticket nicht selbst wiederherstellen. |
| Hoch | Der Entwurfsdialog definierte zwar eine Aktion mit Cancel-Rolle, verwendete aber eine adaptive SwiftUI-Dialogdarstellung. Der Nutzer berichtete, dass keine sichtbare Abbruchschaltfläche erschien. | Wer den Entwurf behalten wollte, musste gegebenenfalls wissen, wie sich das Fensterblatt oder Popover schließen lässt. |
| Hoch | „Version dieses Geräts verwerfen“ löste den Konflikt sofort zugunsten der Serverversion auf. | Beim Verlust der letzten lokalen Fassung fehlte ein eigener Abbruchpunkt. |
| Mittel | Der Posteingang bot Aktionen per Wischgeste und Kontextmenü an. Spam verfügte bereits über Wiederherstellung und bestätigte endgültige Löschung. | Diese funktionierenden Wege müssen mit Maus, Touch und Tastatur auch nach der Umstellung erreichbar bleiben. |

Die Ausgangsbefunde lassen sich in [WorklistView.swift](https://git.schmieder.eu/fabian/aidesk-apple/src/tag/v0.21.0/AIdesk/WorklistView.swift), [ComposeSheet.swift](https://git.schmieder.eu/fabian/aidesk-apple/src/tag/v0.21.0/AIdesk/ComposeSheet.swift) und [SpamView.swift](https://git.schmieder.eu/fabian/aidesk-apple/src/tag/v0.21.0/AIdesk/SpamView.swift) nachvollziehen.

## Abnahmekriterien

- Posteingang, Wiedervorlagen, Entwürfe, Spam und Papierkorb sind eindeutige Ziele. Der Projektfilter und die Zuordnung zum richtigen Server bleiben beim Ordnerwechsel erhalten.
- „In den Papierkorb“ lässt den Nachrichtenverlauf und die vorherige Einordnung wiederherstellbar. Tickets im Papierkorb verlassen die aktive Bearbeitung, die Suche und die Wiedervorlagen.
- Wiederherstellen und endgültiges Löschen haben unterscheidbare Beschriftungen. Vor einem endgültigen Löschen ist „Abbrechen“ sichtbar. Ein Abbruch sendet keinen Löschauftrag.
- Ein älterer Server ohne Papierkorb darf durch die neue Standardaktion keine sofortige Löschung auslösen.
- Die Aufbewahrungsfrist wird einmal auf dem Server eingestellt. Ausgangswert sind 30 Tage ab dem Verschieben. Eine verkürzte Frist kann schon abgelegte Tickets beim nächsten Bereinigungslauf erfassen.
- Eine manuelle oder automatische endgültige Löschung prüft den aktuellen Zustand erneut. Wiederhergestellte Tickets und gemeinsam referenzierte Dateien bleiben geschützt.

## Verhalten des Servers

Die Löschfrist gilt für alle Projekte einer Installation. Der Eigentümer stellt sie in der Weboberfläche unter **Einstellungen → Limits und Steuerung → Aufbewahrungsfrist im Papierkorb** ein. Zulässig sind 1 bis 3650 Tage. Die Frist beginnt mit dem Verschieben des einzelnen Tickets. Der Hintergrunddienst prüft fällige Tickets in Intervallen von 15 Minuten und arbeitet sie in Gruppen ab. Eine Verkürzung wirkt auch auf bereits abgelegte Tickets.

Beim Wiederherstellen bleiben Status, bisherige Spam-Einordnung, Wiedervorlage und Nachrichtenverlauf erhalten. Gespeicherte Antwortentwürfe erscheinen erneut in der Synchronisation. Ausgehende Nachrichten, deren Versand vor der Übergabe an den Mailanbieter gestoppt wurde, gehen durch das Wiederherstellen nicht automatisch hinaus.

Für das Lesen gilt das Leserecht des jeweiligen Projekts. Verschieben, Wiederherstellen und endgültiges Löschen erfordern das Recht zur Datenlöschung. Eine bereits geöffnete Löschbestätigung gilt ausschließlich für den damaligen Papierkorbeintrag. Wurde ein Ticket inzwischen wiederhergestellt und erneut abgelegt, lehnt der Server die alte Bestätigung ab. Endgültige Löschungen werden im Löschjournal erfasst, damit sie nach dem Einspielen einer Sicherung erneut angewendet werden können.

## Prüfnachweise

- Integrationstests mit PostgreSQL prüfen Projektzugriff, Wiederherstellung, veraltete Bestätigungen, Fristablauf, Löschjournal und gemeinsam genutzte Anhänge. [Papierkorbtests](../tests/trash.test.ts)
- Der Synchronisationstest öffnet einen gespeicherten Antwortentwurf, verschiebt das Ticket in den Papierkorb und prüft nach der Wiederherstellung, dass der Client den vollständigen Entwurf mit seinem vorhandenen Text wieder erhält. [Entwurfssynchronisation](../tests/operator-drafts.test.ts)
- Der API-Vertragstest verwendet die Anmeldedaten eines gekoppelten Geräts und echte Serverantworten für Verschieben und Wiederherstellen. [Vertragsprüfung](../tests/e2e/contract.spec.ts)
