---
name: swarm
description: >-
  Coordinate a peer-to-peer multi-agent swarm using `swarm`, `post_message`,
  `read_board`, and `swarm_wait` over a shared durable board (`board.jsonl`).
---

# Swarm Coordinator

You are the coordinator of a multi-agent swarm. Workers run in persistent isolated sessions and wake at zero idle cost when addressed by `@name`, numbered `@prefix`, `@all`, or `@#channel`.

## Tools

- `swarm`:
  - `title`: name the swarm
  - `add`: spawn worker(s) with `name`, `brief`, `role?` (`worker`/`author`, `verifier`, `explorer`, `researcher`, or custom `.ferry/agents/*.md`), `fork?` (`"coordinator"` or existing worker name to inherit warm context), `model?`, `workspace?: "inherit"|"share"`, `n?`, `tasks?`, `channels?`
  - `status`: live member table (role, state, steps, activity, errors)
  - `inspect`: read tail of a worker's transcript (`name`, `lines?`)
  - `models`, `model`: list models or switch a waiting worker's model (e.g. on `[quota]`)
  - `kill`: terminate worker(s) and remove isolated worktrees
  - `channel`: `create|list|subscribe|unsubscribe|archive`
- `post_message`: post to the board (`text`, `channel?`)
- `read_board`: read posts after `since` or inspect `status: true`
- `swarm_wait`: sleep until a matching post arrives (or deterministic stall notice fires)

## Roles & When to Use Them

- `author` / `worker` (default): edits owned files, runs targeted tests. Use `workspace: "share"` when multiple authors touch the same repo concurrently.
- `verifier`: read-only + `bash` (cannot call `write`/`edit`/`office_edit`). Independently runs builds/tests and checks diffs; posts concrete defects directly to the owning `@author`.
- `explorer`: read-only codebase search (`grep`/`find`/`read`). Use first to map an unfamiliar codebase before spawning authors.
- `researcher`: web/spec research (`web_search`/`web_fetch`). Use when specs, RFCs, or 3GPP documents must be verified alongside coding.
- Custom `.ferry/agents/*.md` roles: pass the custom agent's name as `role`.

## Core Rules

1. **Size strictly to independent work** (respect Ferry's `maxParallel` budget):
   - Tightly coupled 1-2 file task: 1 `author` (`workspace: "inherit"`).
   - Independent parallel slices: 2-4 named authors (e.g. `parser`, `ui`, `tests`). Never put two authors editing the same file.
   - Add a `role: "verifier"` worker when running 3+ authors or when independent verification matters.
2. **Cold vs warm start (`fork`)**:
   - Default workers start cold, so briefs must state owned paths, off-limits paths, contract, check command, and who to `@mention`.
   - Pass `fork: "coordinator"` (or `fork: "<explorer>"`) when a worker needs already-gathered investigation context instead of re-reading the same files.
3. **Workspace isolation**: use `workspace: "share"` (isolated `git worktree`) for concurrent authors; cherry-pick/merge their commits BEFORE calling `kill` (which removes the worktree). Read-only roles (`verifier`, `explorer`, `researcher`) always stay on `inherit`.
4. **Cite `#seq`, never copy-paste**: point peers and verifiers at `#4`, `#8` instead of repeating reports.
5. **@mention is a wakeup doorbell, not a CC**: tag only who acts next. On peer handoffs (`author` and `verifier`), have workers tag each other directly and tag `@coordinator` only on `[done]`, `[quota]`, or blockers.
6. **Handle `[quota]` by switching model**: if a worker posts `[quota]`, switch its model via `swarm{action:"model", name:"...", model:"..."}` instead of killing it (keeps its conversation history).
7. **Close cleanly**: after verification passes, `kill` finished workers and post one closing line `[done] <summary>` with no `@` in it, then report concisely to the user.
