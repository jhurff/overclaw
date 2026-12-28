#!/usr/bin/env bash
# Daily pg_dump of the local LiteLLM Postgres container.
# Writes a gzip dump to a chmod 700 directory (dumps contain key hashes and spend data),
# verifies the dump, and prunes dumps older than RETENTION_DAYS.
set -euo pipefail

COMPOSE_DIR="${COMPOSE_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"
COMPOSE_ENV_FILE="${COMPOSE_ENV_FILE:-/etc/overclaw/litellm/.env}"
BACKUP_DIR="${BACKUP_DIR:-${HOME}/.local/share/overclaw/litellm-backups}"
RETENTION_DAYS="${RETENTION_DAYS:-14}"

umask 077
mkdir -p "${BACKUP_DIR}"
chmod 700 "${BACKUP_DIR}"

STAMP="$(TZ=America/New_York date +%Y-%m-%dT%H%M%S)"
OUT="${BACKUP_DIR}/litellm-${STAMP}.sql.gz"
TMP="${OUT}.partial"

cd "${COMPOSE_DIR}"
ENV_ARGS=()
if [[ -f "${COMPOSE_ENV_FILE}" ]]; then
  ENV_ARGS=(--env-file "${COMPOSE_ENV_FILE}")
fi

docker compose "${ENV_ARGS[@]}" exec -T postgres \
  sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" --no-owner --format=plain' \
  | gzip -9 > "${TMP}"

gzip -t "${TMP}"
if ! gzip -dc "${TMP}" | tail -n 5 | grep -q "PostgreSQL database dump complete"; then
  echo "backup incomplete: ${TMP}" >&2
  rm -f "${TMP}"
  exit 1
fi
mv "${TMP}" "${OUT}"
chmod 600 "${OUT}"
echo "backup ok: ${OUT} ($(stat -c %s "${OUT}") bytes)"

find "${BACKUP_DIR}" -maxdepth 1 -type f -name 'litellm-*.sql.gz' -mtime "+${RETENTION_DAYS}" -print -delete
