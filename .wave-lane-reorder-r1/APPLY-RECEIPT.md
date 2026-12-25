# APPLY-RECEIPT — wave `lane-reorder-r1` (2026-12-25)

## Kết quả

**KANEO LANE-REORDER-R1 PASS 8/8** (`run-all.sh --plan` PASS rồi `--apply --yes` qua sudo hiển thị; owner chốt deploy sau khi spec v34 + implementation + T5 PASS).

- **Image mới (production):** `ghcr.io/nguyendinhquocx/kaneo-vi-mcp:2.14.1-candidate-ed12ead7-lane-reorder-r1@sha256:db7835f85e0e78aba3d3f4e14f8e454f2235fb6d060bcd2ba691cae8432caee4`
- **Rollback pin:** `ghcr.io/nguyendinhquocx/kaneo-vi-mcp:2.14.1-candidate-40799d79-wake-r4@sha256:5a8c785937d9520a3d19610f78a3e507a44d5e0f703d9305857fd61848a18599` (compose `7bd7b13f…`, source `40799d79…`)
- **Candidate Compose SHA-256:** `e4a3fb0be1fd753cb4226c277e26ff07b2ec3155e27226432996162f0f37c1d0`
- **Source revision:** `ed12ead72b3800d38ccc2b121435d8142b805de5` (Kaneo nhánh `kaneo/prodesk-production`, pushed `0b10e617..ed12ead7`)
- **Source archive SHA-256:** `1bc0fc78c38fd8aa72cffe77a09fb9326a2fb6babf2346bfae2969a2894d6078`
- **Migration head:** không đổi — `0063_broken_hellion`, id 66, count 66, hash `94c2ceed…cb2bfd`, 156/156 columns, 9/9 constraints (wave không có migration mới)
- **Encrypted snapshots:** pre `kaneo-20261225T112346Z`, post `kaneo-20261225T112421Z` — local outbox only, R2 mirror vẫn gated riêng
- **Post-apply:** container healthy trên image mới, `https://kaneo.quoc.app/api/health` → `{"status":"ok"}`, home 200

## Nội dung revision (trên nền wake-r4 `40799d79`)

Board lane reorder contract v34 (spec `SPEC-2026-12-21-kaneo-board-lane-reorder-contract.md`): full-lane snapshot/delta reorder thay cap 200 cũ (stale → 409, malformed → 400, atomic 1 transaction, giữ hidden subtasks); global lock graph với idempotency reservation sau lock prelude ở mọi caller; verified GitHub review receipts (flag-first, PASS-only lookup, server-derived merge SHA, `finalized` ≡ `done`); projection recovery wire exact + web recovery state machine; Hono `Headers` transport fix giữ `Idempotency-Key`. T4 regression matrix + Terra Wave 5 findings (8 mục) đã đóng và nghiệm thu độc lập. Full integration 622/623 — 1 fail là nợ baseline có sẵn từ HEAD (`agent-session-message-attempts` rebind stale), đã chứng minh bằng worktree sạch, không phải regression của wave.

## Build provenance

- Builder: ProDesk native Docker Buildx, `--platform linux/amd64 --no-cache --push`, label revision = `ed12ead72b3800d38ccc2b121435d8142b805de5`.
- Source archive SHA-256: `1bc0fc78c38fd8aa72cffe77a09fb9326a2fb6babf2346bfae2969a2894d6078` (`git archive ed12ead7`).
- Manifest digest: `sha256:db7835f85e0e78aba3d3f4e14f8e454f2235fb6d060bcd2ba691cae8432caee4`.
- GitHub Actions bị disable trên repo nên image build trực tiếp trên ProDesk như các wave trước (wake-r4 cùng cách).

## Còn mở

1. Owner UAT live: kéo card trong cột lớn (>200) và sang cột rỗng; người khác đổi lane thì được toast "đã đổi — tải lại".
2. R2 backup mirror vẫn gated riêng. Staging `/home/quoc/kaneo/staging/kaneo-lane-reorder-r1/` giữ làm receipt.
