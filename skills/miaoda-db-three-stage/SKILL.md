---
name: miaoda-db-three-stage
description: Expand-Only idempotent DDL, verify SQL, schema contract tests, and three-stage dev-to-online promotion for Miaoda apps.
---

# Miaoda DB Three-Stage Promotion

## Core Discipline: Expand-Only Schema
- Only additive, backward-compatible, idempotent DDL is permitted in automated flows (`CREATE TABLE IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`, enum value additions).
- **Forbidden**: `DROP TABLE`, `DROP COLUMN`, `ALTER COLUMN TYPE`, destructive renames.

## Three Stages
1. **Stage 1 — Local & `dev` Dry-Run (G2)**:
   - Write idempotent DDL without `$$` dollar-quoting.
   - Run `gen:db-schema` and L2 SQL static/contract tests (verify TS enums match SQL `CHECK` constraints).
   - Execute against `dev` only with explicit `--environment dev` after G2 approval.
2. **Stage 2 — Pre-Release Diff & G4 Binding (G3/G4)**:
   - Run read-only `lark-cli apps +db-env-diff --app-id <id> --as user`.
   - Bind `dbEnvDiffHash` into the G4 `intentHash`.
   - If any migration is irreversible, require Eric's separate explicit confirmation.
3. **Stage 3 — Controlled `online` Migration (Release Adapter Only)**:
   - Run pre-migration verification.
   - Execute `lark-cli apps +db-env-migrate --app-id <id> --as user` (NEVER pass `--environment`; it is fixed dev-to-online).
   - Run post-migration verification; block `+release-create` on any mismatch.
