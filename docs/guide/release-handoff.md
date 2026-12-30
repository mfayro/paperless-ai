# Companion MCP release checklist

Development baseline is upstream v4.13.1 (c7b1d4f9beb2b20bdb46117d42d35802f6fe645f). This is a development branch. No production image is approved.

## Compatibility and remaining gates

- Validate discovery and execution over Streamable HTTP with a synthetic archive. Compare actual arguments, fields and pagination against each consuming client. The built-in archive keeps its existing tool set. The companion uses one shared Paperless-ngx identity. An MCP permission limits tool use, not access through other APIs.
- Require explicit per-user authorization before exposing shared data. Integrate and verify the optional OAuth resource server with a maintained provider, authorization code with PKCE, protected resource discovery, issuer and audience checks, expiry, refresh, revocation and tests for cross-user denial. Keep personal API keys for existing clients. Never expose a shared token or an unauthenticated fallback.
- Verify metadata and storage path operations, bulk edits with item-level results, asynchronous task status, duplicate review and instance information. Compare search and update semantics and verify the full file in the consuming client. A similarity match alone never authorizes deletion.
- Exercise notes against a disposable Paperless-ngx instance, including author details, forbidden records and interrupted writes. Re-read before retry. Note deletion is irreversible. Do not grant delete to routine automation. Confirm OCR paging, image rendering and PDF delivery including size failures.
- Run CI and both end-to-end suites. Build a CPU image from the reviewed commit using the repository Dockerfile with VARIANT=cpu. Scan and record its digest, architecture and build inputs privately. Do not run inherited publishing workflows. Test startup, health and restart without production credentials, external mail, scheduled writes or external AI calls.

## Operator handoff

1. Obtain explicit release approval. Privately inventory versions, immutable image digests, mounted data, database schema, credentials references, proxy routes, clients and schedules. Record a recovery owner and maintenance window.
2. Pause writers and confirm empty queues. Take a consistent backup of configuration, application data including SQLite journals, indexes, archive database and files. Verify checksums and rehearse a restore in isolation. Never start the old image on migrated data.
3. Rehearse the upgrade with disposable data first. Verify both SQLite databases with integrity_check and foreign_key_check. Compare settings, access scopes, processing status, index content and embeddings after two candidate starts and after restoring the old data on the old version. Test read-only with one client after approval, verify tool discovery, authentication renewal and revocation, then a controlled write and read-back. Keep the prior connector available for rollback. Never let both pipelines write simultaneously.
4. Switch only after signed acceptance. Refresh client tool schemas. Resume one writer, compare counts, queue progress, errors and duplicate processing for a complete scheduled cycle. Retain the previous images and backups until explicit retirement approval.
5. On authentication, permission, delivery, migration or processing failure, stop the new writer, restore previous routing and connector, restore the previous application data and pinned image together, reconcile intervening archive changes before resuming. Verify login, OCR, notes, file delivery and queue progress. Report the exact outcome privately.

## Disposable image smoke test

Run `sh scripts/check-cpu-image.sh` in a clean checkout on an isolated local Docker test host. It builds from the committed tree, prints the local image ID and architecture and checks health using temporary storage with networking disabled. The build downloads dependencies. A registry digest, upgrade rehearsal, authenticated API checks and release approval are separate requirements.

## CPU-Image und bestehende Daten

Der CPU-Build übernimmt Node aus der Build-Stufe. Die minimale glibc-Laufzeit enthält weder Shell noch Paketmanager. Sie verwendet UID und GID `65532:65532`. Für Wartungsbefehle die Node-CLI direkt aufrufen. Bei jeder Aktualisierung beide Basis-Digests prüfen, das fertige Image einschließlich Betriebssystem und Anwendungsabhängigkeiten scannen und die Zielarchitekturen einzeln testen. Die CUDA-Variante benötigt eine eigene Abnahme.

Ein neues, von Docker verwaltetes Datenvolume übernimmt die Verzeichnisrechte aus dem Image. Bei bestehenden Daten zuerst die schreibenden Dienste anhalten und eine geprüfte **Kopie** der Sicherung auf einem neuen Volume bereitstellen. Die Zuordnung der numerischen IDs auf dem Host prüfen. Nur die Kopie und die jeweils benötigten Archiv-, Eingangs- und Exportpfade für das Dienstkonto freigeben. Die ursprünglichen Eigentümer, ACLs und Daten für die Rückkehr zum alten Image erhalten. Kein allgemeines Schreibrecht vergeben. Vor der Migration den Schreibzugriff mit der vorgesehenen Identität testen. Nach dem Neustart den Gesundheitszustand erneut prüfen.
