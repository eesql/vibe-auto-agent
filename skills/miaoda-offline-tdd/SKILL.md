---
name: miaoda-offline-tdd
description: Four-layer offline TDD verification loop (L1 domain, L2 SQL contracts, L3 fake-db AST integration, L4 frontend logic) with zero remote DB dependency.
---

# Miaoda Offline TDD (L1–L4)

## Verification Command
Run the three-in-one offline gate before any E2E or review:
```bash
npm run lint && npm run build:prod && npm test
```

## Four Offline Layers
1. **L1 — Pure Domain Kernel**: Unit tests for pure functions, state transitions, date/timezone (`Asia/Shanghai`) logic, and calculations.
2. **L2 — SQL & Schema Contracts**: Static checks banning `$$`, `DROP`, `db.transaction`, plus enum-to-`CHECK` constraint parity.
3. **L3 — Service Integration (`fake-db`)**: Drizzle AST / in-memory `fake-db` tests verifying query predicates, role checks, and error paths without touching remote `dev` or `online`.
4. **L4 — Frontend Pure Logic**: Component state, form validation, and label formatting tests.

## Dependency Lock Guard
- Whenever `package.json` changes, run `./scripts/gen-linux-lock.sh` and assert `linux-x64` package count `> 0`.
