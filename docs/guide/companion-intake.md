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
- Ein eindeutiger Verweis wie `Rechnung Nr. 4711` oder `Invoice AB-10595` startet den IMAP-Abgleich über TLS. Der Dienst öffnet den konfigurierten Ordner mit EXAMINE und liest die neuesten 1 bis 500 Nachrichtenhüllen je Ordner. Er vergleicht nur Betreffwörter lokal. Keine Nachrichtentexte oder Anhänge, keine Markierung als gelesen. Keine Suche mit OCR-Text beim Mailanbieter.
- Nur ein einzelner Treffer in diesem Ausschnitt kann mit `autoImport: true` den Upload auslösen. Eine Nummer im Betreff ist kein Identitätsnachweis. Gleichlautende Nummern bei verschiedenen Absendern können zu Fehlzuordnungen führen. Vertrauenswürdige Ordner eingrenzen und zunächst im Prüfmodus arbeiten. Die Zuordnung bleibt im lokalen Status. Übermittelt wird nur die Originaldatei unter ihrem Dateinamen. Die weitere Ablage einschließlich Inbox-Tags bestimmt Paperless-ngx.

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
