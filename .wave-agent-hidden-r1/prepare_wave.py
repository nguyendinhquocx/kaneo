from pathlib import Path
import hashlib
import json
import shutil

root = Path(__file__).parent
old = root.parent / ".wave-subtask-hide-parent-r1"

source_sha = "b546535c06e741ec236fd652338f03e60a4e05f3"
source_archive_sha = hashlib.sha256((root / "source.tar").read_bytes()).hexdigest()
new_tag = "ghcr.io/nguyendinhquocx/kaneo-vi-mcp:2.14.1-candidate-b546535c-agent-hidden-r1"
new_sha = "927e5db3482a18296400e7f9ca86889c052fec409b58598672b75cbcd9072a63"
new_image = new_tag + "@sha256:" + new_sha

# Current production pins (surveyed on ProDesk before preparing this wave)
current_source = "31ad505b105ae95fa6c7cb92f725d28296ad5165"
current_compose = "8c6ff20777788c48fa9067aa0e3c55c7515124954cc3cce89dec220ec5432333"
current_wrapper = "693a1ec0c9084b0c9b43a0faeec9a815246fd13c6d81e656232430d1d7aacdcc"

for filename in ("backup-kaneo.next", "kaneo-sync-recovery-metadata.next", "kaneo-migration-verify.next", "run-all.sh"):
    shutil.copyfile(old / filename, root / filename)

# --- candidate Compose: only the app image pin changes ---
compose_path = root / "compose.agent-hidden-r1.yml"
compose = (old / "compose.subtask-hide-parent-r1.yml").read_text(encoding="utf-8")
image_lines = [line.strip().split(": ", 1)[1] for line in compose.splitlines() if line.strip().startswith("image: ghcr.io/nguyendinhquocx/kaneo-vi-mcp:")]
assert len(image_lines) == 1, image_lines
current_image = image_lines[0]
assert current_image.endswith("8219a13efc9f4c7f08c5d82e5bb70480b0889d8a80909835d9244d3c52bf74d2"), current_image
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
new_sync = hashlib.sha256((root / "kaneo-migration-verify.next").name and (root / "kaneo-sync-recovery-metadata.next").read_bytes()).hexdigest()

# --- migration verifier: compose/image pins + migration 0060 expectations ---
replace_line("kaneo-migration-verify.next", "EXPECTED_COMPOSE_SHA256=", new_compose)
replace_line("kaneo-migration-verify.next", "EXPECTED_IMAGE=", "'" + new_image + "'")
replace_line("kaneo-migration-verify.next", "EXPECTED_HEAD_ID=", "63")
replace_line("kaneo-migration-verify.next", "EXPECTED_HEAD_HASH=", "cb4371b09df22d1a58d276a82bf51068245d918e36476266d2ba543cebad8d5c")
replace_line("kaneo-migration-verify.next", "EXPECTED_MIGRATION_COUNT=", "63")
replace_line("kaneo-migration-verify.next", "EXPECTED_REQUIRED_COLUMNS=", "86")
replace_line("kaneo-migration-verify.next", "EXPECTED_REQUIRED_CONSTRAINTS=", "9")

migration_path = root / "kaneo-migration-verify.next"
migration_text = migration_path.read_text(encoding="utf-8")
anchor_columns = "('agent_session_presence','comment_delivery_version')) SELECT count(*)::text FROM expected"
assert migration_text.count(anchor_columns) == 1
extra_columns = (
    ",('owner_mutation_receipt','id'),('owner_mutation_receipt','actor_user_id'),"
    "('owner_mutation_receipt','operation'),('owner_mutation_receipt','client_action_key_hash'),"
    "('owner_mutation_receipt','request_fingerprint'),('owner_mutation_receipt','result_task_id'),"
    "('owner_mutation_receipt','result_activity_id'),('owner_mutation_receipt','state'),"
    "('owner_mutation_receipt','created_at'),('owner_mutation_receipt','updated_at'),"
    "('owner_mutation_receipt','expires_at'),('activity','agent_hidden'),('task','agent_hidden')"
)
migration_text = migration_text.replace(anchor_columns, "('agent_session_presence','comment_delivery_version')" + extra_columns + ") SELECT count(*)::text FROM expected")
anchor_tables = "AND t.relname IN ('github_integration','agent_session_binding','agent_session_delivery') AND c.conname IN ('github_integration_project_id_unique','github_integration_project_id_project_id_fk','agent_session_binding_task_id_task_id_fk','agent_session_binding_project_id_project_id_fk','agent_session_binding_agent_principal_id_agent_principal_id_fk','agent_session_delivery_binding_id_agent_session_binding_id_fk','agent_session_delivery_action_key_unique');"
assert migration_text.count(anchor_tables) == 1
new_tables = "AND t.relname IN ('github_integration','agent_session_binding','agent_session_delivery','owner_mutation_receipt') AND c.conname IN ('github_integration_project_id_unique','github_integration_project_id_project_id_fk','agent_session_binding_task_id_task_id_fk','agent_session_binding_project_id_project_id_fk','agent_session_binding_agent_principal_id_agent_principal_id_fk','agent_session_delivery_binding_id_agent_session_binding_id_fk','agent_session_delivery_action_key_unique','owner_mutation_receipt_actor_operation_key_unique','owner_mutation_receipt_actor_user_id_user_id_fk');"
migration_text = migration_text.replace(anchor_tables, new_tables)
replace_once_text = "head=0059_agent_session_presence_delivery_version"
assert migration_text.count(replace_once_text) == 1
migration_text = migration_text.replace(replace_once_text, "head=0060_agent_hidden_context_items")
migration_path.write_text(migration_text, encoding="utf-8", newline="\n")
new_migration = hashlib.sha256(migration_path.read_bytes()).hexdigest()

# --- run-all.sh: wave identity + pins ---
run_path = root / "run-all.sh"
run = run_path.read_text(encoding="utf-8")
run = run.replace("/home/quoc/kaneo/staging/kaneo-subtask-hide-parent-r1", "/home/quoc/kaneo/staging/kaneo-agent-hidden-r1")
run = run.replace("compose.subtask-hide-parent-r1.yml", "compose.agent-hidden-r1.yml")
run = run.replace("SUBTASK-HIDE-PARENT-R1", "AGENT-HIDDEN-R1")
run = run.replace("the Kaneo agent comment collaboration candidate", "the Kaneo agent-hidden context items candidate")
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

# run-all.sh requires the *production* wrapper to currently match CURRENT_WRAPPER_SHA256,
# and installs NEW_WRAPPER_SHA256 — both asserted above; also the migration verifier grep
# for the expected migration-head tag inside its own PASS line is cosmetic only.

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
