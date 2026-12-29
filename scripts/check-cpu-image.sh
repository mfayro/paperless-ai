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
trap 'rm -f "$tmp/source.tar" "$tmp/image-id"; rmdir "$tmp"' EXIT
git archive --format=tar "$revision" > "$tmp/source.tar"
docker build --build-arg VARIANT=cpu --label "org.opencontainers.image.revision=$revision" --iidfile "$tmp/image-id" - < "$tmp/source.tar"
image=$(cat "$tmp/image-id")
docker image inspect --format '{{.Id}} {{.Architecture}}' "$image"
docker run --rm --network none --tmpfs /app/data:rw,nosuid,nodev,size=256m --entrypoint sh "$image" -ec '
  node dist/server/index.js >/dev/null 2>&1 &
  server=$!
  trap "kill $server 2>/dev/null || true" EXIT
  node -e "
    (async () => {
      for (let i = 0; i < 60; i++) {
        const res = await fetch(\"http://127.0.0.1:3000/health\", {signal: AbortSignal.timeout(2000)}).catch(() => null);
        if (res?.ok) return;
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
      process.exit(1);
    })();
  "
'
echo "Isolated health check passed for $revision. No image was pushed."
