from pathlib import Path
import hashlib
import json
import shutil

root = Path(__file__).parent
old = root.parent / ".wave-final-batch-r2"

source_sha = "e52543320fedba2b0fd369572031fed714a8f7c2"
source_archive_sha = "e4aff0886acdc96949ac57f2fbbe6a8afe09715cd6cff62e8598f0b3ecfffff0"
new_tag = "ghcr.io/nguyendinhquocx/kaneo-vi-mcp:2.14.1-candidate-e5254332-ui-r3"
new_sha = "f7580bb2c4f2d115c58e0ff05f1490161c1d4e0825928b9949dfebfc5c7ea9df"
new_image = new_tag + "@sha256:" + new_sha

# Current production pins (final-batch-r2 wave, deployed 2026-12-12)
current_source = "336e4259ac65865d87f0a03a097e75c85c025c91"
current_compose = "d7b8d7ee2369c78cbdf2bb93578cf7f1b6f6a2c340ce375c556cbdb4f496041a"
current_wrapper = "bd829003bc5c7258d8b6f353ecdd245987c439775a63a45cb2de53bb5cfd1c90"
current_image = "ghcr.io/nguyendinhquocx/kaneo-vi-mcp:2.14.1-candidate-336e4259-final-r2@sha256:df00ec745e177115e882c97ab71f044f3848f34646f83a3a22e2e7c80db1fc6e"

for filename in ("backup-kaneo.next", "kaneo-sync-recovery-metadata.next", "kaneo-migration-verify.next", "run-all.sh"):
    shutil.copyfile(old / filename, root / filename)

compose_path = root / "compose.ui-r3.yml"
compose = (old / "compose.final-batch-r2.yml").read_text(encoding="utf-8")
assert compose.count(current_image) == 1
compose_path.write_text(compose.replace(current_image, new_image), encoding="utf-8", newline="\n")
new_compose = hashlib.sha256(compose_path.read_bytes()).hexdigest()


def replace_line(filename, prefix, value):
    path = root / filename
    lines = path.read_text(encoding="utf-8").splitlines()
    indexes = [index for index, line in enumerate(lines) if line.startswith(prefix)]
    assert len(indexes) == 1, (filename, prefix, len(indexes))
    lines[indexes[0]] = prefix + value
    path.write_text("\n".join(lines) + "\n", encoding="utf-8", newline="\n")


replace_line("backup-kaneo.next", "PREVIOUS_COMPOSE_SHA256=", current_compose)
replace_line("backup-kaneo.next", "PREVIOUS_IMAGE_REF=", "'" + current_image + "'")
replace_line("backup-kaneo.next", "CANDIDATE_COMPOSE_SHA256=", new_compose)
replace_line("backup-kaneo.next", "CANDIDATE_IMAGE_REF=", "'" + new_image + "'")
new_wrapper = hashlib.sha256((root / "backup-kaneo.next").read_bytes()).hexdigest()

replace_line("kaneo-sync-recovery-metadata.next", "EXPECTED_SOURCE_REVISION=", "'" + source_sha + "'")
replace_line("kaneo-sync-recovery-metadata.next", "EXPECTED_COMPOSE_SHA256=", new_compose)
replace_line("kaneo-sync-recovery-metadata.next", "EXPECTED_IMAGE=", "'" + new_image + "'")
replace_line("kaneo-sync-recovery-metadata.next", "EXPECTED_PREVIOUS_IMAGE=", "'" + current_image + "'")
replace_line("kaneo-sync-recovery-metadata.next", "EXPECTED_BACKUP_WRAPPER_SHA256=", new_wrapper)
new_sync = hashlib.sha256((root / "kaneo-sync-recovery-metadata.next").read_bytes()).hexdigest()

# No new migrations: verifier copied as-is, only pins move.
replace_line("kaneo-migration-verify.next", "EXPECTED_COMPOSE_SHA256=", new_compose)
replace_line("kaneo-migration-verify.next", "EXPECTED_IMAGE=", "'" + new_image + "'")
new_migration = hashlib.sha256((root / "kaneo-migration-verify.next").read_bytes()).hexdigest()

run_path = root / "run-all.sh"
run = run_path.read_text(encoding="utf-8")
run = run.replace("/home/quoc/kaneo/staging/kaneo-final-batch-r2", "/home/quoc/kaneo/staging/kaneo-ui-r3")
run = run.replace("compose.final-batch-r2.yml", "compose.ui-r3.yml")
run = run.replace("FINAL-BATCH-R2", "UI-R3")
run = run.replace("the Kaneo final-batch r2 candidate (UAT fixes)", "the Kaneo ui-r3 candidate (owner UI round)")
run_path.write_text(run, encoding="utf-8", newline="\n")

updates = {
    "CURRENT_IMAGE=": "'" + current_image + "'",
    "NEW_IMAGE=": "'" + new_image + "'",
    "NEW_SHA=": new_sha,
    "CURRENT_SOURCE_REVISION=": "'" + current_source + "'",
    "SOURCE_REVISION=": "'" + source_sha + "'",
    "SOURCE_ARCHIVE_SHA256=": source_archive_sha,
    "CURRENT_COMPOSE_SHA256=": current_compose,
    "NEW_COMPOSE_SHA256=": new_compose,
    "CURRENT_WRAPPER_SHA256=": current_wrapper,
    "NEW_WRAPPER_SHA256=": new_wrapper,
    "NEW_SYNC_SHA256=": new_sync,
    "NEW_MIGRATION_SHA256=": new_migration,
}
for prefix, value in updates.items():
    replace_line("run-all.sh", prefix, value)

pins = {
    "CURRENT_IMAGE": current_image,
    "NEW_IMAGE": new_image,
    "SOURCE_REVISION": source_sha,
    "SOURCE_ARCHIVE_SHA256": source_archive_sha,
    "NEW_COMPOSE_SHA256": new_compose,
    "NEW_WRAPPER_SHA256": new_wrapper,
    "NEW_SYNC_SHA256": new_sync,
    "NEW_MIGRATION_SHA256": new_migration,
}
(root / "pins.json").write_text(json.dumps(pins, indent=2) + "\n", encoding="utf-8")
print("WAVE PREPARED")
print(json.dumps(pins, indent=2))
