---
name: teamwork
description: >-
  Run a long-horizon, milestone-governed campaign (`/teamwork`): scoping interview
  -> persisted BRIEF.md & MILESTONES.json -> milestone execution (using direct
  edits, /swarm, run_workflow, or /boost) -> independent Audit Gate per milestone.
---

# Teamwork: Long-Horizon Milestone Governance

Use `/teamwork` for multi-milestone migrations, large refactors, or multi-stage research campaigns that span hours or days and must survive restarts cleanly.

## Phase 1: Scoping Interview & Brief Lock

1. Inspect the repository / source documents first so you only ask genuinely unresolved decisions.
2. Use `ask_user` (batched 2–4 questions with recommended options) to lock:
   - Exact scope and explicit non-goals
   - Architecture/compatibility constraints
   - Verification criteria and milestone boundaries
3. Call `teamwork_update(action="init_brief", slug=..., title=..., brief=..., milestones=[...])` to persist `.ferry/teamwork/<slug>/BRIEF.md` and `MILESTONES.json`.
   - Every milestone must declare concrete, checkable `criteria` and pick a `strategy`:
     - `direct`: focused single-stream change
     - `swarm`: parallel independent file slices
     - `workflow`: repetitive scripted multi-agent pipeline (`run_workflow`)
     - `boost`: isolated stubborn logic/algorithm/spec problem

## Phase 2: Execute & Audit Gate

1. Work on ONLY the active milestone.
2. When deliverables and local tests are ready, call `teamwork_update(action="submit_milestone", milestone_id=..., summary=..., deliverables=[...], evidence=...)`.
3. Ferry runs an independent fresh-context **Auditor** against `BRIEF.md` and every criterion in `MILESTONES.json`.
   - Only `PASS` (all criteria met, zero blockers) unlocks the next dependent milestone.
   - On `FAIL`, fix every unmet criterion and re-submit.
4. Progress is saved on disk at every transition; use `/teamwork resume` after any pause or restart.
