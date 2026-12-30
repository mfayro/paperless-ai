# Dokumenteneingang vor Paperless-ngx

Der optionale Eingang liest fertige Scans aus einem eigenen Ordner. Er läuft im Companion-Modus, ohne Chat oder externes Sprachmodell. Bestehende Uploads, der Eingangsordner von Paperless-ngx und das integrierte Archiv bleiben getrennt. Nur Dateien, die diesen neuen Weg nehmen, werden vor dem Import geprüft.

## Einrichtung für einen isolierten Probelauf

1. Einen privaten Arbeitsordner auf einem Dateisystem mit atomarem Umbenennen anlegen. Nur ein Dienst darf ihn verarbeiten. Ausschließlich den Unterordner `incoming` für die Lieferung durch den Scanner freigeben. Scanner schreiben zunächst mit Endung `.part` und benennen erst nach dem Schließen um. Alternativ fertige Dateien atomar in den Eingang verschieben. Weder den Arbeitsordner noch seine Unterordner gleichzeitig durch Paperless-ngx überwachen lassen.
2. Die lokalen PaddleOCR-Modelle passend zur OCR-Konfiguration bereitstellen. Beim ersten Einsatz können fehlende Modelle heruntergeladen werden. Für Offline-Betrieb den Modellcache vorab bestücken. Die lokale Texterkennung benötigt die OCR-Laufzeit auch dann, wenn sonst ein Vision-Modell verwendet wird.
3. Ein Konto mit Sicht auf den relevanten Archivbestand und Leserechten für Aufgaben verwenden. Erst zum Übermitteln wird die Berechtigung zum Hinzufügen benötigt. Die Paperless-ngx-Verbindung stammt aus den Companion-Einstellungen.
4. Eine geschützte JSON-Datei außerhalb des Eingangs bereitstellen und ihren Pfad in `PAPERLESS_AI_INTAKE_CONFIG` angeben. Ohne diese Variable startet der Eingang nicht. Nach dem Neustart zunächst mit künstlichen Belegen und deaktivierter Übermittlung prüfen.

```json
{
  "root": "/spool",
  "intervalSeconds": 60,
  "autoImport": false,
  "accounts": [
    {
      "id": "test",
      "host": "mail.example.invalid",
      "port": 993,
      "username": "sample",
      "folder": "INBOX",
      "auth": "accessToken",
      "credentialFile": "/run/secrets/mail-token",
      "limit": 100
    }
  ]
}
```

Die Konfiguration und Zugangsdaten sind ausschließlich für den Betreiber schreibbar. Ein bis acht Konten oder Ordner mit eindeutigen Kennungen sind möglich. Je Eintrag enthält die separat eingebundene Datei ein Passwort (`password`) oder ein gültiges OAuth-Zugriffstoken (`accessToken`). Die Erneuerung des Mailtokens muss außerhalb des Eingangs erfolgen. Der Dienst liest die Datei beim nächsten Abgleich erneut. Zugangsdaten nie im Lieferordner ablegen.

## Ablauf

- Pro Intervall von 10 bis 3.600 Sekunden wird eine Datei oder ein ausstehender Auftrag verarbeitet. Unterstützt sind PDF, PNG, JPEG und TIFF bis zum kleineren Wert aus dem konfigurierten Uploadlimit und 32 MiB. Versteckte Dateien, Links und unbekannte Endungen bleiben im Lieferordner.
- Nur vollständige OCR mit Text auf jeder Seite, mindestens 0,80 mittlerer Erkennungssicherheit je Seite und 20 bis 200.000 Zeichen kann automatisch weiterlaufen. Auch ein hoher Mittelwert garantiert keine fehlerfreie Belegnummer.
- Die [Duplikatprüfung](mcp.md#dreistufige-duplikatprüfung-im-companion-modus) nutzt sichtbare Originalversionen und Archivtexte. Fehlende Prüfsummen oder leere Archivtexte halten neue Belege zur Prüfung zurück. Ein Vollabgleich liest bis zu 10.000 sichtbare Dokumente pro Beleg. Verdeckte oder zeitgleich eingehende Dokumente können fehlen.
- Ein eindeutiger Verweis wie `Rechnung Nr. 4711` oder `Invoice AB-10595` startet den IMAP-Abgleich über TLS. Im Standardmodus öffnet der Dienst den konfigurierten Ordner mit EXAMINE und liest die neuesten 1 bis 500 Nachrichtenhüllen je Ordner. Er vergleicht nur Betreffwörter lokal. Ohne Inhaltsfreigabe liest er keine Nachrichtentexte und Anhänge. Die Abfrage setzt keine Gelesen-Markierung. Keine Suche mit OCR-Text beim Mailanbieter.
- Nur ein einzelner Treffer in diesem Ausschnitt kann mit `autoImport: true` den Upload auslösen. Eine Nummer im Betreff ist kein Identitätsnachweis. Gleichlautende Nummern bei verschiedenen Absendern können zu Fehlzuordnungen führen. Vertrauenswürdige Ordner eingrenzen und zunächst im Prüfmodus arbeiten. Die Zuordnung bleibt im lokalen Status. Übermittelt wird die Originaldatei unter ihrem Dateinamen, optional mit bestätigten Metadaten. Die weitere Ablage einschließlich Inbox-Tags bestimmt Paperless-ngx.

## Erweiterter Postfachabgleich

Pro Konto aktiviert `"matchContent": true` den Zugriff auf Nachrichten und Anhänge. Ohne dieses Feld bleibt der bisherige Vergleich der Betreffzeilen aktiv. Mit einem kleinen `limit` und einem eigens dafür vorgesehenen Ordner beginnen. Bei jedem Scan werden die letzten Nachrichten dieses Ausschnitts erneut abgerufen, auch wenn der Betreff bereits passt.

- Die IMAP-Verbindung liest Nachrichten mit `BODY.PEEK` und schließt vor der lokalen Auswertung. Der Dienst verarbeitet die Daten im Arbeitsspeicher. Er öffnet keine externen Links und entpackt keine Archive.
- Als Treffer zählen das vollständige Belegnummern-Token im Betreff, im Nachrichtentext einschließlich in Text umgewandelter HTML-Nachrichten, in UTF-8-Textanhängen oder in einer PDF-Textebene. Für PDF ohne Textebene, JPEG, PNG und TIFF wird lokale OCR verwendet. Bei gemischten PDFs kann eine nur teilweise vorhandene Textebene Treffer verdecken. Eingebettete Grafiken und sonstige Dateiformate werden nicht nach Text durchsucht.
- Ein bytegleicher Anhang kann auch ohne erkannte Belegnummer zugeordnet werden. Bei mehreren Nummern bleibt der Scan zur Prüfung liegen. Mehrere Hinweise aus derselben Nachricht zählen gemeinsam als ein Treffer. Treffen mehrere Nachrichten zu, bleibt der Fall offen.
- Grenzen pro Scan sind 8 MiB je Nachricht, insgesamt 32 MiB Nachrichten inklusive MIME-Kodierung, 50 Anhänge und vier OCR-Vorgänge für Anhänge. Pro geprüftem PDF oder OCR-Anhang sind bis zu zehn Seiten zulässig. Eine engere OCR-Grenze bleibt wirksam. Bei erkannten Überschreitungen, unvollständigem Abruf oder unsicherer Anhang-OCR wird der Scan mit `mail_error` zurückgehalten.
- Im Fallstatus zeigt `mail.evidence` die Trefferarten `subject`, `body`, `attachment_text`, `attachment_ocr` oder `attachment_bytes`. Es werden weder Nachrichten noch Anhänge ins Archiv kopiert.

## Persönliches Regelgedächtnis

Mit `"rulesFile": "/rules/approved.json"` auf oberster Ebene der Eingangskonfiguration wird ein eigener Regelsatz für diesen Eingang verbindlich. Der Dienst liest die Datei vor jeder Entscheidung neu. Sie bleibt lokal und übersteht Neustarts. Nur der Betreiber soll sie ändern können. Einen privaten Ordner außerhalb der Scanablage verwenden, die Datei ohne Schreibrecht für Gruppe und andere bereitstellen und Änderungen per atomarem Umbenennen übernehmen. Die Datei darf kein symbolischer Link sein.

Beispiel für einen ausdrücklich bestätigten Ablagewunsch mit vorhandenen IDs des Zielarchivs

```json
{
  "version": 1,
  "rules": [
    {
      "id": "material",
      "approved": true,
      "account": "test",
      "sender": "orders@example.invalid",
      "scanContains": ["Example Supplies", "Invoice"],
      "action": {
        "type": "assign",
        "fields": { "tags": [12], "document_type": 4, "correspondent": 8, "storage_path": 3 }
      }
    }
  ]
}
```

1. Nach einer geprüften Entscheidung die gewünschten Merkmale und IDs als Regel aufnehmen. Mit `approved: false` bleibt sie inaktiv. Eine Nachricht oder ein Scan kann keine Regel anlegen oder bestätigen.
2. Die Kennung des Kontos, die vollständige Absenderadresse und alle Textfragmente im Scan müssen passen. Großschreibung und mehrfacher Leerraum im Scan sind unerheblich. Die Absenderangabe der Nachricht ist kein Echtheitsnachweis. Vertrauenswürdige Ordner und aussagekräftige Textmerkmale verwenden.
3. Im Prüfmodus zuerst `rule`, `revision` und `proposed` in der Statusdatei prüfen. Erst mit separat aktiviertem `autoImport` werden die gewählten IDs beim Upload mitgegeben. Für eine dauerhafte Rückfrage die Aktion durch `{"type":"review"}` ersetzen.
4. Zum Widerruf `approved` auf `false` setzen. Das betrifft zukünftige Vorgänge. Frühere Dokumente und bereits eingereichte Aufträge bleiben erhalten. Den Regelpfad bei einem Widerruf beibehalten, da das Entfernen von `rulesFile` den bisherigen Ablauf ohne Regelpflicht wiederherstellt.

Bei fehlender Übereinstimmung (`no_rule`), mehreren passenden Regeln (`conflicting_rules`), einer Prüfregel (`rule_review`), ungültigen Regeln (`rules_error`) oder geänderter Fassung vor dem Upload (`rules_changed`) erfolgt keine Übermittlung. Höchstens 200 Regeln mit eindeutigen IDs und 256 KiB Dateigröße. Es gibt keine automatische Übernahme von Chat-Erinnerungen oder unbestätigten Vorschlägen.

## Lernregeln und Freigabe

Im Companion-Modus können angemeldete Administratoren unter **Einstellungen → Lernregeln** Vorschläge prüfen und eigene Regeln erstellen. Die Verwaltung ist standardmäßig aus. Zur Einrichtung:

1. Die bisherige Regeldatei sichern. Nur beim ersten Start ohne Datei `{"version":1,"rules":[]}` anlegen. Ein leerer Regelsatz hält alle Eingänge zur Prüfung zurück.
2. Für den Dienst einen privaten, beschreibbaren Ordner (0700) mit der Regeldatei (0600) bereitstellen. Im Container den Ordner einbinden, damit die Datei atomar ersetzt werden kann. Nur eine schreibende Instanz betreiben und parallele externe Änderungen vermeiden.
3. In der Eingangskonfiguration neben `rulesFile` auf oberster Ebene `"ruleEditor": true` setzen. Zunächst mit `"autoImport": false` starten. Ein aktivierter Editor schaltet den automatischen Import nicht ein.

**Aus Korrekturen** berücksichtigt je Dokument den jüngsten Eintrag unter den letzten 100 Änderungen der Kategorie `edit` im Anwendungsverlauf. Dazu können auch Werkzeugaufrufe gehören. Neu hinzugefügte Tags und gesetzte Zuordnungen werden vorgeschlagen. Entfernte Werte, Titel und Volltexte werden nicht in Regeln übernommen. Ausgeblendete und übernommene Vorschläge merkt sich die Anwendung lokal für die letzten 200 Entscheidungen je Konfiguration.

**Vorschlag prüfen** öffnet die Zuordnung. Postfach, Absenderadresse und Textmerkmale selbst ergänzen und die Wirkung prüfen. Alternativ eine neue Regel anlegen oder den Scan zur Prüfung zurückhalten. Ein Entwurf bleibt inaktiv. Erst **Regel freigeben** macht die Regel für künftige Entscheidungen wirksam. Im Prüfmodus bleibt es bei Vorschlägen. Änderungen an aktiven Regeln erneut freigeben oder zuerst widerrufen. Bei einem veralteten Stand die Eingaben sichern und die Ansicht neu laden.

**Widerrufen** deaktiviert die Regel für kommende Entscheidungen. Zum Abschalten der Oberfläche `ruleEditor` entfernen. Bereits aktive Regeln bleiben dabei wirksam. Vor einem Rückwechsel auf eine Version ohne Editor den Schlüssel entfernen und bei Bedarf die gesicherte Regeldatei wiederherstellen.

## Dokumenteneingang

Mit `"reviewDesk": true` auf oberster Ebene der Eingangskonfiguration wird **Einstellungen → Dokumenteneingang** für angemeldete Administratoren des Companion-Modus aktiviert. Standardmäßig aus. Nur mit privatem Arbeitsordner, genau einer schreibenden Instanz und einem Archiv pro Eingang verwenden. Alle Administratoren mit Zugriff auf diese Ansicht sehen diesen Eingang einschließlich der freigegebenen Postfachdaten. Kein gemeinsamer Eingang für getrennte Berechtigungsbereiche.

- **Zu prüfen** zeigt neue zurückgehaltene Fälle. **Scan prüfen** zeigt den Grund, die nach Seiten abrufbare Vorschau und den OCR-Text. Anklicken öffnet die gerenderte Seite. Für einen gefundenen Archivbeleg erscheinen dessen Nummer, Titel, Vorschaubild und Text daneben. Alte Fälle ohne Archivbindung und unlesbare Statusdateien bleiben der manuellen Ordnerprüfung vorbehalten.
- **E-Mail und Anhänge anzeigen** liest nur eine eindeutig zugeordnete Nachricht mit passender Postfachkennung und UID-Gültigkeit erneut, ohne sie als gelesen zu markieren. Standardmäßig nur Betreff und Absender. Mit `matchContent` zusätzlich höchstens 16.000 Zeichen Nachrichtentext, Typ und Größe von maximal 50 Anhängen, kurze Textauszüge und begrenzte Vorschauen (bis zu vier PDF-Texte und vier gerenderte Bilder). Keine HTML-Ausführung, externen Bilder oder Originaldownloads.
- **Zurückstellen** verschiebt den ganzen Fall nach `deferred`. **Wieder vorlegen** verschiebt ihn zurück. Kein Löschen und kein automatisches Wiederholen. **Identische Dateien** bleibt schreibgeschützt.
- **Import freigeben** übernimmt nach Bestätigung das Original und die ausgewählten vorhandenen Metadaten. Diese einzelne manuelle Entscheidung sendet auch bei ausgeschaltetem automatischen Import. Bei gleichem oder ähnlichem Text eine abweichende Fassung ausdrücklich bestätigen. Bytegleiche Originale, unvollständiger Archivvergleich, veränderte Dateien, ein aktiver Auftrag und technische Fehler sperren den Import. Bei unklarer Antwort zuerst den aktiven Auftrag und das Zielarchiv prüfen. Ein angenommener Auftrag gilt erst nach Bestätigung der Originalprüfsumme als importiert.
- Mit aktiviertem Regeleditor lassen sich die gewählten Zuordnungen nach Auftragserteilung in den Editor übernehmen. Die Bedingungen prüfen und ergänzen. Speichern oder Freigeben sind separate Entscheidungen. Keine automatische Aktivierung.

**Datenschutz und Rückweg.** Der aktivierte Eingang speichert für neue Prüffälle auch OCR-Text (bis zu 200.000 Zeichen) in der privaten Statusdatei. Mailinhalte werden für die Vorschau bei Bedarf abgerufen und nicht in der Statusdatei gespeichert. Vor einer Änderung der Postfachkonfiguration offene Fälle prüfen. Zum Abschalten `reviewDesk` entfernen, vor einem Versionswechsel die Ordner sichern. Bereits gespeicherte Texte und zurückgestellte Fälle bleiben erhalten. Ausstehende Übertragungen zuerst abgleichen.

## Kontrolle und Rückweg

Jeder Fall enthält die Originaldatei und eine lokale `status.json`. Zum Prüfen diese Dateien im geschützten Arbeitsordner öffnen. Betreff, Nachrichtentext und OCR-Volltext werden im Status nicht gespeichert. Bei einem eindeutigen Treffer verweisen Kontokennung, UIDVALIDITY und UID auf die Nachricht im konfigurierten Ordner. Diese Zuordnung gilt nur bei unveränderter Ordnerkonfiguration und UIDVALIDITY.

| Ordner | Bedeutung |
| --- | --- |
| `duplicates` | Identisches Original vorhanden. Dokument-ID prüfen. |
| `review` | Prüfmodus, Texttreffer, unzureichende OCR, fehlende oder mehrdeutige Zuordnung, Fehler oder abgewiesener Auftrag. |
| `active` | In Arbeit. Bei `pending` fragt der nächste Durchlauf den Auftrag ab und verifiziert die Prüfsumme. |
| `completed` | Auftrag und Originalversion im Archiv bestätigt. |

Bei unbekanntem Übertragungsergebnis, fehlender Statusdatei, Wechsel des Zielarchivs oder abweichender Prüfsumme bleibt der Eingang blockiert. Vor dem manuellen Verschieben des gesamten aktiven Fallordners den Eingang anhalten und Aufträge sowie Archivbestand prüfen. Keine blinde Wiederholung. Eine geprüfte neue Fassung kann separat über den vorhandenen Einzelupload eingereicht werden.

Die Originale bleiben auch nach erfolgreichem Import erhalten. Zugriff, Speicherkapazität, Aufbewahrung und Sicherung dieses Ordners separat planen. Zum Abschalten die Umgebungsvariable entfernen und die Anwendung neu starten. Bereits übermittelte Dokumente bleiben im Archiv.
