# APPLY-RECEIPT — wave `uat-r1r2-r1` (2026-12-04)

## Kết quả

**KANEO UAT-R1R2-R1 PASS 8/8** (guard `run-all.sh --plan` PASS rồi `--apply --yes`).

- **Image mới (production):** `ghcr.io/nguyendinhquocx/kaneo-vi-mcp:2.14.1-candidate-b70e5bef-uat-r1r2-r1@sha256:c087a5874bf172a3b5ec169ebf69f8057d87cb07112de6bd9f6b58ce184a51f3`
- **Rollback pin:** `ghcr.io/nguyendinhquocx/kaneo-vi-mcp:2.14.1-candidate-edd45b78-workspace-tools-r1@sha256:77bf2695b1c33fa0a062308e6f7297dc0faaee618fb2e5cc7385609c70142d46` (compose cũ `69a6b8ee…`, source cũ `edd45b78`)
- **Candidate Compose SHA-256:** `fb98dbabb706e8de14d3d00eecf957d777e0edcd386e000fd28b81cdfcd356e9`
- **Source revision:** `b70e5bef2bb577cb218145803cd00283aeb17a66` (Kaneo nhánh `kaneo/prodesk-production`, pushed `edd45b78..b70e5bef` → remote branch `kaneo/prodesk-production`; GitHub `main` đã diverge qua upstream-sync workflow và được chủ động KHÔNG merge — image khớp đúng nhánh production)
- **Migration head:** không đổi — `0060_agent_hidden_context_items`, id 63, 86/86 columns, 9/9 constraints (verify trước + sau apply)
- **Encrypted snapshots:** pre `kaneo-20261204T121632Z` (`be0f05da…`/receipt `cb23883a…`), post `kaneo-20261204T121700Z` (`b6aded01…`/receipt `460741ff…`) — local outbox only, R2 mirror vẫn gated riêng
- **Post-apply:** container healthy, public `https://kaneo.quoc.app/api/health` → `{"status":"ok"}`, root 200

## Nội dung revision (UAT Revision 1+2)

- R1 T-r1/T-r2 (commit `9fad7766`): bỏ iframe/helper copy + banner Calendar/Mind Map; agent chip dot + tên.
- R1 T-r3 + R2 (commit `b70e5bef`): embedded restore beacons (hello-gated, same-origin, strict not-found receiver — canonical route + equality với stored URL), Board/List drag race fixes (query gating khi reorder pending, drag lock qua post-write refetch, WS invalidation defer, 180ms settle + reduced-motion).
- Review gate: hai fresh Terra reviews (security `14f4f7c7`, behavior `da332175`) **APPROVED** trên đúng diff này sau 8 vòng repair.

## Companion deploys (cùng revision, deploy trước Kaneo)

- **Sheet** (`sheet.quoc.app`, commit `db641cf`, pushed): image `opencalc-host:latest` mới `6380e4ad253d` (build từ source sync), rollback tag `opencalc-host:rollback-pre-uat-r1r2` = `8ddb2f4bc02c`. Container healthy; beacon JS served; owner CSP `frame-ancestors 'self' https://kaneo.quoc.app`; guest 8082 clean; home 200.
- **Docs** (`docs.quoc.app`, commit `ad45917a`, pushed `f4bef5ba..ad45917a`): image `casual-editor:docs-quoc-app` mới `444dd36af374` (từ candidate `docs-quoc-app-uat-r1r2`), rollback tag `casual-editor:rollback-pre-uat-r1r2` = `4015ff73d912`. Owner host CSP ✓, guest `docx.quoc.app` no CSP ✓, unknown host 421 ✓, server listening, public 302 Access như trước.

## Còn mở (không chặn DONE kỹ thuật, chặn đóng card)

1. **Owner production UAT** (bắt buộc theo spec): embedded restore (tab switch / reload / app Home / Kaneo workspace Home / file bị xoá), drag Board/List qua cột + lane trống + mượt + reduced-motion, Sheet WSS / Docs Yjs / Access re-login.
2. R2 backup mirror vẫn gated riêng (không đổi trong wave này).
3. Staging `/home/quoc/kaneo/staging/kaneo-uat-r1r2-r1/build/` (source extract) có thể dọn sau khi owner UAT PASS; giữ `source.tar`, bundle files và logs làm receipt.

## Build provenance

- Builder: ProDesk native Docker Buildx, `--platform linux/amd64 --no-cache --push`, label revision = `b70e5bef2bb577cb218145803cd00283aeb17a66` (đã pull về và verify label khớp).
- Source archive SHA-256: `608bfbda172e4bf615103298f3aae568eb026dc32596bb4f186de738631d8426` (`git archive HEAD`, clean tree).
- Manifest digest: `sha256:c087a5874bf172a3b5ec169ebf69f8057d87cb07112de6bd9f6b58ce184a51f3` (amd64).
