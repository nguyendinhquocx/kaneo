# SUBTASK-TOAST-R1 — APPLY-RECEIPT

**Status: APPLIED 2026-11-29 (guarded wave, single attempt, PASS 8/8)**

## What shipped
Commit `7db7f53dc3e21b78029a7b7bdaca86dd882d3124` — `fix(web): surface server reason when
subtask creation fails` (branch `kaneo/prodesk-production`, pushed to `github-main`).

The add-subtask catch swallowed the API error and toasted only the generic localized
label. Now the server reason is appended, so fenced writes explain themselves, e.g.
`Cannot change a task relation inside an active agent binding tree` when a card has an
active agent session (found live on TOD-342).

## Image
`ghcr.io/nguyendinhquocx/kaneo-vi-mcp:2.14.1-candidate-7db7f53d-subtask-toast-r1`
- Index digest `sha256:c2ca6d327cc92dc21fb1952513f0c1c8ca3aefaab5da95965693d29b8ca5e05a`
- Built on ProDesk native buildx from `git archive HEAD` only; source.tar sha256
  `1c7e1d440faf860eb19d1133efd1f14877ef13e02bc1250f5c6aa46033c570b3`
- Config label `org.opencontainers.image.revision` verified == `7db7f53d…` via
  `docker image inspect` after pull

## Production state after apply
- Compose `/srv/kaneo/compose.yml` sha256 `efe9abec3f839371ba55e51b589533604bc2cc397f1c08bf1b816bc155563bef`
- Container `kaneo` healthy on the candidate digest pin; `https://kaneo.quoc.app/api/health`
  → `{"status":"ok"}`
- Migration/schema **unchanged by design**: head `0058_agent_session_delivery_generation`,
  id=61, hash `99e75cd5…`, columns 72/72 — verified twice (step 1 + step 7)

## Snapshots (local outbox; R2 mirror is a separate owner gate)
- Pre-apply  `kaneo-20261129T091947Z` PASS (receipt `eb6ce762…`)
- Post-apply `kaneo-20261129T092015Z` PASS (receipt `73f79aaa…`)

## Rollback pin
`ghcr.io/nguyendinhquocx/kaneo-vi-mcp:2.14.0-candidate-3eb19f9e-scope-lock-r1@sha256:7c0539b63ef690ac74e30632ed0a2dff0b22775cd16c230d42f6f64aa15c0877`
+ compose `128f0e58d28b6f8fc1bf8fa2ceca198903a5b3afa47f08e661c9b106802aaaad`
(installed as PREVIOUS pair in the backup wrapper; restore DB from pre-apply snapshot if needed)

## Ceremony history
1. PLAN attempt 1 BLOCKED: survey check compared live install metadata against an inline
   literal from the previous wave (template hardcodes `source_now` against a 40-hex
   literal; generator only substituted the constant). Fixed by substituting the literal
   with `"$CURRENT_SOURCE_REVISION"`.
2. Also pre-fixed before attempt 1: index-digest image was not pulled locally
   (label check would fail) — pulled by index digest first.
3. PLAN attempt 2 PASS → APPLY PASS (65s), single apply attempt, no manual intervention.
