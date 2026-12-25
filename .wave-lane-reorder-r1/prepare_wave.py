from pathlib import Path
import hashlib
import json
import shutil

root = Path(__file__).parent
old = root.parent / ".wave-wake-r4"

source_sha = "ed12ead72b3800d38ccc2b121435d8142b805de5"
source_archive_sha = "1bc0fc78c38fd8aa72cffe77a09fb9326a2fb6babf2346bfae2969a2894d6078"
new_tag = "ghcr.io/nguyendinhquocx/kaneo-vi-mcp:2.14.1-candidate-ed12ead7-lane-reorder-r1"
new_sha = "db7835f85e0e78aba3d3f4e14f8e454f2235fb6d060bcd2ba691cae8432caee4"
new_image = new_tag + "@sha256:" + new_sha

# Current production pins (wake-r4 wave, deployed 2026-12-12)
current_source = "40799d79fd0b25df71be2d5bffcebcf3a2f35be4"
current_compose = "7bd7b13f13507641b2ee6bdec82d4957fdb309363abfbe164254fd8ef64de304"
current_wrapper = "7bc730c22788326433021a6dc6633234c52b53f430a9cfb60852854a8ec9cd55"
current_image = "ghcr.io/nguyendinhquocx/kaneo-vi-mcp:2.14.1-candidate-40799d79-wake-r4@sha256:5a8c785937d9520a3d19610f78a3e507a44d5e0f703d9305857fd61848a18599"

for filename in ("backup-kaneo.next", "kaneo-sync-recovery-metadata.next", "kaneo-migration-verify.next", "run-all.sh"):
    shutil.copyfile(old / filename, root / filename)

compose_path = root / "compose.lane-reorder-r1.yml"
compose = (old / "compose.wake-r4.yml").read_text(encoding="utf-8")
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
run = run.replace("/home/quoc/kaneo/staging/kaneo-wake-r4", "/home/quoc/kaneo/staging/kaneo-lane-reorder-r1")
run = run.replace("compose.wake-r4.yml", "compose.lane-reorder-r1.yml")
run = run.replace("WAKE-R4", "LANE-REORDER-R1")
run = run.replace("the Kaneo wake-r4 candidate (mention-wake + Vault fixes)", "the Kaneo lane-reorder-r1 candidate (board lane reorder contract v34)")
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
