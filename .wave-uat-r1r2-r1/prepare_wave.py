from pathlib import Path
import hashlib
import json
import shutil

root = Path(__file__).parent
old = root.parent / ".wave-workspace-tools-r1"

source_sha = "b70e5bef2bb577cb218145803cd00283aeb17a66"
source_archive_sha = hashlib.sha256((root / "source.tar").read_bytes()).hexdigest()
new_tag = "ghcr.io/nguyendinhquocx/kaneo-vi-mcp:2.14.1-candidate-b70e5bef-uat-r1r2-r1"
new_sha = "c087a5874bf172a3b5ec169ebf69f8057d87cb07112de6bd9f6b58ce184a51f3"
new_image = new_tag + "@sha256:" + new_sha

# Current production pins (surveyed on ProDesk before preparing this wave)
current_source = "edd45b786fc2b5e75f5f55d66a9f838de9311099"
current_compose = "69a6b8ee10aa9721bf3e37acf5a726f84cf1c688f7879ecbd6e0db0c14a9e8ae"
current_wrapper = "11323d793379da92e0405bf94a1d15acdd62244e8dcc325741f915a57035abd3"

for filename in ("backup-kaneo.next", "kaneo-sync-recovery-metadata.next", "kaneo-migration-verify.next", "run-all.sh"):
    shutil.copyfile(old / filename, root / filename)

# --- candidate Compose: only the app image pin changes ---
compose_path = root / "compose.uat-r1r2-r1.yml"
compose = (old / "compose.workspace-tools-r1.yml").read_text(encoding="utf-8")
image_lines = [line.strip().split(": ", 1)[1] for line in compose.splitlines() if line.strip().startswith("image: ghcr.io/nguyendinhquocx/kaneo-vi-mcp:")]
assert len(image_lines) == 1, image_lines
current_image = image_lines[0]
assert current_image.endswith("77bf2695b1c33fa0a062308e6f7297dc0faaee618fb2e5cc7385609c70142d46"), current_image
compose_path.write_text(compose.replace(current_image, new_image), encoding="utf-8", newline="\n")
new_compose = hashlib.sha256(compose_path.read_bytes()).hexdigest()


def replace_line(filename, prefix, value):
    path = root / filename
    lines = path.read_text(encoding="utf-8").splitlines()
    indexes = [index for index, line in enumerate(lines) if line.startswith(prefix)]
    assert len(indexes) == 1, (filename, prefix, len(indexes))
    lines[indexes[0]] = prefix + value
    path.write_text("\n".join(lines) + "\n", encoding="utf-8", newline="\n")


def replace_once(filename, old_text, new_text):
    path = root / filename
    text = path.read_text(encoding="utf-8")
    assert text.count(old_text) == 1, (filename, old_text[:60], text.count(old_text))
    path.write_text(text.replace(old_text, new_text), encoding="utf-8", newline="\n")


# --- backup wrapper pins ---
replace_line("backup-kaneo.next", "PREVIOUS_COMPOSE_SHA256=", current_compose)
replace_line("backup-kaneo.next", "PREVIOUS_IMAGE_REF=", "'" + current_image + "'")
replace_line("backup-kaneo.next", "CANDIDATE_COMPOSE_SHA256=", new_compose)
replace_line("backup-kaneo.next", "CANDIDATE_IMAGE_REF=", "'" + new_image + "'")
new_wrapper = hashlib.sha256((root / "backup-kaneo.next").read_bytes()).hexdigest()

# --- recovery metadata adapter pins ---
replace_line("kaneo-sync-recovery-metadata.next", "EXPECTED_SOURCE_REVISION=", "'" + source_sha + "'")
replace_line("kaneo-sync-recovery-metadata.next", "EXPECTED_COMPOSE_SHA256=", new_compose)
replace_line("kaneo-sync-recovery-metadata.next", "EXPECTED_IMAGE=", "'" + new_image + "'")
replace_line("kaneo-sync-recovery-metadata.next", "EXPECTED_PREVIOUS_IMAGE=", "'" + current_image + "'")
replace_line("kaneo-sync-recovery-metadata.next", "EXPECTED_BACKUP_WRAPPER_SHA256=", new_wrapper)
new_sync = hashlib.sha256((root / "kaneo-sync-recovery-metadata.next").read_bytes()).hexdigest()

# --- migration verifier: only compose/image pins change; no new migration this wave
#     (head stays 0060_agent_hidden_context_items, id 63, 86 columns, 9 constraints) ---
replace_line("kaneo-migration-verify.next", "EXPECTED_COMPOSE_SHA256=", new_compose)
replace_line("kaneo-migration-verify.next", "EXPECTED_IMAGE=", "'" + new_image + "'")
new_migration = hashlib.sha256((root / "kaneo-migration-verify.next").read_bytes()).hexdigest()

# --- run-all.sh: wave identity + pins ---
run_path = root / "run-all.sh"
run = run_path.read_text(encoding="utf-8")
run = run.replace("/home/quoc/kaneo/staging/kaneo-workspace-tools-r1", "/home/quoc/kaneo/staging/kaneo-uat-r1r2-r1")
run = run.replace("compose.workspace-tools-r1.yml", "compose.uat-r1r2-r1.yml")
run = run.replace("WORKSPACE-TOOLS-R1", "UAT-R1R2-R1")
run = run.replace("the Kaneo workspace tools candidate", "the Kaneo UAT R1+R2 candidate")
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
