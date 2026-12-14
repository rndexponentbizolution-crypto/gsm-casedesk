#!/bin/sh
# backup.sh loop            back up now and every 24 hours (the compose service)
# backup.sh once            back up now
# backup.sh restore <file>  replace a database with a backup (stop api/keycloak first)
set -eu
umask 077

backup() {
  stamp=$(date -u +%Y%m%d-%H%M%S)
  for db in casedesk keycloak; do
    pg_dump -Fc -d "$db" -f "/backups/$db-$stamp.partial"
    # A file that can't be listed is not a backup.
    pg_restore -l "/backups/$db-$stamp.partial" > /dev/null
    mv "/backups/$db-$stamp.partial" "/backups/$db-$stamp.dump"
    echo "backed up $db-$stamp.dump"
  done
  find /backups -name '*.dump' -mtime +14 -delete
  find /backups -name '*.partial' -mtime +1 -delete
}

case "${1:-}" in
  once) backup ;;
  loop) while true; do backup || echo "BACKUP FAILED"; sleep 86400; done ;;
  restore)
    file=/backups/$(basename "$2")
    db=$(basename "$file" | cut -d- -f1)
    case "$db" in casedesk | keycloak) ;; *) echo "unknown backup: $2"; exit 1 ;; esac
    pg_restore -l "$file" > /dev/null
    owner=$db
    dropdb --if-exists --force --maintenance-db=postgres "$db"
    createdb --maintenance-db=postgres -O "$owner" "$db"
    psql -q --dbname=postgres -c "REVOKE ALL ON DATABASE $db FROM PUBLIC"
    pg_restore --exit-on-error -d "$db" "$file"
    echo "restored $db from $(basename "$file")"
    ;;
  *) echo "usage: backup.sh once | loop | restore <file>"; exit 1 ;;
esac
