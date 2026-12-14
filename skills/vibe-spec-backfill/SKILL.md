---
name: vibe-spec-backfill
description: Post-release append-only backfill of docs/spec.md from locked task specs and verified release facts, without reverting release success or auto-editing AGENTS.md.
---

# Vibe Living Spec Backfill

## When to Run
Execute once in `POST_RELEASE_VERIFY` after `status === "finished"`, SHA verification, 4-way Git sync, and four-permission audit.

## Rules
1. **Append-Only Update**: Read the locked task spec (`docs/superpowers/specs/YYYY-MM-DD-<topic>-design.md`) and append deduplicated assertions to `## E2E Regression Checklist` and a release entry (`releaseId`, `date`, `summary`, spec link) to `## Changelog` in `docs/spec.md`.
2. **Decoupled Failure Handling**: If `docs/spec.md` backfill fails (conflict, missing file, validation error), transition to `SPEC_BACKFILL_PENDING` and notify Eric. **Never** revert or mark the finished release as failed.
3. **Never Auto-Edit `AGENTS.md`**: If role lists or environment switches changed, propose a patch for Eric's manual review; never silently modify `AGENTS.md`.
