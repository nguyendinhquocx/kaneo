# APPLY-RECEIPT — wave `ui-r3` (2026-12-12)

## Kết quả

**KANEO UI-R3 PASS 8/8** (`run-all.sh --plan` PASS rồi `--apply --yes` qua runner sudo hiển thị; owner chỉ đạo deploy đợt UI).

- **Image mới (production):** `ghcr.io/nguyendinhquocx/kaneo-vi-mcp:2.14.1-candidate-e5254332-ui-r3@sha256:f7580bb2c4f2d115c58e0ff05f1490161c1d4e0825928b9949dfebfc5c7ea9df`
- **Rollback pin:** `ghcr.io/nguyendinhquocx/kaneo-vi-mcp:2.14.1-candidate-336e4259-final-r2@sha256:df00ec745e177115e882c97ab71f044f3848f34646f83a3a22e2e7c80db1fc6e` (compose `d7b8d7ee…`, source `336e4259`)
- **Candidate Compose SHA-256:** `c7bd30ce11e8c3edc2b2d611c02ec32992116586436cd2273d643c804c9025a1`
- **Source revision:** `e52543320fedba2b0fd369572031fed714a8f7c2` (Kaneo nhánh `kaneo/prodesk-production`, pushed `d4dfe3ca..e5254332`)
- **Migration head:** không đổi — `0063_broken_hellion`, id 66, count 66, hash `94c2ceed…cb2bfd`, 156/156 columns, 9/9 constraints
- **Encrypted snapshots:** pre `kaneo-20261212T084345Z`, post `kaneo-20261212T084419Z` — local outbox only, R2 mirror vẫn gated riêng
- **Post-apply:** container healthy, `https://kaneo.quoc.app/api/health` → `{"status":"ok"}`, root 200

## Nội dung revision (trên nền final-batch-r2 `336e4259`)

- `ffb365ca` fix(web): Vault list bỏ dòng agent; delegation panel chỉ hiện grant sống (bỏ heading + dòng gộp revoked); empty-state giao hàng inline cùng hàng nút; comment owner bỏ icon copy-link (chỉ sửa/xoá).
- `8e1cc580` style(web): biome format các file đã chạm + bỏ fragment thừa.
- `e5254332` fix(web+mcp): nút Trạng thái giao gate theo tag mention hoặc comment do agent viết (attempt thật không bị ẩn); whoami denylist mở rộng (password/secret/apiKey/authorization/cookie).
- Python companion đã push cùng đợt (`0f1e252c` presence fix + `95420d0e` guard/poller recovery) — Pi runtime laptop + ProDesk đã sync trước đó.

## Còn mở

1. Owner nghiệm thu mắt trên bản live: Vault list/header mới, khối Uỷ quyền, nút giao, Vault mobile 375/320.
2. Distill tri thức vận hành vào skill `kaneo-agent-control` + README extension + `AGENTS.md` (todo #128) — notes thô ở `docs/specs/.working/SPEC-2026-12-06-UAT-NOTES.md`.
3. Thu hồi share link UAT cũ khi owner xem xong.
4. R2 backup mirror vẫn gated riêng. Staging `/home/quoc/kaneo/staging/kaneo-ui-r3/` giữ làm receipt.

## Build provenance

- Builder: ProDesk native Docker Buildx, `--platform linux/amd64 --no-cache --push`, label revision = `e52543320fedba2b0fd369572031fed714a8f7c2`.
- Source archive SHA-256: `e4aff0886acdc96949ac57f2fbbe6a8afe09715cd6cff62e8598f0b3ecfffff0` (`git archive e5254332`).
- Manifest digest: `sha256:f7580bb2c4f2d115c58e0ff05f1490161c1d4e0825928b9949dfebfc5c7ea9df` (amd64).
