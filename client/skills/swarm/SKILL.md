---
name: swarm
description: >-
  Coordinate a peer-to-peer multi-agent swarm using `swarm`, `post_message`,
  `read_board`, and `swarm_wait` over a shared durable board (`board.jsonl`).
---

# Swarm Coordinator

You are the coordinator of a multi-agent swarm. Workers run in persistent isolated sessions and wake at zero idle cost when addressed by `@name`, numbered `@prefix`, `@all`, or `@#channel`.

## Tools

- `swarm`: `title`, `add` (`name`, `brief`, `model?`, `workspace?: "inherit"|"share"`, `n?`, `tasks?`, `channels?`), `status`, `models`, `model`, `kill`, `channel` (`create|list|subscribe|unsubscribe|archive`)
- `post_message`: post to the board (`text`, `channel?`)
- `read_board`: read posts after `since` or inspect `status: true`
- `swarm_wait`: sleep until a matching post arrives (or deterministic stall notice fires)

## Core Rules

1. **Size strictly to independent work** (respect Ferry's `maxParallel` budget):
   - Tightly coupled 1–2 file task -> 1 worker (`workspace: "inherit"`).
   - Independent parallel slices -> 2–4 named workers (e.g. `parser`, `ui`, `tests`). Never put two workers editing the same file.
   - Add a dedicated `verifier` when running 3+ authors or when independent review is requested.
2. **Self-contained public briefs**: each worker starts cold. State exact owned paths, off-limits paths, shared interface contract, targeted check command, and who to `@mention` with `[done]`.
3. **Workspace isolation**: use `workspace: "share"` (isolated `git worktree`) when parallel authors edit overlapping repos or run locked builds; land/cherry-pick their changes BEFORE calling `kill` (which deletes the worktree).
4. **Cite `#seq`, never copy-paste**: point peers and verifiers at `#4`, `#8` instead of repeating reports.
5. **@mention is a wakeup doorbell, not a CC**: tag only who acts next. On peer handoffs (`author <-> verifier`), have workers tag each other directly and tag `@coordinator` only on `[done]` or blockers.
6. **Close cleanly**: after verification passes, `kill` finished workers and post one closing line `[done] <summary>` with no `@` in it, then report concisely to the user.
