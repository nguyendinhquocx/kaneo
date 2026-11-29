#!/bin/sh
# subtask-toast-r2: mirror both wave snapshots to the private R2 backup bucket.
set -eu
MIRROR=/srv/kaneo/recovery/mirror-kaneo-backup-r2.sh
out=/home/quoc/kaneo/staging/kaneo-subtask-toast-r2/r2-mirror.log
{
    echo '== mirror pre-apply snapshot kaneo-20261129T145316Z'
    "$MIRROR" --mirror --yes --backup-id kaneo-20261129T145316Z
    echo '== mirror post-apply snapshot kaneo-20261129T145343Z'
    "$MIRROR" --mirror --yes --backup-id kaneo-20261129T145343Z
    echo 'R2_MIRROR_BOTH_DONE'
} > "$out" 2>&1
chown quoc:quoc "$out"
chmod 0644 "$out"
echo "see $out"
