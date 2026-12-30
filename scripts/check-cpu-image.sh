#!/bin/sh
# Local smoke test for a committed CPU candidate. Never push, mount host data or publish ports.
set -eu
cd "$(git rev-parse --show-toplevel)"
test -z "$(git status --porcelain)" || { echo 'Commit or set aside local changes first.' >&2; exit 1; }
command -v docker >/dev/null || { echo 'A local Docker engine is required.' >&2; exit 1; }
case "${DOCKER_HOST:-$(docker context inspect --format '{{.Endpoints.docker.Host}}')}" in
  unix://*) ;;
  *) echo 'Use a local Docker socket on a disposable test host.' >&2; exit 1 ;;
esac
revision=$(git rev-parse HEAD)
tmp=$(mktemp -d)
container=
cleanup() {
  if [ -n "$container" ]; then docker rm -fv "$container" >/dev/null; fi
  rm -f "$tmp/source.tar" "$tmp/image-id"
  rmdir "$tmp"
}
trap cleanup EXIT
git archive --format=tar "$revision" > "$tmp/source.tar"
docker build --build-arg VARIANT=cpu --label "org.opencontainers.image.revision=$revision" --iidfile "$tmp/image-id" - < "$tmp/source.tar"
image=$(cat "$tmp/image-id")
docker image inspect --format '{{.Id}} {{.Architecture}}' "$image"
# Use the actual image command and a fresh anonymous data volume. No shell is
# present inside the runtime. Silence startup logs, which can include a setup code.
container=$(docker run -d --network none --log-driver none --cap-drop ALL \
  --security-opt no-new-privileges --health-interval 5s "$image")
for attempt in $(seq 1 60); do
  state=$(docker inspect -f '{{.State.Status}}:{{.State.Health.Status}}' "$container")
  case "$state" in
    running:healthy) break ;;
    running:starting|running:unhealthy) sleep 2 ;;
    *) echo "Unexpected startup state: $state" >&2; exit 1 ;;
  esac
done
test "$state" = running:healthy || { echo 'Health check timed out.' >&2; exit 1; }
docker exec -i "$container" node --input-type=module - <<'JS'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
assert.equal(process.getuid(), 65532);
assert.equal(process.getgid(), 65532);
for (const filename of ['/usr/local/lib/node_modules/npm', '/usr/local/bin/npm', '/usr/bin/npm', '/bin/sh', '/usr/bin/dpkg'])
  assert.equal(fs.existsSync(filename), false, filename);
fs.accessSync('/app/data', fs.constants.W_OK);
assert.equal(
  new Intl.DateTimeFormat('en', { timeZone: 'Europe/Berlin', hour: '2-digit', hourCycle: 'h23' }).format(
    new Date('2026-07-01T10:00:00Z'),
  ),
  '12',
);
const db = new (require('better-sqlite3'))(':memory:');
assert.equal(db.prepare('select 42 as value').get().value, 42);
db.close();
const png = await require('sharp')({ create: { width: 10, height: 10, channels: 3, background: 'white' } })
  .png()
  .toBuffer();
assert.ok(png.length > 50);
const ort = require('onnxruntime-node');
assert.ok(ort.listSupportedBackends().some((b) => b.name === 'cpu'));
console.log('Native runtime OK', process.version, process.arch);
JS
echo "Isolated health check passed for $revision. No image was pushed."
