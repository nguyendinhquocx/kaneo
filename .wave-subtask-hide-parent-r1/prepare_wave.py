from pathlib import Path
import hashlib
import json
import shutil

root = Path(__file__).parent
old = root.parent / ".wave-notifications-nav-r1"
source_sha = "31ad505b105ae95fa6c7cb92f725d28296ad5165"
source_archive_sha = hashlib.sha256((root / "source.tar").read_bytes()).hexdigest()
new_tag = "ghcr.io/nguyendinhquocx/kaneo-vi-mcp:2.14.1-candidate-7d68e67d-subtask-hide-parent-r1"
new_sha = "8219a13efc9f4c7f08c5d82e5bb70480b0889d8a80909835d9244d3c52bf74d2"
new_image = new_tag + "@sha256:" + new_sha
current_source = "0619ef40a2d4617c2ccf0a473e7eeeb685ef32f2"
current_compose = "650f378742126cc462e79141f7ba25a71988f15c76d37edda0684cd31032fe14"
current_wrapper = "68a17c1cfd60e0b9a785f96a678ee345c1aecdd233ab36315643bb258852611b"

for filename in ("backup-kaneo.next", "kaneo-sync-recovery-metadata.next", "kaneo-migration-verify.next", "run-all.sh"):
    shutil.copyfile(old / filename, root / filename)

compose_path = root / "compose.subtask-hide-parent-r1.yml"
compose = (old / "compose.notifications-nav-r1.yml").read_text(encoding="utf-8")
image_lines = [line.strip().split(": ", 1)[1] for line in compose.splitlines() if line.strip().startswith("image: ghcr.io/nguyendinhquocx/kaneo-vi-mcp:")]
assert len(image_lines) == 1, image_lines
current_image = image_lines[0]
assert current_image.endswith("d3688955c88e106b1058cc139c014be2c5231da4f40877836ad780809f7f7f4d"), current_image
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

replace_line("kaneo-migration-verify.next", "EXPECTED_COMPOSE_SHA256=", new_compose)
replace_line("kaneo-migration-verify.next", "EXPECTED_IMAGE=", "'" + new_image + "'")
new_migration = hashlib.sha256((root / "kaneo-migration-verify.next").read_bytes()).hexdigest()

run_path = root / "run-all.sh"
run = run_path.read_text(encoding="utf-8")
run = run.replace("/home/quoc/kaneo/staging/kaneo-notifications-nav-r1", "/home/quoc/kaneo/staging/kaneo-subtask-hide-parent-r1")
run = run.replace("compose.notifications-nav-r1.yml", "compose.subtask-hide-parent-r1.yml")
run = run.replace("NOTIFICATIONS-NAV-R1", "SUBTASK-HIDE-PARENT-R1")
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
    "CANDIDATE_COMPOSE_SHA256": new_compose,
    "NEW_BACKUP_WRAPPER_SHA256": new_wrapper,
    "NEW_SYNC_METADATA_SHA256": new_sync,
    "NEW_MIGRATION_VERIFIER_SHA256": new_migration,
}
(root / "pins.json").write_text(json.dumps(pins, indent=2) + "\n", encoding="utf-8", newline="\n")

print(json.dumps(pins, indent=2))
