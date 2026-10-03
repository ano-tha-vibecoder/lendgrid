#!/bin/sh
# Daily pg_dump (custom format) into /backups, keeping 14 days. Runs in the `backup` compose service.
set -eu
RETENTION_DAYS="${RETENTION_DAYS:-14}"
while true; do
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  tmp="/backups/.lendgrid-$stamp.dump.partial"
  if pg_dump -h postgres -U lendgrid_owner -d lendgrid --format=custom --file="$tmp"; then
    mv "$tmp" "/backups/lendgrid-$stamp.dump"
    echo "{\"msg\":\"backup ok\",\"file\":\"lendgrid-$stamp.dump\"}"
  else
    rm -f "$tmp"
    echo "{\"msg\":\"backup failed\"}" >&2
  fi
  find /backups -name 'lendgrid-*.dump' -mtime +"$RETENTION_DAYS" -delete
  sleep 86400
done
