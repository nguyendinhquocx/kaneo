#!/bin/sh
# One-shot recovery after the blocked apply attempt-1 (2026-12-01T17:08Z).
# Restores the previous reviewed Compose, installs the corrected wrapper /
# metadata adapter / migration verifier, refreshes root install metadata to
# the restored previous release, preserves the failed-attempt log, and takes
# one corrected encrypted snapshot so the receipt chain carries the real
# 64-char image digest. Runtime container is never touched.
set -eu
B=/home/quoc/kaneo/staging/kaneo-agent-comment-r1
COMPOSE_DIR=/srv/kaneo
RECOVERY=/usr/local/lib/home-server-recovery
PREVIOUS_COMPOSE_SHA256=fba5f544860a321245866e3a62234ec74d9efe5605868c3ba259e924511362ce
NEW_WRAPPER_SHA256=69740c58e193456eb2074ee79e3315890f73f8118b10906cca149d5f714a374c
NEW_SYNC_SHA256=3618920b5965a0d26444094137c6d7a432ad0b765c9eb4c548726a3ec10f9da4

sha() { sha256sum "$1" | awk '{print $1}'; }
fail() { printf '%s\n' "KANEO RECOVERY BLOCKED: $*" >&2; exit 2; }

[ "$(id -u)" -eq 0 ] || fail 'run as root via visible sudo ceremony'
[ -f "$B/compose.previous.yml" ] || fail 'compose.previous.yml missing'
[ "$(sha "$B/compose.previous.yml")" = "$PREVIOUS_COMPOSE_SHA256" ] || fail 'previous compose hash mismatch'
[ "$(sha "$B/backup-kaneo.next")" = "$NEW_WRAPPER_SHA256" ] || fail 'corrected wrapper hash mismatch'
[ "$(sha "$B/kaneo-sync-recovery-metadata.next")" = "$NEW_SYNC_SHA256" ] || fail 'corrected metadata adapter hash mismatch'

printf '%s\n' '== restore previous reviewed Compose'
rm -f "$COMPOSE_DIR/compose.yml.next-wave"
install -o root -g root -m 0444 "$B/compose.previous.yml" "$COMPOSE_DIR/compose.yml.next-recovery"
[ "$(sha "$COMPOSE_DIR/compose.yml.next-recovery")" = "$PREVIOUS_COMPOSE_SHA256" ] || fail 'staged recovery compose hash mismatch'
mv -f "$COMPOSE_DIR/compose.yml.next-recovery" "$COMPOSE_DIR/compose.yml"
[ "$(sha "$COMPOSE_DIR/compose.yml")" = "$PREVIOUS_COMPOSE_SHA256" ] || fail 'compose restore did not persist'

printf '%s\n' '== install corrected wrapper, metadata adapter, migration verifier'
install -o root -g root -m 0555 "$B/backup-kaneo.next" "$COMPOSE_DIR/recovery/backup-kaneo.sh"
install -o root -g root -m 0555 "$B/kaneo-sync-recovery-metadata.next" "$RECOVERY/kaneo-sync-recovery-metadata"
install -o root -g root -m 0555 "$B/kaneo-migration-verify.next" "$RECOVERY/kaneo-migration-verify"

printf '%s\n' '== preserve failed attempt log'
if [ -e "$B/deploy-run.log" ] && [ ! -e "$B/deploy-run.log.attempt-1-20261201T1708Z" ]; then
    mv "$B/deploy-run.log" "$B/deploy-run.log.attempt-1-20261201T1708Z"
fi

printf '%s\n' '== refresh install metadata for the restored previous release'
temp=$(mktemp "$RECOVERY/.kaneo-install-metadata.XXXXXX")
printf 'source_revision=6eaafb24ee4ec8ee83d2a8ef40b1fae25cbd2257\nsnapshot_sha256=%s\n' "$NEW_WRAPPER_SHA256" > "$temp"
chown root:root "$temp"
chmod 0644 "$temp"
mv -f "$temp" "$RECOVERY/kaneo-install-metadata"
cat "$RECOVERY/kaneo-install-metadata"

printf '%s\n' '== corrected pre-apply encrypted snapshot (previous release pair)'
"$COMPOSE_DIR/recovery/backup-kaneo.sh" --snapshot --yes

printf '%s\n' '== state'
sha256sum "$COMPOSE_DIR/compose.yml" "$COMPOSE_DIR/recovery/backup-kaneo.sh" | awk '{print $1, $2}'
docker inspect --format 'running={{.Config.Image}} health={{.State.Health.Status}}' kaneo
"$COMPOSE_DIR/recovery/backup-kaneo.sh" --plan
