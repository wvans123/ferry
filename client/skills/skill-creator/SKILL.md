---
name: skill-creator
description: Create a new skill or refactor an existing skill from user instructions or the current conversation workflow, starting with a structured grill-me alignment on expert workflow, scripts, and pitfalls, then validate its structure, triggers, relative links and privacy before local use or /sync upload. Use when the user asks to create, turn a workflow into, refactor, slim down, lint, or optimize a SKILL.md or skill folder.
---
# Creating & Refining Skills

Package repeatable expert workflows, domain judgment criteria, and deterministic scripts into a clean skill directory (`~/.ferry/skills/<name>/` for cross-project use, or `.ferry/skills/<name>/` for one project) without bloat, personal quirks, or shallow format-only checklists.

## 1. Grill first: align the 5 design pillars before writing files

Never jump straight into drafting a new skill or overhauling an existing one. Unless the user explicitly says "don't ask, build directly", run **1–2 tight `grill me` rounds** (prefer multiple-choice `ask_user` questions with a recommended default first) to nail down all 5 pillars:

1. **Purpose & Boundaries (目的与边界)**: What real outcome must this skill produce? What user phrases should trigger it, and which sibling skills must it *not* overlap with? Are there distinct sub-modes (e.g., patent background vs industry insight vs deep technical study) that need different pipelines?
2. **Expert Workflow (领域专家怎么干)**: How does a senior domain expert actually think and work through this task from 0 to 1? Capture **how the expert frames the problem, chooses high-leverage angles, evaluates tradeoffs, and where the user must review/approve** — not just the final document template.
3. **Framework & Execution Flow (框架与实现流程)**: Map the expert workflow into clear stages with human checkpoints (`grill` / outline approval / blind review) and decide what stays in `SKILL.md` vs on-demand `references/`.
4. **Scriptable Determinism (重复动作脚本化)**: Identify every mechanical, high-volume, or error-prone action (parsing PDFs/DOCX, fetching specs/papers, building Office shapes, checking layouts/citations/lint rules) and put it in `scripts/` so it costs zero prompt tokens and runs deterministically.
5. **Pitfalls & General vs Personal Split (避坑清单与通用/个人分离)**:
   - List the top failure modes to guard against (shallow summaries, low-level/narrow framing, hallucinated citations, format drift) and explain *why* each guardrail exists.
   - Keep **shared skills 100% general & portable**:
     - **Personal habits & preferences** (author signature, personal tone/style preference, timestamp habits) belong in **personal Memory** (Ferry Global Memory / user memory), never hardcoded into a shared skill.
     - **Machine-specific paths** (`D:\...`, local KB folders) belong in `~/.ferry/local.md` (automatically skipped by `/sync upload` and preserved by `/sync install`).

> When distilling a skill from an active conversation ("turn what we just did into a skill"), pre-fill the 5 pillars from the session's real steps and user corrections, then confirm the key trade-offs before writing.

## 2. Three-tier progressive disclosure structure

```text
<skill-name>/
├── SKILL.md          # Required: frontmatter + core workflow (< 500 lines; aim for 80–160)
├── README.md         # Recommended: plain-language quickstart & sample prompts for new users
├── scripts/          # Optional: deterministic parsers, builders, linters (0 context cost until run)
├── references/       # Optional: domain cards, rubrics, style specs loaded only when needed
├── examples/         # Optional: one complete, runnable example per major scenario
└── templates/        # Optional: genuine binary starter templates (.pptx/.docx) when layout fidelity is mandatory
```

### Frontmatter (`name`, `description`, optional `metadata.onboarding`)
- **`name`**: Lowercase letters, digits, and hyphens only (`^[a-z0-9-]+$`, `<= 64` chars), matching the folder name.
- **`description`** (`<= 1024` chars, no `<` or `>`): What the model sees on every turn to decide activation.
  1. State clearly what scenarios and concrete user phrases trigger the skill.
  2. Add **negative boundaries** against sibling skills (`"... Use X instead when ..."`).
  3. **Do not put a step-by-step workflow summary (`Step 1 -> Step 2 -> ...`) in `description`**, otherwise fast models follow the summary shortcut instead of reading `SKILL.md`.
- **`metadata.onboarding`** (optional): For domain skills that can leverage a user's local KB or personal preferences, add a friendly one-line `onboarding`. Always work cleanly with **zero setup** too (fallback to `./知识库/` + online search).

### Body, assets & bundled scripts
- **Single-hop references**: Link directly from `SKILL.md` to `references/foo.md` or `examples/bar.md`. Avoid `A -> B -> C` chains that waste turns.
- **Lean reference assets**: Keep real binary `.pptx`/`.docx` starter templates in `templates/` when exact institutional format fidelity is non-negotiable; for visual style inspiration or examples, prefer **curated visual comparison sheets + structured design specs** over dumping dozens of redundant full-deck screenshots.
- **Explicit script interpreters**: Write `python -X utf8 ...` or `node ...` rather than bare `./script.sh` so Windows and restricted filesystems work reliably. Print progress to `stderr` and compact structured output (with truncation/caching) to `stdout`.
- **Keep skills de-privatized**: Never hardcode personal names, employee IDs, tokens, private company habits, or machine-specific paths inside synced skill files.

## 3. Validate, smoke-test & sync before finishing

1. **Run the built-in static validator** on the skill directory and fix every `FAIL` (and review every `WARN`):
   ```bash
   node "<this-skill-dir>/scripts/validate_skill.mjs" "<target-skill-dir>"
   ```
2. **Smoke-test scripts & boundaries**: Syntax-check (`py_compile` / `node --check`) modified scripts, check `description` against sibling skills for trigger collisions, and verify no core existing capability was regressed.
3. **Sync**: Remind the user (or sync when requested) to publish the updated skill folder via `/sync upload <skill-name>`.
