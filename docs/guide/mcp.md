# AI agents (MCP server)

← [Documentation](README.md)

Paperless-AI has an MCP server (Model Context Protocol): AI assistants and agents – Claude, Hermes, OpenCode, Cursor, your own agents – search your documents, read them, ask questions about them and, if you allow it, change, delete or add them. You decide for each API key what an agent may do.

## Setting it up

1. *Settings → API keys → New key*. Pick a starting point such as **AI agent, reading** (MCP, read documents, ask & chat) or tick the permissions yourself (see below). Optional: limit the key to some libraries, let it expire, limit its requests per minute.
2. After *Create key*, the dialog shows the configuration for both kinds of clients, ready to copy.
3. Put it into your client.

### Clients that speak MCP over HTTP (Claude Code, Cursor, OpenCode …)

Address `https://paperless-ai.example.com/mcp`, the key as Bearer token:

```json
{
  "mcpServers": {
    "paperless-ai": {
      "type": "http",
      "url": "https://paperless-ai.example.com/mcp",
      "headers": { "Authorization": "Bearer pai_…" }
    }
  }
}
```

Claude Code: `claude mcp add --transport http paperless-ai https://paperless-ai.example.com/mcp --header "Authorization: Bearer pai_…"`

### Clients that start a local program (stdio – Claude Desktop, Hermes …)

Download the bridge from your instance – `https://paperless-ai.example.com/mcp/bridge.mjs`, also linked in the key dialog – and let the client start it (Node.js 18 or newer, nothing else):

```json
{
  "mcpServers": {
    "paperless-ai": {
      "command": "node",
      "args": ["/path/to/paperless-ai-mcp.mjs"],
      "env": { "PAPERLESS_AI_URL": "https://paperless-ai.example.com", "PAPERLESS_AI_API_KEY": "pai_…" }
    }
  }
}
```

Instead of the environment: `--url …`, `--key …` or `--key-file <file>` (`PAPERLESS_AI_API_KEY_FILE`), e.g. for a Docker secret. When the agent runs on the same host as the container: `docker exec -i -e PAPERLESS_AI_API_KEY=pai_… paperless-ai node dist/server/cli.js mcp`.

## Tools

The agent only sees the tools its key may use.

| Tool | What it does | Needs |
| --- | --- | --- |
| `search_documents` | Search with words and the [search syntax](search-and-metadata.md) (`tag:`, `correspondent:`, `created:2024` …), filters, pages | Read documents |
| `get_document` | Metadata, custom fields and the text of a document (long texts in parts) | Read documents |
| `list_labels` | Tags, correspondents, document types or custom fields with their numbers of documents | Read documents |
| `list_libraries` | The libraries and the role in each (built-in archive) | Read documents |
| `ask_documents` | A question answered from the documents with sources, like [Ask your archive](ask-your-archive.md) | Ask & chat |
| `find_similar_passages` | Search by meaning (the AI index) | Ask & chat |
| `update_document` | Title, date, correspondent, type, tags, custom fields, ASN – by name | Change documents (new labels: also Manage labels) |
| `delete_document` | Into the trash | Delete documents |
| `upload_document` | Add a file (base64), with the AI analysis | Upload documents |

Changes made through the standard document tools appear in the change log of the document under the key's user and can be undone there. `ask_documents` and `find_similar_passages` need *Ask your archive* to be switched on.

### Additional companion tools in this fork

These tools require a configured Paperless-ngx backend, a personal key with `mcp` and `read`, and the extra permissions below. Only administrators can issue keys with `mcpFiles` or `mcpNotes`. Neither is selected by a preset. After changing keys refresh tool discovery in the client.

| Tool | Input and output | Extra scopes |
| --- | --- | --- |
| `get_document_content` | `id`, optional `offset` and `max_length` (1–100000, default 20000). Follow `next_offset` while truncated. | None |
| `download_document` | `id`, optional `original` (default false). Eingebettete Datei mit Größenangabe, standardmäßig bis 25 MiB. | `mcpFiles` |
| `get_document_thumbnail` | `id`. Native MCP image up to 2 MiB (PNG, JPEG or WebP). | `mcpFiles` |
| `list_document_notes` | `document_id`. Returns note IDs, text and creation time when present. | `mcpNotes` |
| `add_document_note` | `document_id`, `note` (1–10000 characters after trimming). Read back before retrying. | `mcpNotes`, `write` |
| `delete_document_note` | `document_id`, `note_id`. Permanent removal. | `mcpNotes`, `delete` |

The companion negotiates API versions via `/api/ui_settings/`. Allow the service account to view UI settings as well as documents. Access to metadata for search results requires the corresponding read permissions.

Notes use the shared Paperless-ngx identity and bypass the local undo history. These scopes only gate the new MCP tools. Other interfaces retain their existing rights. The delete scope also permits document deletion. Avoid granting it for routine review. Files can be larger than the client accepts after base64 encoding. See the [release checklist](release-handoff.md) before considering a client migration.

### Companion management

All tools below require `mcp` and `read`. Only administrators can grant the additional `mcpManage` permission. This new permission is excluded from presets. For notes, the optional user field contains a username or numeric ID when returned by the backend.

| Tool | Additional permissions | Contract |
| --- | --- | --- |
| `get_instance_info` | None | API and server versions when known, visible document count. Mit `mcpManage` zusätzlich Konto-ID, Benutzername und verfügbare Statistiken. |
| `get_task_status` | mcpManage, upload | Exact task_id. Returns status, related document ID and timestamps when available. No raw result text. |
| `list_metadata` | None | kind and optional name_contains. Returns IDs and names, with available counts, tag fields or field types. |
| `create_metadata`, `update_metadata` | mcpManage, metadata | Use name to create or item and new_name to rename. Tags support color, is_inbox_tag and parent_tag. Use none to clear a parent. Storage paths require a path template on creation. Simple custom fields require data_type. |
| `delete_metadata` | mcpManage, metadata, delete | Requires kind, item and explicit confirm=true. Irreversible. |
| `upload_documents` | mcpManage, upload | [1–10 neue Dateien mit einzelnen Ergebnissen](#stapelerfassung-im-companion-modus) |
| `bulk_edit_documents` | mcpManage, write | 1–100 eindeutige Dokument-IDs. Modify existing tags via modify_tags with add_tags or remove_tags. Use set_correspondent, set_document_type or set_storage_path with value (name, ID or none). |

Kinds are tags, correspondents, document_types, storage_paths and custom_fields. Ambiguous names and IDs fail. Batches run sequentially without transactional rollback. Inspect complete and each result, then re-read before retrying. Record previous storage paths externally because the local undo snapshot does not contain them. Avoid competing writers.

### Stapelerfassung im Companion-Modus

Mit `upload_documents` lassen sich 1 bis 10 neue Dateien in einem Aufruf einreichen. Nach einem Update die Werkzeugliste im Client neu laden. Das Werkzeug benötigt `mcp`, `read`, `upload` und `mcpManage`. Für eine einzelne Datei bleibt `upload_document` verfügbar. Der integrierte Archivmodus bleibt unverändert.

```json
{
  "files": [
    {"file_name":"beleg-a.txt","text_content":"Musterbeleg A","title":"Einkauf A","created":"2026-03-01"},
    {"file_name":"beleg-b.txt","text_content":"Musterbeleg B","title":"Einkauf B","tags":["Einkauf"]}
  ],
  "wait_for_completion": true,
  "timeout_seconds": 30
}
```

- Jeder Eintrag enthält `file_name` ohne Verzeichnis und genau eines der Felder `text_content` für Text oder `content_base64` für Binärdaten wie PDFs. Papierbelege müssen bereits digitalisiert sein. Metadaten gelten je Datei. Die automatische Analyse richtet sich nach der Serverkonfiguration.
- Vor der ersten Übertragung prüft der Server die Eingabestruktur, Dateinamen, Inhalte und das gemeinsame Größenlimit. Identische Inhalte im selben Stapel werden abgewiesen. Das konfigurierte Uploadlimit gilt für die Summe der dekodierten Daten. Transport und Proxy können kleinere Grenzen setzen.
- Das Beispiel setzt ein vorhandenes Tag voraus. Fehlende Stammdaten dürfen nur mit `create_missing_metadata: true` und zusätzlichem Recht `metadata` angelegt werden. Eine neue Pfadvorlage nur beim erstmaligen Anlegen übergeben.
- Die Übermittlung erfolgt in Eingabereihenfolge. Paperless-ngx verarbeitet die Aufträge unabhängig. Standardmäßig gibt der Server die Auftragsnummern nach der Übermittlung zurück. Mit `wait_for_completion: true` gilt ab dann eine gemeinsame Wartezeit von standardmäßig 30, höchstens 300 Sekunden.
- `submitted` zählt bestätigte Auftragsnummern. `complete` ist erst bei durchgehend bestätigtem Verarbeitungserfolg wahr. `counts` fasst die Zustände zusammen. Unter `results` steht je Datei der nullbasierte `index`, der Dateiname und soweit vorhanden die `task_id` und Dokument-ID. Bei einem Fehler in der Vorprüfung kann stattdessen eine Ablehnung für den ganzen Stapel zurückkommen.

| Status | Weiteres Vorgehen |
| --- | --- |
| `success` | Dokument-ID und Metadaten prüfen. |
| `duplicate` | Bereits vorhanden. Nicht erneut übermitteln. |
| `review_required` | Quelle behalten und Fassungen vergleichen. |
| `pending` | Mit `get_task_status` und der jeweiligen `task_id` nachsehen. |
| `failed` | Verarbeitung fehlgeschlagen. Ursache und Archivbestand prüfen. |
| `not_sent` | Datei nicht übermittelt. Metadaten oder Abbruch prüfen. |
| `unknown` | Annahme oder Status unklar. Auftragsliste und Archiv prüfen. |

Keine automatische Wiederholung und keine gemeinsame Rücknahme. Bei Verbindungsabbruch können einzelne Dateien oder Stammdaten bereits gespeichert sein. Vor einem erneuten Aufruf abgleichen und nur nachweislich fehlende Dateien einreichen. Die Dublettenprüfung innerhalb eines Stapels schützt nicht vor wiederholten Anfragen.

### Dreistufige Duplikatprüfung im Companion-Modus

Für `upload_document` ist jetzt auch `read` nötig. Vor dem Anlegen von Stammdaten oder Dokumenten vergleichen beide Upload-Werkzeuge die sichtbaren Dokumente des konfigurierten Paperless-Kontos. Der Abgleich läuft lokal ohne Sprachmodell. Er ändert und löscht keine vorhandenen Dokumente.

1. `identical_file` vergleicht SHA-256 mit den von Paperless-ngx gemeldeten Originalversionen. Der Dateiname spielt keine Rolle. Das Ergebnis `duplicate` überspringt die Datei auch mit Freigabe. Bytegleiche Dateien innerhalb derselben Anfrage führen wie bisher zur Ablehnung des ganzen Stapels vor dem ersten Schreibzugriff.
2. `same_text` vergleicht normalisierten Text ohne Unterschiede bei Großschreibung, Umbrüchen und Leerraum. Auch bei gleichem Text können Unterschriften oder Anlagen abweichen.
3. `similar_text` meldet ähnliche Fassungen, etwa eine korrigierte Rechnung. Verglichen werden Mengen benachbarter Wortpaare ab sieben verschiedenen Paaren je Text, mit einem Dice-Koeffizienten ab 0,70. Das ist ein Hinweis. Kurze Texte, Serienbriefe und OCR-Fehler können Treffer verhindern oder vortäuschen.

Die Textstufen geben `review_required` zurück. Die Quelldatei bleibt beim Aufrufer und muss dort erhalten bleiben. `existing_id` nennt einen Treffer im Archiv, `previous_index` eine zuvor eingereichte Datei im Stapel. Zuerst deren Auftragsstatus prüfen. Nur nach ausdrücklicher Entscheidung für eine separate Fassung die einzelne Datei erneut mit `reviewed_against` und der passenden Dokument-ID einreichen. Ein abweichender Treffer gibt die Datei nicht frei.

**Grenzen** · Der Vorabgleich liest Textdateien in UTF-8 und die vorhandene PDF-Textebene. Für Bilddateien und reine Scans fehlt vor der OCR der Text. Über 200.000 Zeichen oder 1.000 PDF-Seiten entfällt der Textvergleich. Die Antwort unter `coverage` zeigt verfügbare Prüfsummen, Text und Lücken. Ältere APIs ohne SHA-256, generierte Archiv-PDFs, Papierkorb und unsichtbare Dokumente sind nicht zuverlässig abgedeckt. Bei einer fehlerhaften oder unvollständigen Seitenabfrage oder über 10.000 sichtbaren Einträgen bricht der Server vor der Übermittlung ab. Pro Anfrage wird der Bestand einmal seitenweise gelesen. Gleichzeitige und noch laufende Importe bleiben ein Risiko.

**Direkte Scans** · Optional aktiviert `PAPERLESS_AI_SCAN_DUPLICATES=true` für die Quellen `scan` und `webhook` einen Abgleich mit kleineren Dokument-IDs nach dem Import und der Texterkennung. Voraussetzung ist ein Analyseauftrag mit mindestens zehn Zeichen. Bei einem Treffer wird die automatische Analyse mit Verweis auf den früheren Beleg übersprungen. Der neue Beleg ist zu diesem Zeitpunkt bereits gespeichert. Frühere Workflows können bereits gelaufen sein. Nach einer Sichtprüfung ist die manuelle Analyse möglich. Zum Abschalten die Variable entfernen und die Anwendung neu starten. Die native [Paperless-Einstellung](https://docs.paperless-ngx.com/configuration/#PAPERLESS_CONSUMER_DELETE_DUPLICATES) wird nicht geändert.

### Vorhandene Dokumente gemeinsam ändern

Für `bulk_edit_documents` sind 1 bis 100 verschiedene Dokument-IDs erforderlich. Zum Hinzufügen eines Tags lautet der Aufruf beispielsweise

```json
{"document_ids":[2,3],"action":"add_tags","add_tags":["Einkauf"]}
```

Für `remove_tags` die Liste `remove_tags` verwenden. Bei `modify_tags` können beide Listen kombiniert werden. Nur `set_correspondent`, `set_document_type` und `set_storage_path` verwenden `value` mit einem Namen, einer ID als Zeichenkette oder `none` zum Leeren. Bei Teilerfolgen jeden Eintrag in `results` prüfen.

### Kompatibilität der Companion-Werkzeuge

- Bei `get_document`, Suchtreffern und abgeschlossenen Uploads enthalten `storage_path` und `storage_path_id` den lesbaren Namen und die ID. Fehlt das Recht auf die Pfadliste, bleibt der Name leer. In der Änderungsantwort bleibt `document.storage_path` aus Kompatibilitätsgründen numerisch. Der Name steht zusätzlich in `storage_path_name`. `list_metadata` enthält die Pfadvorlage, die übergeordnete Tag-Bezeichnung und die Bezeichnungen der Auswahlwerte, sofern verfügbar.
- `add_document_note` führt nach dem einmaligen Schreiben eine neue Abfrage aus. Bei unklarer Bestätigung zuerst `list_document_notes` prüfen, um Dubletten zu vermeiden. Eingebettete Notizen und Notizauszüge erfordern `mcpNotes`. Bei fehlgeschlagenem Abruf meldet die Detailantwort `notes_unavailable`.
- `get_document_content` liefert `content` und `document_text`. Die Dokumentdetails unterstützen zusätzlich `text`, `content_length` und `content_truncated`. Für reine Metadaten `include_content:false` setzen. Das Dateilimit lässt sich mit `PAPERLESS_AI_MCP_MAX_DOWNLOAD_MB` auf 1 bis 100 MiB setzen. Die Binärressource bleibt der erste Block. Danach folgen Dateiname, soweit angegeben, MIME-Typ und Bytezahl.
- Die Companion-Suche liefert zusätzlich `page`, `page_size`, `has_more`, Seitenzahl und verfügbare Auszüge und Trefferwerte. Für native Suchausdrücke `query_mode: "paperless"` setzen. Standard ist die AI-Syntax. Korrespondent und Typ als eigene Filter akzeptieren eindeutige Namen oder IDs. Die weiteren Sortierschlüssel sind `correspondent`, `document_type`, `archive_serial_number` und `page_count`, jeweils auch mit vorangestelltem Minus.
- `documentlink` akzeptiert eine positive Dokument-ID oder bis zu 100 eindeutige IDs. Verweise müssen lesbar sein. Selbstverweise werden abgewiesen. Zu lange kurze Textwerte und gebrochene Ganzzahlen werden abgewiesen. Eine erfolgreiche Upload-Aufgabe mit eindeutiger ID liefert nach Möglichkeit `document`. Bei `document_unavailable` den Beleg später lesen. Der Aufgabenstatus enthält den verfügbaren Dateinamen und eine bereinigte Zusammenfassung, keine internen Fehlerprotokolle.
- Stapel unterstützen auch `add_tags` und `remove_tags` als Aktionen. Für automatische Neuanlage sind `create_missing_metadata:true` und zusätzlich `metadata` erforderlich. Für neue Pfade eine explizite Vorlage angeben. `reprocess` erfordert `confirm:true`. `accepted` bestätigt nur die Annahme. Bei verfügbarer Aufgaben-ID den Abschluss über `get_task_status` prüfen. `delete` erfordert `confirm:true` und den Lösch-Scope. Die Anzahl begrenzen und nach Teilerfolg nur ausstehende IDs erneut prüfen.

### Integrierte OAuth-Anmeldung für den Companion-Modus

Der Fork kann die MCP-Anmeldung im Paperless-AI-Prozess betreiben. Der Modus ist standardmäßig aus. Er verwendet die lokale Anmeldung mit dem eingerichteten zweiten Faktor und eine eigene Bestätigungsseite für die angeforderten Rechte. Die Verbindung zum Archiv verwendet weiterhin das gemeinsame Paperless-ngx-Konto. Die Zustimmung zu OAuth trennt keine Archivbestände voneinander.

**Konfiguration für einen Client und ein Konto**

Auf dem Server ausschließlich eine der Variablen `PAPERLESS_AI_MCP_EMBEDDED` und `PAPERLESS_AI_MCP_OAUTH` setzen. Bei beiden zusammen bricht der Start ab. Das folgende Beispiel zeigt den JSON-Wert für `PAPERLESS_AI_MCP_EMBEDDED` mit künstlichen Angaben.

```json
{
  "origin": "https://archive.example",
  "clientId": "example-client",
  "redirectUri": "https://client.example/callback",
  "userId": 1,
  "keyId": 7,
  "keyPrefix": "test1234",
  "allowDelete": false,
  "persist": false
}
```

- Eine dedizierte lokale API-Berechtigung mit möglichst wenigen Rechten anlegen. Nur Benutzer-ID, Schlüssel-ID und achtstelliges Präfix eintragen. Der vollständige API-Schlüssel bleibt privat. Der Server prüft pro MCP-Aufruf die Schnittmenge aus aktiver lokaler Berechtigung, Rolle und Token. Die Basis ist `mcp read`. Administratorrechte sind ausgeschlossen. Löschen ist standardmäßig gesperrt.
- Nur für den integrierten Anbieter kann der Betreiber die Löschoption mit `allowDelete:true` separat anbieten. Zusätzlich müssen der zugeordnete Schlüssel, die ausdrückliche OAuth-Zustimmung für `delete` und das Paperless-Konto die jeweilige Aktion erlauben. Die Option betrifft auch das endgültige Löschen von Notizen und Stammdaten. Für normale Arbeit ausgeschaltet lassen. Der externe Anbieter bleibt ohne Lösch-Scope. Bei Änderungen der Option neu anmelden und frühere Freigaben widerrufen.
- Die HTTPS-Herkunft ohne abschließenden Schrägstrich angeben. Beim vorab registrierten öffentlichen Client dieselbe Kennung, Authentifizierungsmethode `none` und exakt die vom Client angegebene HTTPS-Rücksprungadresse ohne Query oder Fragment verwenden. Keine dynamische Registrierung. Die [Client-Anforderungen](https://developers.openai.com/plugins/build/auth) vor einem echten Verbindungstest abgleichen.
- Der Client liest `/.well-known/oauth-protected-resource/mcp` und `/.well-known/oauth-authorization-server`. Für `/oauth/authorize` und `/oauth/token` den vollständigen MCP-Endpunkt als `resource` verwenden. Der Autorisierungscode gilt 60 Sekunden. PKCE mit S256 ist Pflicht. Für eine Verlängerung ausdrücklich `offline_access` anfordern. Bei einem Lesekonto lauten die Basis-Scopes dann `mcp read offline_access`. Fehlt `prompt`, fordert der integrierte Server die sichtbare Zustimmung an. Ohne `offline_access` gibt es kein Aktualisierungstoken. Bestehende Verbindungen müssen die zusätzliche Berechtigung neu anfordern. Der Client muss das neue Tokenpaar bei jeder Verlängerung speichern und darf das alte Aktualisierungstoken nicht erneut verwenden. Zugriffstoken gelten standardmäßig fünf Minuten. Die Freigabe und das rotierende Aktualisierungstoken sind auf höchstens einen Tag begrenzt.
- Nur vertrauenswürdige Proxys zulassen. Host und HTTPS-Protokoll verifizieren, eingehende Weiterleitungsheader ersetzen und Anmeldeversuche begrenzen. Die Login-Seite benötigt die reguläre Weboberfläche mit Sitzungszugriff. Kein pauschales Freischalten der administrativen API. Autorisierungscodes, Cookies, Token und URL-Parameter aus Protokollen ausschließen.
- Standardmäßig beendet ein Neustart die Verbindung. Mit `persist: true` speichert der Server die OAuth-Daten verschlüsselt in `mcp-oauth.db` im Datenverzeichnis. Die Datei enthält vertrauliche Anmeldedaten. Die Erneuerung benötigt denselben Instanzschlüssel und dieselbe Konfiguration. Nach einer Rücksicherung keine alten Freigaben ungeprüft wiederverwenden.
- Zum Trennen das Token über `/oauth/revoke` widerrufen oder die dedizierte lokale Berechtigung sperren. Zum Rückbau zuerst die Berechtigung sperren, dann die Konfigurationsvariable entfernen und die Anwendung kontrolliert neu starten. Vorhandene separate API-Schlüssel bleiben verfügbar.

### Optional OAuth resource server

Disabled by default. This companion-only integration validates short-lived access tokens from a separately operated authorization server. It does not host a sign-in page, register clients or issue refresh tokens. Web sign-in alone does not enable MCP OAuth.

Set PAPERLESS_AI_MCP_OAUTH to a single JSON object via private operator configuration. The following values are synthetic.

```json
{
  "issuer": "https://issuer.example/",
  "jwks": "https://issuer.example/keys",
  "resource": "https://archive.example/mcp",
  "clientId": "example-client",
  "subject": "example-subject",
  "userId": 1,
  "keyId": 1,
  "keyPrefix": "abcd1234"
}
```

- Pin the issuer exactly as advertised and use its trusted HTTPS key set. Register the client and its exact callback with a provider supporting authorization code and PKCE S256. Require consent, audience binding, short token lifetimes and refresh token rotation. Test revocation and renewal with the intended client.
- Use one controlled identity for the shared archive. Bind the immutable subject and client ID to an existing local user and dedicated personal key ID and eight-character prefix. Never put the key secret in this JSON. The personal key remains a usable credential and must be protected. Start with mcp and read only.
- Forward POST /mcp and GET /.well-known/oauth-protected-resource and /.well-known/oauth-protected-resource/mcp over TLS. Keep administrative interfaces private. Reject untrusted hosts at the edge and rate-limit unauthenticated traffic.
- Require RS256 access tokens of type at+jwt with iss, sub, client_id, a single aud equal to the exact resource, iat, exp, jti and space-separated scope. Maximum lifetime is 900 seconds. Each request intersects token scopes with local key permissions. Require mcp and read. Optional grants include mcpFiles, mcpNotes, mcpManage, metadata, write, upload and chat. Delete and admin are excluded from OAuth.
- Revoke the local grant to block mapped access immediately. Provider-side revocation alone may leave signed tokens usable until expiration. Remove the setting and restart through the operator to disable OAuth. Existing personal keys continue to work. A separate account per archive user is not implemented.

See [MCP authorization](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization) and [client authentication](https://developers.openai.com/apps-sdk/build/auth/).

## Permissions of API keys

Each key has its own permissions; it can never do more than its user, and in each library the user's role there applies too (viewers cannot change anything, whatever the key says).

| Permission | Allows |
| --- | --- |
| Read documents | documents, their text and files, labels, libraries |
| Change documents | title, date, labels, fields and text of documents; restore from the trash. Only existing labels: a name that does not exist yet needs *Manage labels* as well |
| Delete documents | move to the trash, delete for good, delete file versions |
| Manage labels | create, rename, merge and delete tags, correspondents, types and custom fields, also by naming a new one when a document is changed |
| Upload documents | add documents and new file versions |
| Ask & chat | ask the AI about documents, search by meaning |
| MCP (AI agents) | use the MCP server – its tools follow the permissions above |
| Webhook | the document webhook |
| OCR API | send files to the [OCR API server](ocr.md#ocr-api-server) to be read (Paperless-ngx remote OCR, other apps) – nothing else |
| Administration | settings, users, libraries (administrators only) |

Besides: **libraries** (the key only sees these), **expiry** and **requests per minute** (above the limit the key gets `429 Too many requests` with `Retry-After`). The limits apply to the whole API, not only to MCP.

Keys created before 4.5 that could change documents keep deleting and managing labels (they were part of *Change documents* then).

## Good to know

- Use personal API keys or an explicitly configured companion OAuth grant. Sign-in sessions and the old global key are rejected.
- Requests from web pages of other origins are refused.
- Transport: Streamable HTTP (MCP 2025-03-26, 2025-06-18, 2025-11-25, 2026-07-28), answers as JSON, without sessions or server-sent events.
- It works with the built-in archive and with Paperless-ngx as the archive.

### MCP 2026-07-28

Für [Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http) kann der Client direkt `server/discover`, `tools/list` oder `tools/call` aufrufen. Jede Anfrage enthält in `params._meta` die Felder `io.modelcontextprotocol/protocolVersion` und `io.modelcontextprotocol/clientCapabilities`. Ein leeres Objekt reicht für die hier angebotenen Werkzeuge als Client-Fähigkeiten aus.

Der Proxy muss `MCP-Protocol-Version`, `Mcp-Method` und bei Werkzeugaufrufen `Mcp-Name` unverändert weiterreichen. Die stdio-Brücke ergänzt diese Header aus der Nachricht. Bei widersprüchlichen Angaben bricht der Server vor der Ausführung ab. Für unbekannte Versionen enthält der Fehler `-32022` die unterstützten Versionen. Ältere Clients verwenden weiterhin `initialize` mit höchstens `2025-11-25`.

### Migrating search and document reads

Refresh tool schemas before switching clients. Search and document reads now reject unknown arguments to avoid dropping filters. Paperless-ngx supports `inbox_only` (any inbox tag) and one-based `page` instead of `cursor`. Both modes accept `page_size` instead of `limit` (Companion 25/100, eingebautes Archiv 10/50), `title_contains` and `archive_serial_number`. Keep the page size constant and use `next_cursor` from the previous result. Use tag names in the built-in archive. In companion mode, `tags` requires all listed tags, `any_tags` requires at least one, and `exclude_tags` rejects documents carrying any listed tag. These three filters and `storage_path` accept exact case-insensitive names or string IDs. Missing or ambiguous references fail the request. Do not retry without filters. A malformed companion cursor fails instead of restarting at page one. Collect all IDs before changing any matching documents.

Use `similar_to_document_id` without `query` to ask Paperless-ngx for similar documents. The source must be readable. Inspect the files before deciding whether a match is a duplicate. This search never removes documents. For incremental tag changes, use `add_tags` and `remove_tags` on `update_document`. The update stops if existing tags cannot be resolved. Passing `tags` replaces the entire set. Search syntax and result fields may differ from other clients. For metadata without OCR, pass `include_text: false` or its alias `include_content: false` explicitly. Omitting both returns text by default.

### Schreibzugriffe mit Paperless-ngx

`update_document` und `upload_document` lehnen unbekannte Parameter vor der Verarbeitung ab. Vor dem Wechsel die Eingabeschemata neu laden. Nach einer Ablehnung keine Optionen automatisch weglassen.

- Mit `storage_path` einen vorhandenen Pfad per Name oder ID wählen. Für neue Pfade eine Vorlage über `create_metadata` oder `storage_path_template` mit `create_missing_metadata` angeben. Mit `clear` lassen sich Korrespondent, Typ, Ablagepfad, Archivnummer, Tags oder benutzerdefinierte Felder leeren. Gleichzeitiges Setzen und Leeren desselben Felds führt zum Abbruch. `remove_custom_fields` entfernt einzelne Felder.
- `create_missing_metadata` ist standardmäßig aus. Für neue Tags, Korrespondenten oder Typen beim Ändern und Hochladen sind zusätzlich `metadata` und `mcpManage` erforderlich. Bereits angelegte Einträge können bei einem späteren Fehler bestehen bleiben. Vor einer Wiederholung nachlesen. Ein abgelehnter Feldwert löst keine zweite, verkürzte Dokumentänderung aus.
- `matching_algorithm`, `match` und `case_insensitive` steuern die Zuordnung für Tags, Korrespondenten, Dokumenttypen und Ablagepfade. Für Auswahlfelder mit `data_type=select` die vollständige Liste `select_options` angeben. Bestehende Bezeichnungen behalten ihre IDs. Das Entfernen erfordert Löschrechte. Ältere indexbasierte Listen lassen sich nur am Ende ergänzen.
- Genau einen Dateinamen und eine Quelle übergeben. `file_name` wartet standardmäßig, `filename` liefert direkt die Aufgaben-ID. `text_content` erzeugt UTF-8-Text, `content_base64` überträgt Binärdaten. `custom_fields`, `storage_path` und `archive_serial_number` gehen zusammen mit der Datei an [Paperless-ngx](https://docs.paperless-ngx.com/api/#posting-documents). Die Verarbeitung folgt dem Zeitplan des Servers.
- `wait_for_completion=true` verlangt zusätzlich `read` und `mcpManage`. `timeout_seconds` begrenzt die Statusabfrage auf 1 bis 300 Sekunden, standardmäßig 90. Bei kurzen Client-Fristen besser sofort zurückkehren und `get_task_status` nutzen. Bei `pending` oder `unknown` die Aufgabe über ihre ID prüfen. Keinen weiteren Upload auslösen.

### Isolierter Lesetest für MCP-Clients

Mit Node 22 nach `npm ci` im Projektordner `node --import tsx e2e/companion-readonly.ts` als stdio-Server starten. Nur synthetische Dokumente und ein temporärer lesender Schlüssel werden verwendet. Die Sitzung endet bei geschlossenem Eingang oder nach 30 Minuten. Keine realen Zugangsdaten übergeben.

1. Nur Lesewerkzeuge erwarten. Nach dem Tag „Eingang“ suchen und „Geprüft“ ausschließen. Nur der Testbeleg 317 darf erscheinen.
2. Den vollständigen Text lesen und Seite 5 in Original und Archivfassung getrennt prüfen. Schreibaufrufe müssen scheitern.
3. Die [Anmeldung](https://developers.openai.com/plugins/build/auth) separat über Streamable HTTP prüfen. Bei konfiguriertem OAuth enthält die Werkzeugliste die erforderlichen Basisrechte in `_meta.securitySchemes`. Optionen mit Zusatzrechten werden beim Aufruf erneut geprüft. Die lokale stdio-Probe bestätigt weder die Anmeldung in ChatGPT noch die tatsächliche Dateidarstellung.

### Schreibtest mit lokalem OAuth-Anbieter

Der [Integrationstest](../../e2e/companion-check.ts) benötigt für jeden Lauf ein leeres, kurzlebiges Paperless-ngx mit den beiden Testkonten aus dem Job `disposable-companion` in [ci.yml](../../.github/workflows/ci.yml). Der Test lädt synthetische Dateien hoch, ändert Metadaten und den Eigentümer eines Dokuments. Ausschließlich eine isolierte Testdatenbank verwenden und anschließend vollständig verwerfen. Keine produktive Konfiguration oder Sicherung laden.

1. Unter Node 22 im frischen Checkout `npm ci` ausführen. Die Bibliothek für den [separaten Testanbieter](../../e2e/oauth/fixture.mjs) ist bereits enthalten.
2. Die im Job erzeugten Variablen `DISPOSABLE_NGX_PORT`, `PAPERLESS_ADMIN_PASSWORD` und `FIXTURE_READER_PASSWORD` nur im Testprozess bereitstellen. Für den normalen Lauf mit Einmalschlüssel `node --import tsx e2e/companion-check.ts` starten. Danach die Testinstanz neu erstellen.
3. Für OAuth ein kurzlebiges, selbstsigniertes TLS-Zertifikat mit dem IPv4-Loopback als IP-SAN außerhalb des Repositorys erzeugen. Nur für diesen Node-Prozess `NODE_EXTRA_CA_CERTS` auf das Zertifikat und `DISPOSABLE_TLS_KEY` auf die geschützte Schlüsseldatei setzen. `PAPERLESS_AI_MCP_OAUTH` muss ungesetzt sein. Mit `DISPOSABLE_OAUTH=1 node --import tsx e2e/companion-check.ts` starten. Die lokalen TLS-Ports 18472 und 18473 müssen frei sein. Die Zertifikatsprüfung bleibt aktiv.
4. Der Test simuliert Anmeldung und Zustimmung. Er prüft die Ressourcenbeschreibung, den Autorisierungscode mit PKCE S256, die Rücksprungadresse und den Zustand, die Signatur über JWKS, die Tokenrotation sowie getrennte Lese- und Schreibrechte. Er prüft die gespeicherten Werte über die API. Das eingeschränkte zweite Backend-Konto verwendet weiterhin einen lokalen Testschlüssel. Ein widerrufenes Aktualisierungstoken muss scheitern. Ein schon ausgestelltes Zugriffstoken kann bis zum Ablauf gültig bleiben. Die lokale Sperre muss sofort HTTP 401 liefern.
5. Testinstanz, Testschlüssel und Zertifikat nach dem Lauf entfernen. Die Anmeldung über einen externen Anbieter und die Benutzerzustimmung in einem echten Client bleiben eigene Prüfschritte.

Für die [integrierte Anmeldung](../../e2e/oauth/embedded.mjs) eine weitere leere Testinstanz und dieselben Testvariablen für Archiv und TLS verwenden. Beide MCP-OAuth-Konfigurationsvariablen ungesetzt lassen. Nach `npm run build` mit installiertem Playwright-Chromium und freien lokalen Ports 18474 und 18475 den Befehl `DISPOSABLE_OAUTH=embedded node --import tsx e2e/companion-check.ts` ausführen. Der Browser verwendet die lokale Anmeldeseite mit Einmalcode, lehnt zunächst ab und bestätigt anschließend getrennte Lese- und Schreibfreigaben. Der Test startet die HTTP-Anwendung neu und prüft Erneuerung, Schreibzugriff und sofortige Sperre. Der Rücksprung endet lokal im Testbrowser. Auch diese Testinstanz nach Abschluss verwerfen.


### Erneuerung nach Ablauf testen

### Häufige Tokenwechsel und Verbindungsfehler

Der integrierte Server akzeptiert im Konfigurationsobjekt optional `accessTokenSeconds` als ganze Zahl von 300 bis 900. Der Standard bleibt 300. Wenn ein Client schon mehrere Minuten vor Ablauf aktualisiert, kann es bei kurzer Laufzeit vor jedem Aufruf zu einem Tokenwechsel kommen. Mit `"accessTokenSeconds": 900` beträgt die Laufzeit höchstens 15 Minuten. Ein entwendetes Zugriffstoken wäre entsprechend länger nutzbar. Die Prüfung von Schlüssel, Konto und Freigabe bei jedem Aufruf sowie die Rotation bleiben aktiv. Vor einer Änderung die bisherige Verbindung widerrufen und danach neu verbinden. Die persistente Ablage trennt unterschiedliche Laufzeiten. Zum Zurücksetzen die Verbindung widerrufen, die Option entfernen und erneut anmelden.

Für die Diagnose nach der Verarbeitung einer einzelnen JSON-RPC-Anfrage kennzeichnet der Antwortheader `X-Paperless-MCP-Outcome` das Ergebnis mit `ok`, `tool-error`, `rpc-error` oder `internal-error`. Frühe HTTP-Ablehnungen, Benachrichtigungen und Sammelanfragen haben diesen Header nicht. Für die Fehlersuche genügen Zeit, HTTP-Status und diese Kategorie. Keine Argumente, Dokumente, Zugangsdaten oder Rücksprungparameter protokollieren. Bei einer fehlenden Antwort zuerst den Zustand abfragen, bevor ein Schreibvorgang wiederholt wird. Bricht der Abruf einer Vorschau nach Empfang der Header ab, verwirft der Server das Teilbild und startet den betroffenen Lesezugriff bei einem Verbindungsabbruch einmal neu.

Der lokale Modelltest `node --import tsx e2e/oauth/burst.mjs` vergleicht bei einem angenommenen Vorlauf von fünf Minuten 44 Lesezugriffe mit dem Standard und bei einem zweiten Lauf mit `DISPOSABLE_LONG_TOKEN=1` mit 900 Sekunden. Dafür dieselben lokalen TLS- und Browser-Voraussetzungen wie beim Ablauftest verwenden. Das simulierte Zeitfenster ist keine Aussage über den internen Algorithmus eines externen Clients.

Nach dem Build mit dem oben beschriebenen lokalen TLS-Testzertifikat und Chromium `node --import tsx e2e/oauth/renewal.mjs` starten. Der Test verwendet nur das lokale Testarchiv und zwei Loopback-Ports für getrennte Origins. Die Formularrichtlinie der Zustimmungsseite berücksichtigt ausschließlich die eigene Herkunft und das fest konfigurierte HTTPS-Rücksprungziel. Er prüft die Anmeldung mit und ohne Verlängerung, wartet gut fünf Minuten auf den echten Ablauf und prüft nach HTTP 401 die Erneuerung, unveränderte Leserechte und die Zurückweisung des verbrauchten Tokens. Ob ein bestimmter externer Client die Erneuerung auslöst, muss dort separat geprüft werden.

### Isolierter Schreibtest

Für die reguläre Prüfung `DISPOSABLE_OAUTH=embedded` verwenden. Der Standardlauf prüft die Ablehnung des Lösch-Scopes. Ausschließlich in einer frisch erzeugten Wegwerfinstanz mit künstlichen Belegen kann ein zweiter Lauf mit `DISPOSABLE_DELETE=1` zusätzlich die explizite Freigabe und das Entfernen der Testdaten prüfen. Nach jedem Lauf die Wegwerfinstanz abbauen. Die Option gehört ausschließlich zum lokalen Testprogramm.
