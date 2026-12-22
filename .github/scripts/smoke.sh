#!/usr/bin/env bash
# İmajı üretimdekine yakın sınırlarla çalıştırır ve /healthz ile ana sayfayı yoklar.
# Kullanım: .github/scripts/smoke.sh <imaj>
set -euo pipefail

image=${1:?kullanım: smoke.sh <imaj>}
name="dropfile-smoke-$$"
trap 'docker rm -f "$name" >/dev/null 2>&1 || true' EXIT

fail() {
  echo "HATA: $1" >&2
  docker logs "$name" >&2 || true
  exit 1
}

docker run -d --name "$name" -p 127.0.0.1::9392 \
  --memory 256m --pids-limit 100 --security-opt no-new-privileges:true \
  "$image" >/dev/null
port=$(docker port "$name" 9392/tcp 2>/dev/null | head -1) || true
[ -n "$port" ] || fail "konteyner başlar başlamaz kapandı"
base="http://$port"

body=""
for _ in $(seq 1 "${SMOKE_TRIES:-30}"); do
  body=$(curl -sS --max-time 5 "$base/healthz" 2>/dev/null) || body=""
  [[ "$body" == *'"status":"ok"'* ]] && break
  [ "$(docker inspect -f '{{.State.Running}}' "$name")" = true ] || break
  sleep 1
done
[[ "$body" == *'"status":"ok"'* ]] || fail "/healthz sağlıklı yanıt vermedi: ${body:-yanıt yok}"
echo "/healthz: $body"

# Ana sayfa ve başvurduğu yerel dosyalar imajın içinde olmalı.
page=$(curl -fsS --max-time 5 "$base/")
assets=$(grep -oE '<(script|link)[^>]+(src|href)="[^"]+"' <<<"$page" | sed -E 's/.*(src|href)="([^"]+)"/\2/')
[ -n "$assets" ] || fail "ana sayfada dosya bulunamadı"
while read -r asset; do
  curl -fsS --max-time 5 -o /dev/null "$base/${asset#/}" || fail "$asset sunulamadı"
done <<<"$assets"
echo "Ana sayfa ve $(wc -l <<<"$assets") dosya: tamam"
