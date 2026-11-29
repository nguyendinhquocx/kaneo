# SUBTASK-TOAST-R2 — APPLY-RECEIPT

**Status: APPLIED 2026-11-29 (guarded wave, single apply attempt, PASS 8/8)**

## What shipped
Commit `6eaafb24ee4ec8ee83d2a8ef40b1fae25cbd2257` — review-round-2 web polish:
- `fix(web): normalize server error body in subtask toast` (`d2c3eb98`, round-1 polish)
- `fix(web): extract error-detail normalizer + break-words toast description`
  (`6eaafb24`): extracted `normalizeErrorDetail` (plain-text passthrough, JSON
  message/error unwrap with empty-message fallback, code-point-safe 300-char
  cap) with 8 unit tests; `break-words` on toast descriptions so long tokens
  stop clipping horizontally on narrow viewports.

Deployed together with the extension round-2 fixes already synced to laptop
runtime (`eb618ae7` → `68948e93`, python repo).

## Image
`ghcr.io/nguyendinhquocx/kaneo-vi-mcp:2.14.1-candidate-6eaafb24-subtask-toast-r2`
- Index digest `sha256:97eae1c70e0adb98505dc515a55a98d8bd62741c3dbaba52359b744a9256a6d9`
- Built on ProDesk native buildx from `git archive HEAD`; source.tar sha256
  `d1f74735337d21ff78817a8f7bfa1d46b18e9da1f9025c5216fff57b178f27d5`
- Config label revision verified == `6eaafb24…` after pull

## Production state after apply
- Compose `/srv/kaneo/compose.yml` sha256 `fba5f544860a321245866e3a62234ec74d9efe5605868c3ba259e924511362ce`
- Container `kaneo` healthy on the candidate digest pin; `/api/health` → `{"status":"ok"}`
- Migration/schema unchanged: head id=61, hash `99e75cd5…`, columns 72/72 (verified twice)

## Snapshots — R2 mirror DONE
- Pre-apply  `kaneo-20261129T145316Z` PASS, mirrored to `kaneo-backups-prod` PASS
- Post-apply `kaneo-20261129T145343Z` PASS, mirrored to `kaneo-backups-prod` PASS
(mirror via the reviewed `mirror-kaneo-backup-r2.sh` gate, same ceremony session)

## Rollback pin
`ghcr.io/nguyendinhquocx/kaneo-vi-mcp:2.14.1-candidate-7db7f53d-subtask-toast-r1@sha256:c2ca6d327cc92dc21fb1952513f0c1c8ca3aefaab5da95965693d29b8ca5e05a`
+ compose `efe9abec3f839371ba55e51b589533604bc2cc397f1c08bf1b816bc155563bef`
(installed as PREVIOUS pair in the wrapper; DB restore from pre-apply snapshot if needed)

## Ceremony history
1. First apply attempt: terminal session closed before the sudo password was
   entered — nothing executed (no log, no state change). Verified remote state
   unchanged, retried.
2. Retry: PLAN PASS earlier, APPLY PASS 8/8 in ~35s, no manual intervention.
3. R2 mirror run as a follow-up sudo step in the same session (sudo cache).

## Wave-pattern debt carried forward (documented, not fixed this wave)
- Phase-aware rollback design for the one-shot apply script (Terra F5)
- Migration verifier diagnostic label refresh (Luna round-1 F-06)
- i18n mapping of known fence reasons (GLM KF-4)
