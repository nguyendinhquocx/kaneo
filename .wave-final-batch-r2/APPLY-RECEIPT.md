# APPLY-RECEIPT — wave `final-batch-r2` (2026-12-12)

## Kết quả

**KANEO FINAL-BATCH-R2 PASS 8/8** (`run-all.sh --plan` PASS rồi `--apply --yes` qua runner sudo hiển thị; owner chỉ đạo deploy đợt cuối gộp mọi fix UAT).

- **Image mới (production):** `ghcr.io/nguyendinhquocx/kaneo-vi-mcp:2.14.1-candidate-336e4259-final-r2@sha256:df00ec745e177115e882c97ab71f044f3848f34646f83a3a22e2e7c80db1fc6e`
- **Rollback pin:** `ghcr.io/nguyendinhquocx/kaneo-vi-mcp:2.14.1-candidate-ac814b3f-backlog-vault-delegation-r1@sha256:ff2ac5dd16221d774f059fd84d4e8e07fe9e9720aceb9833866d97387d6001f1` (compose `61d62b6c…`, source `ac814b3f`)
- **Candidate Compose SHA-256:** `d7b8d7ee2369c78cbdf2bb93578cf7f1b6f6a2c340ce375c556cbdb4f496041a`
- **Source revision:** `336e4259ac65865d87f0a03a097e75c85c025c91` (Kaneo nhánh `kaneo/prodesk-production`, pushed `03dbeed5..336e4259`)
- **Migration head:** không đổi — `0063_broken_hellion`, id 66, count 66, hash `94c2ceed…cb2bfd`, 156/156 required columns, 9/9 named constraints (verify trước + sau apply)
- **Encrypted snapshots:** pre `kaneo-20261212T064027Z` (`dc003ca5…`/receipt `5801b6dd…`), post `kaneo-20261212T064101Z` (`1d3f1ad0…`/receipt `5125d5d1…`) — local outbox only, R2 mirror vẫn gated riêng
- **Post-apply:** container healthy, public `https://kaneo.quoc.app/api/health` → `{"status":"ok"}`, root 200, MCP anonymous `tools/list` → 401

## Nội dung revision (fix UAT trên nền r1 `ac814b3f`)

- `1231c0d7` fix(mcp): list_documents path không trailing slash + regression test.
- `ef1c1e6d` fix(web): agent attribution gọn 1 hàng (list + header document), share view bỏ dòng thừa, composer bình luận document theo vỏ activity.
- `53093493` fix(mcp): whoami strip credential fields (session token không lọt vào model-visible output).
- `088a358f` fix(agent-session): bound-card comment routes nhận `mentionSessionIds` và enqueue session-mention trong cùng transaction tạo comment.
- `336e4259` fix(web): header comment agent 1 hàng truncate ellipsis, nút Trạng thái giao chỉ hiện ở comment có mention, khối Uỷ quyền gộp grant revoked thành 1 dòng.
- Python companion (repo `code-python` main, pushed): startup always-on tools + delegation handshake trio (`5bff8602`/`2896b8b7`/`2aa8768f`), session-mention poller followUp+trigger (`a7832488`/`a7b0bc84`/`db1d2c7f`), card comment tools forward `mentionSessionIds` (`ef564e43`). Runtime laptop + ProDesk đã sync.

## Còn mở

1. **Live verify mention-wake trọn vòng** trên bản production này (parent gửi mention kèm `mentionSessionIds` → delegated child idle tự thức → rework → accept) — chạy ngay sau deploy bằng ProDesk tab child.
2. Owner UAT mắt trên bản live: Vault UI mới, header comment mới, khối Uỷ quyền mới.
3. R2 backup mirror vẫn gated riêng.
4. Staging `/home/quoc/kaneo/staging/kaneo-final-batch-r2/` giữ làm receipt; dọn sau UAT pass.

## Build provenance

- Builder: ProDesk native Docker Buildx, `--platform linux/amd64 --no-cache --push`, label revision = `336e4259ac65865d87f0a03a097e75c85c025c91`.
- Source archive SHA-256: `1cfcb8b1c6c158de30e68257cdc334bfc405aa0415f95a58bef4020f40305d2d` (`git archive 336e4259`, clean committed tree; archive nằm ngoài Git).
- Manifest digest: `sha256:df00ec745e177115e882c97ab71f044f3848f34646f83a3a22e2e7c80db1fc6e` (amd64).
