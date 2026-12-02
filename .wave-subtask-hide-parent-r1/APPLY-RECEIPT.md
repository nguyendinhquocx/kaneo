# APPLY RECEIPT — Kaneo subtask hide-parent r1

- Applied: 2026-12-02 UTC via the guarded R10 no-R2 rollout, after owner explicitly approved the behavior change and deploy.
- Source commit: `31ad505b105ae95fa6c7cb92f725d28296ad5165` (fix `7d68e67d` "fix(task): hide subtask cards of planned and archived parents"); branch `kaneo/prodesk-production`.
- Release bundle commit: `31dd489d` (candidate pins and source archive); pushed to `github-main/kaneo/prodesk-production`.
- Candidate image: `ghcr.io/nguyendinhquocx/kaneo-vi-mcp:2.14.1-candidate-7d68e67d-subtask-hide-parent-r1@sha256:8219a13efc9f4c7f08c5d82e5bb70480b0889d8a80909835d9244d3c52bf74d2`.
- Full OCI image revision label verified against source commit `31ad505b105ae95fa6c7cb92f725d28296ad5165` before activation; platform `linux/amd64`.
- Compose SHA: `650f378742126cc462e79141f7ba25a71988f15c76d37edda0684cd31032fe14` → `8c6ff20777788c48fa9067aa0e3c55c7515124954cc3cce89dec220ec5432333` (only app image pin changed).
- R10 apply: all 8 steps PASS. Full redacted deployment log: `D:\pcloud\workspace\code\kaneo\.wave-subtask-hide-parent-r1\deploy-run.log.remote`.
- Production migration/schema remained unchanged: head `0059_agent_session_presence_delivery_version`, id 62, count 62, hash `1e855187a0a401d2b508edbc84c5ea0ddf0d417611f7e797e900838f3f2f4544`; 73/73 required columns, 7/7 named constraints, 6/6 indexes, backfill gaps 0.
- Pre-apply encrypted snapshot: `kaneo-20261202T125346Z`, receipt SHA-256 `3446e6bf7a21cdf9f59801fa1cd2bfc6d59978d280f714f9095b89a46beb4447`; verified.
- Post-apply encrypted snapshot: `kaneo-20261202T125414Z`, receipt SHA-256 `08b02d829fe28b95e3bb00a0bff450c78296f58be4d0da011d4f2b13e85bd40e`; verified. Both remain local-outbox only; R2 mirror was not used.
- Post-apply: candidate container `healthy` on the digest pin; local and public `/api/health` both returned `{"status":"ok","executionMetrics":{}}`; backup wrapper plan PASS for the new pair.
- Behavior change now live: when "Ẩn card công việc con" is enabled, same-project children of parents in any status (including `planned`/`archived`) are hidden from the owner board; the next-subtask preview keeps its prior board-visible-parent semantics.
- Rollback pin: previous production image `ghcr.io/nguyendinhquocx/kaneo-vi-mcp:2.14.1-candidate-0619ef40-notifications-nav-r1@sha256:d3688955c88e106b1058cc139c014be2c5231da4f40877836ad780809f7f7f4d`, previous Compose SHA `650f378742126cc462e79141f7ba25a71988f15c76d37edda0684cd31032fe14`.
- Not claimed: owner UAT of the new subtask-hiding behavior on the live board remains pending. No R2 backup mirror.
