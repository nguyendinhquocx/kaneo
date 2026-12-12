# APPLY-RECEIPT — wave `wake-r4` (2026-12-12)

## Kết quả

**KANEO WAKE-R4 PASS 8/8** (`run-all.sh --plan` PASS rồi `--apply --yes` qua runner sudo hiển thị; owner chỉ đạo deploy sau khi vá toàn bộ bug gom từ UAT full-flow + các vòng Terra gate).

- **Image mới (production):** `ghcr.io/nguyendinhquocx/kaneo-vi-mcp:2.14.1-candidate-40799d79-wake-r4@sha256:5a8c785937d9520a3d19610f78a3e507a44d5e0f703d9305857fd61848a18599`
- **Rollback pin:** `ghcr.io/nguyendinhquocx/kaneo-vi-mcp:2.14.1-candidate-e5254332-ui-r3@sha256:f7580bb2c4f2d115c58e0ff05f1490161c1d4e0825928b9949dfebfc5c7ea9df` (compose `c7bd30ce…`, source `e5254332`)
- **Candidate Compose SHA-256:** `7bd7b13f13507641b2ee6bdec82d4957fdb309363abfbe164254fd8ef64de304`
- **Source revision:** `40799d79fd0b25df71be2d5bffcebcf3a2f35be4` (Kaneo nhánh `kaneo/prodesk-production`, pushed `b10a0815..40799d79`)
- **Migration head:** không đổi — `0063_broken_hellion`, id 66, count 66, hash `94c2ceed…cb2bfd`, 156/156 columns, 9/9 constraints
- **Encrypted snapshots:** pre `kaneo-20261212T121800Z`, post `kaneo-20261212T121834Z` — local outbox only, R2 mirror vẫn gated riêng
- **Post-apply:** container healthy, `https://kaneo.quoc.app/api/health` → `{"status":"ok"}`, root 200

## Nội dung revision (trên nền ui-r3 `e5254332`)

1. **Mention-wake sống lại mọi chiều** (`7e72ea2c` + các vòng gate sau): bỏ phép so fingerprint người-gửi/người-nhận khỏi claim (enqueue ghi null); drain hàng nghẽn bằng sentinel; receipt history effective-expiry + newest-50; resend optimistic-concurrency (`expectedLatestAttemptId`, 409 superseded) và chỉ hiện nút retry ở attempt mới nhất; replay bởi non-sender có quyền task:update trả duplicate receipt.
2. **Fence recipient-scope** (`adcfdd34` + `ab20049d`): revoke binding chỉ hủy mail tới chính session đó + grant con (gồm prepared target); mention tới session độc lập giữ nguyên — áp dụng cả đường revoke thật trong binding-service.
3. **Vault realtime** (`a6c97755`): publish `document.*` events qua project websocket (chỉ coordinates), web invalidate document/comments; document bị xóa từ xa không tự điều hướng — workspace giữ draft, banner copy-draft (`92302612`, `abae625d` setQueryData notify).
4. **Vault scroll-void** (`1284c9b0`): `[contain:paint]` ở docs shell — đo live MAIN scrollHeight 2314→548.
5. **POST /api/task** (`a6c97755`): priority/status optional, default `to-do`/`no-priority` phía controller; web typecheck chuẩn xanh.
6. **Copy draft khi conflict** (`4f08a32d`): copy từ refs hiện tại (title + content), không dùng snapshot đóng băng.
7. **Python companion** (`6a6bbb3b`…`21baeb65`, pushed cùng đợt): poller supervisor + preflight retry, serialization claim/preflight/resume, dequeue fence sau shutdown, capability refusals nhiều tầng tới transport (`beforeDispatch` trước fetch), fence claim sau announce-wait. Runtime laptop + ProDesk đã sync trước deploy.
8. **pi-mono-li** (`a3102e3cb3`, local chưa push/rebuild): write tool bỏ qua EPERM mkdir trên drive root Windows — hiệu lực khi rebuild Pi/Li qua gate upstream riêng, không thuộc wave này.

## Còn mở

1. Owner nghiệm thu live: tag từ web vào TUI (`kaneo-test` + session này), Vault cuộn hết void, sửa Vault ở nơi khác trang đang mở tự cập nhật. Hai attempt queued cũ (09:30Z/09:33Z) còn hạn 24h sẽ được claim sau deploy — các session đích sẽ tự dậy một lượt đọc chúng.
2. Distill tri thức vận hành vào skill `kaneo-agent-control` + README extension + `AGENTS.md` (todo #128).
3. R2 backup mirror vẫn gated riêng. Staging `/home/quoc/kaneo/staging/kaneo-wake-r4/` giữ làm receipt.

## Build provenance

- Builder: ProDesk native Docker Buildx, `--platform linux/amd64 --no-cache --push`, label revision = `40799d79fd0b25df71be2d5bffcebcf3a2f35be4`.
- Source archive SHA-256: `3fd0c3fae619451e74c0324f322380fdcde9bd1634966804099966157cca4057` (`git archive 40799d79`).
- Manifest digest: `sha256:5a8c785937d9520a3d19610f78a3e507a44d5e0f703d9305857fd61848a18599` (amd64).
