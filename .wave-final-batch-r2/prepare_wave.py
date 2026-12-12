from pathlib import Path
import hashlib
import json
import shutil

root = Path(__file__).parent
old = root.parent / ".wave-backlog-vault-delegation-r1"

source_sha = "336e4259ac65865d87f0a03a097e75c85c025c91"
source_archive_sha = "1cfcb8b1c6c158de30e68257cdc334bfc405aa0415f95a58bef4020f40305d2d"
new_tag = "ghcr.io/nguyendinhquocx/kaneo-vi-mcp:2.14.1-candidate-336e4259-final-r2"
new_sha = "df00ec745e177115e882c97ab71f044f3848f34646f83a3a22e2e7c80db1fc6e"
new_image = new_tag + "@sha256:" + new_sha

# Current production pins (r1 wave, deployed 2026-12-11)
current_source = "ac814b3fce4dfc81e94af9abb2ee23a56a35c6a6"
current_compose = "61d62b6c440251106555351fa8c5e0225bc5d2aedbb46121a6f780686f162524"
current_wrapper = "5f16a9820f97675866d5eedd3836ccc6e73c224f421817eadd99a0b6fb429b9b"
current_image = "ghcr.io/nguyendinhquocx/kaneo-vi-mcp:2.14.1-candidate-ac814b3f-backlog-vault-delegation-r1@sha256:ff2ac5dd16221d774f059fd84d4e8e07fe9e9720aceb9833866d97387d6001f1"

for filename in ("backup-kaneo.next", "kaneo-sync-recovery-metadata.next", "kaneo-migration-verify.next", "run-all.sh"):
    shutil.copyfile(old / filename, root / filename)

# --- candidate Compose: only the app image pin changes ---
compose_path = root / "compose.final-batch-r2.yml"
compose = (old / "compose.backlog-vault-delegation-r1.yml").read_text(encoding="utf-8")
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

# --- migration verifier: NO new migrations this wave (head stays 0063/66) ---
replace_line("kaneo-migration-verify.next", "EXPECTED_COMPOSE_SHA256=", new_compose)
replace_line("kaneo-migration-verify.next", "EXPECTED_IMAGE=", "'" + new_image + "'")
new_migration = hashlib.sha256((root / "kaneo-migration-verify.next").read_bytes()).hexdigest()

# --- run-all.sh: wave identity + pins ---
run_path = root / "run-all.sh"
run = run_path.read_text(encoding="utf-8")
run = run.replace("/home/quoc/kaneo/staging/kaneo-backlog-vault-delegation-r1", "/home/quoc/kaneo/staging/kaneo-final-batch-r2")
run = run.replace("compose.backlog-vault-delegation-r1.yml", "compose.final-batch-r2.yml")
run = run.replace("BACKLOG-VAULT-DELEGATION-R1", "FINAL-BATCH-R2")
run = run.replace("the Kaneo backlog/vault + delegation candidate", "the Kaneo final-batch r2 candidate (UAT fixes)")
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
