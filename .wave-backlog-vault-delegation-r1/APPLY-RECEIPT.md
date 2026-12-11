# APPLY-RECEIPT — wave `backlog-vault-delegation-r1` (2026-12-11)

## Kết quả

**KANEO BACKLOG-VAULT-DELEGATION-R1 PASS 8/8** (guard `run-all.sh --plan` PASS rồi `--apply --yes`; owner chỉ đạo commit/push/deploy).

- **Image mới (production):** `ghcr.io/nguyendinhquocx/kaneo-vi-mcp:2.14.1-candidate-ac814b3f-backlog-vault-delegation-r1@sha256:ff2ac5dd16221d774f059fd84d4e8e07fe9e9720aceb9833866d97387d6001f1`
- **Rollback pin:** `ghcr.io/nguyendinhquocx/kaneo-vi-mcp:2.14.1-candidate-b70e5bef-uat-r1r2-r1@sha256:c087a5874bf172a3b5ec169ebf69f8057d87cb07112de6bd9f6b58ce184a51f3` (compose cũ `fb98dbab…`, source cũ `b70e5bef`)
- **Candidate Compose SHA-256:** `61d62b6c440251106555351fa8c5e0225bc5d2aedbb46121a6f780686f162524`
- **Source revision:** `ac814b3fce4dfc81e94af9abb2ee23a56a35c6a6` (Kaneo nhánh `kaneo/prodesk-production`, pushed `ec2d7c9a..ac814b3f`)
- **Migration head:** `0063_broken_hellion`, id 66, count 66, hash `94c2ceed…cb2bfd`, 156/156 required columns, 9/9 named constraints (verify trước + sau apply)
- **Encrypted snapshots:** pre `kaneo-20261211T132640Z` (`766457bc…`/receipt `f984ee3b…`), post `kaneo-20261211T132714Z` (`6f9dccf2…`/receipt `10beef81…`) — local outbox only, R2 mirror vẫn gated riêng
- **Post-apply:** container healthy, public `https://kaneo.quoc.app/api/health` → `{"status":"ok"}`, root 200, MCP anonymous `tools/list` → 401

## Nội dung revision (SPEC-2026-12-06, card #485)

- Spec 1 (Backlog + Vault): project display toggles, backlog agent-status visibility, agent-authored documents qua MCP với bounded envelopes, durable upload-cleanup lifecycle (migrations 0061–0062), document share links.
- Spec 2 (Scoped Delegation): delegation grants với one-time capability, session-message outbox với claim disclosure boundary, formal-run overlap fences, session mention delivery (migration 0063).
- Verify trước commit: API unit 278, full integration 47 files/491 PASS, web 337 PASS, i18n PASS, Pi targeted PASS (parent rerun). Pi extension companion commit ở python repo `8d574948`.

## Còn mở (không chặn deploy kỹ thuật)

1. **Owner production UAT** trên bản live: backlog toggle qua menu thật, Vault mobile 375/320, delegation invite→claim→work→checkpoint→parent accept, session mention next-turn delivery, Pi restart sau khi sync runtime extension (process-local `enqueued` có thể mất — đúng thiết kế spec).
2. R2 backup mirror vẫn gated riêng.
3. Staging `/home/quoc/kaneo/staging/kaneo-backlog-vault-delegation-r1/build/` (source extract) có thể dọn sau owner UAT PASS; giữ `source.tar`, bundle files và logs làm receipt.

## Build provenance

- Builder: ProDesk native Docker Buildx, `--platform linux/amd64 --no-cache --push`, label revision = `ac814b3fce4dfc81e94af9abb2ee23a56a35c6a6`.
- Source archive SHA-256: `6958eb287abd7d7e24c21c2e728797272794e70e4d774b687ddebaf0c5954d10` (`git archive ac814b3f`, clean committed tree; archive nằm ngoài Git).
- Manifest digest: `sha256:ff2ac5dd16221d774f059fd84d4e8e07fe9e9720aceb9833866d97387d6001f1` (amd64).
