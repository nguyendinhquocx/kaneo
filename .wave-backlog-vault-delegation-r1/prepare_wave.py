from pathlib import Path
import hashlib
import json
import shutil

root = Path(__file__).parent
old = root.parent / ".wave-uat-r1r2-r1"

source_sha = "ac814b3fce4dfc81e94af9abb2ee23a56a35c6a6"
source_archive_sha = "6958eb287abd7d7e24c21c2e728797272794e70e4d774b687ddebaf0c5954d10"
new_tag = "ghcr.io/nguyendinhquocx/kaneo-vi-mcp:2.14.1-candidate-ac814b3f-backlog-vault-delegation-r1"
new_sha = "ff2ac5dd16221d774f059fd84d4e8e07fe9e9720aceb9833866d97387d6001f1"
new_image = new_tag + "@sha256:" + new_sha

# Current production pins (surveyed on ProDesk: uat-r1r2-r1 wave, healthy)
current_source = "b70e5bef2bb577cb218145803cd00283aeb17a66"
current_compose = "fb98dbabb706e8de14d3d00eecf957d777e0edcd386e000fd28b81cdfcd356e9"
current_wrapper = "9d97e146c803d1a4475ae8812cf1cbbe9fb36c79956998ffa94e869efe2ee0ad"
current_image = "ghcr.io/nguyendinhquocx/kaneo-vi-mcp:2.14.1-candidate-b70e5bef-uat-r1r2-r1@sha256:c087a5874bf172a3b5ec169ebf69f8057d87cb07112de6bd9f6b58ce184a51f3"

for filename in ("backup-kaneo.next", "kaneo-sync-recovery-metadata.next", "kaneo-migration-verify.next", "run-all.sh"):
    shutil.copyfile(old / filename, root / filename)

# --- candidate Compose: only the app image pin changes ---
compose_path = root / "compose.backlog-vault-delegation-r1.yml"
compose = (old / "compose.uat-r1r2-r1.yml").read_text(encoding="utf-8")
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

# --- migration verifier: new head 0063 (0061-0063 this wave) ---
new_columns = [
    ("asset_upload_cleanup_intent", "object_key"),
    ("asset_upload_cleanup_intent", "owner_type"),
    ("asset_upload_cleanup_intent", "owner_id"),
    ("asset_upload_cleanup_intent", "workspace_id"),
    ("asset_upload_cleanup_intent", "kind"),
    ("asset_upload_cleanup_intent", "state"),
    ("asset_upload_cleanup_intent", "created_at"),
    ("asset_upload_cleanup_intent", "updated_at"),
    ("asset_upload_cleanup_intent", "expected_size"),
    ("asset_upload_cleanup_intent", "expires_at"),
    ("asset", "source_object_key"),
    ("asset", "pending_until"),
    ("document_comment", "agent_actor"),
    ("document_comment", "client_action_key"),
    ("document_comment", "client_action_fingerprint"),
    ("document", "created_by_agent_actor"),
    ("document", "last_edited_by_agent_actor"),
    ("agent_delegation_grant", "id"),
    ("agent_delegation_grant", "parent_binding_id"),
    ("agent_delegation_grant", "parent_binding_generation"),
    ("agent_delegation_grant", "user_id"),
    ("agent_delegation_grant", "project_id"),
    ("agent_delegation_grant", "parent_task_id"),
    ("agent_delegation_grant", "root_task_id"),
    ("agent_delegation_grant", "target_session_id"),
    ("agent_delegation_grant", "target_principal_id"),
    ("agent_delegation_grant", "claimed_session_id"),
    ("agent_delegation_grant", "agent_principal_id"),
    ("agent_delegation_grant", "status"),
    ("agent_delegation_grant", "generation"),
    ("agent_delegation_grant", "invite_hash"),
    ("agent_delegation_grant", "invite_expires_at"),
    ("agent_delegation_grant", "capability_hash"),
    ("agent_delegation_grant", "capability_expires_at"),
    ("agent_delegation_grant", "vault_doc_ids_json"),
    ("agent_delegation_grant", "vault_write_doc_ids_json"),
    ("agent_delegation_grant", "vault_create_project_id"),
    ("agent_delegation_grant", "checkpoint_summary"),
    ("agent_delegation_grant", "checkpoint_at"),
    ("agent_delegation_grant", "claimed_at"),
    ("agent_delegation_grant", "expires_at"),
    ("agent_delegation_grant", "released_at"),
    ("agent_delegation_grant", "revoked_at"),
    ("agent_delegation_grant", "revoked_reason"),
    ("agent_delegation_grant", "created_at"),
    ("agent_delegation_grant", "updated_at"),
    ("agent_delegation_grant", "revision"),
    ("agent_session_message", "id"),
    ("agent_session_message", "comment_id"),
    ("agent_session_message", "task_id"),
    ("agent_session_message", "recipient_session_id"),
    ("agent_session_message", "recipient_principal_id"),
    ("agent_session_message", "sender_user_id"),
    ("agent_session_message", "sender_session_id"),
    ("agent_session_message", "attempt_id"),
    ("agent_session_message", "client_action_key"),
    ("agent_session_message", "resend_action_key"),
    ("agent_session_message", "credential_fingerprint"),
    ("agent_session_message", "auth_mode"),
    ("agent_session_message", "source_binding_id"),
    ("agent_session_message", "source_binding_generation"),
    ("agent_session_message", "comment_updated_at"),
    ("agent_session_message", "comment_content_hash"),
    ("agent_session_message", "state"),
    ("agent_session_message", "claimed_at"),
    ("agent_session_message", "claimed_lease_expires_at"),
    ("agent_session_message", "enqueued_at"),
    ("agent_session_message", "expires_at"),
    ("agent_session_message", "created_at"),
    ("agent_session_message", "updated_at"),
]
tuples = ",".join(f"('{t}','{c}')" for t, c in new_columns)
replace_line("kaneo-migration-verify.next", "EXPECTED_COMPOSE_SHA256=", new_compose)
replace_line("kaneo-migration-verify.next", "EXPECTED_IMAGE=", "'" + new_image + "'")
replace_line("kaneo-migration-verify.next", "EXPECTED_HEAD_ID=", "66")
replace_line("kaneo-migration-verify.next", "EXPECTED_HEAD_HASH=", "94c2ceed1a4b828546f10d9d6ad926b20b88cdc35a54187fe002587772cb2bfd")
replace_line("kaneo-migration-verify.next", "EXPECTED_MIGRATION_COUNT=", "66")
replace_line("kaneo-migration-verify.next", "EXPECTED_REQUIRED_COLUMNS=", str(86 + len(new_columns)))
replace_once(
    "kaneo-migration-verify.next",
    "('task','agent_hidden')) SELECT count(*)::text FROM expected",
    "('task','agent_hidden')," + tuples + ") SELECT count(*)::text FROM expected",
)
replace_once(
    "kaneo-migration-verify.next",
    "head=0060_agent_hidden_context_items",
    "head=0063_broken_hellion",
)
new_migration = hashlib.sha256((root / "kaneo-migration-verify.next").read_bytes()).hexdigest()

# --- run-all.sh: wave identity + pins ---
run_path = root / "run-all.sh"
run = run_path.read_text(encoding="utf-8")
run = run.replace("/home/quoc/kaneo/staging/kaneo-uat-r1r2-r1", "/home/quoc/kaneo/staging/kaneo-backlog-vault-delegation-r1")
run = run.replace("compose.uat-r1r2-r1.yml", "compose.backlog-vault-delegation-r1.yml")
run = run.replace("UAT-R1R2-R1", "BACKLOG-VAULT-DELEGATION-R1")
run = run.replace("the Kaneo UAT R1+R2 candidate", "the Kaneo backlog/vault + delegation candidate")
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
print("new required columns:", 86 + len(new_columns))
