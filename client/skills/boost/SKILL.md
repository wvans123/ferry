---
name: boost
description: >-
  Depth-first adversarial reasoning and falsification loop (`/boost`) for hard,
  localized bugs, race conditions, complex algorithms, or subtle technical/spec
  proofs. Uses a fresh-context independent Adversarial Falsifier and regression
  ratchet via `boost_falsify`.
---

# Boost: Depth-First Adversarial Verification

Use `/boost` when a single hard problem needs deep scrutiny rather than broad multi-file fan-out.

## Loop

1. **Isolate & Frame**
   - Reproduce the exact failure or read the exact primary source/spec clauses first.
   - If the root cause is genuinely ambiguous between competing theories, spawn 2 quick read-only `explore` subagents with distinct hypotheses so you do not anchor on the first guess.
   - Lock your falsifiable hypothesis and concrete baseline verification commands/criteria via:
     `boost_falsify(action="frame", hypothesis="...", checks=["..."])`.
2. **Build & Verify Locally**
   - Implement the minimal, principled fix (or rigorous technical proof/revision).
   - Run all baseline checks and edge-case probes locally.
3. **Adversarial Falsification (`boost_falsify(action="submit", ...)`)**
   - Submit `candidate_summary`, `changed_files`, and `evidence`.
   - Ferry launches an independent fresh-context **Adversarial Falsifier** (`thinking: high`) that re-runs every baseline check and actively tries to break your candidate.
   - The regression ratchet rejects `pass` automatically if any check fails or any `critical`/`high` counterexample exists.
4. **Fix & Ratchet**
   - On `FAIL`, fix every counterexample without breaking any previously passing check, then submit again until `PASS` (or `maxRounds` is reached).
   - Never hide an unresolved counterexample; if `maxRounds` is exhausted, report the exact failure honestly.
