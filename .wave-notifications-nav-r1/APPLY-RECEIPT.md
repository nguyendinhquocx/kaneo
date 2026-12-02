# APPLY RECEIPT — Kaneo notifications/nav r1

- Applied: 2026-12-02 UTC via the guarded R10 no-R2 rollout, after owner explicitly requested deploy.
- Source commit: `0619ef40a2d4617c2ccf0a473e7eeeb685ef32f2`; branch `kaneo/prodesk-production`.
- Release bundle commit: `12cb7ab3` (candidate pins and source archive); pushed to `github-main/kaneo/prodesk-production`.
- Candidate image: `ghcr.io/nguyendinhquocx/kaneo-vi-mcp:2.14.1-candidate-0619ef40-notifications-nav-r1@sha256:d3688955c88e106b1058cc139c014be2c5231da4f40877836ad780809f7f7f4d`.
- Full OCI image revision label verified against source commit `0619ef40a2d4617c2ccf0a473e7eeeb685ef32f2` before activation; platform `linux/amd64`.
- Compose SHA: `3894fe5bc8c2fed114a17f39dd772b074f4acef7fef056434dca2ce38707d84f` → `650f378742126cc462e79141f7ba25a71988f15c76d37edda0684cd31032fe14` (only app image pin changed).
- R10 apply: all 8 steps PASS. Full redacted deployment log: `D:\pcloud\workspace\code\kaneo\.wave-notifications-nav-r1\deploy-run.log.remote`.
- Production migration/schema remained unchanged: head `0059_agent_session_presence_delivery_version`, id 62, count 62, hash `1e855187a0a401d2b508edbc84c5ea0ddf0d417611f7e797e900838f3f2f4544`; 73/73 required columns, 7/7 named constraints, 6/6 indexes, backfill gaps 0.
- Pre-apply encrypted snapshot: `kaneo-20261202T102829Z`, receipt SHA-256 `cf698821a529088446772cc62620a416d7d4a54c41ef35fc8d61a46064731a4e`; verified.
- Post-apply encrypted snapshot: `kaneo-20261202T102857Z`, receipt SHA-256 `0c2cd12996ece23b4994bffcc498e9cd170ac53b8e091cbff23e383fd4eb3073`; verified. Both remain local-outbox only; R2 mirror was not used.
- Post-apply: candidate container `healthy`; local and public `/api/health` both returned `{"status":"ok","executionMetrics":{}}`; backup wrapper plan PASS.
- Rollback pin: previous production image `ghcr.io/nguyendinhquocx/kaneo-vi-mcp:2.14.1-candidate-8b5d099f-agent-comment-r1@sha256:9b401796e08ceaac494d916bee740e5e0d991d544ac19412b88407213e336cbd`, previous Compose SHA `3894fe5bc8c2fed114a17f39dd772b074f4acef7fef056434dca2ce38707d84f`.
- Not claimed: owner UAT, post-repair authenticated viewport matrix, or live online-recipient realtime bell verification remain pending. No R2 backup mirror.
