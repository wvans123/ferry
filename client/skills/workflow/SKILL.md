---
name: workflow
description: >-
  Write and run deterministic Python workflow scripts with `run_workflow` using
  `agent`, `parallel`, `pipeline`, `trajectory`, `call_tool`, `phase`, `log`, and
  strict JSON Schema outputs. Use for repetitive, staged, or high-fan-out pipelines.
---

# Dynamic Workflows (`run_workflow`)

`run_workflow` executes a Python 3 script (top-level `await` supported, stdlib only)
where Python controls loops, branches, concurrency, and aggregation while isolated
Ferry agents execute each step and return strict JSON matching `schema`.

## Primitives

- `phase(name)` — mark a named stage in logs and progress UI.
- `log(*args)` — append a line to the workflow output returned to the main conversation.
- `agent(prompt=None, schema=None, role=None, type_name="general", workspace="inherit", model=None, thinking=None)`:
  - One-shot: `res = await agent("...", schema={"type": "array", "items": {"type": "string"}}, role="Discover")`
  - Stateful multi-turn (keeps context across turns):
    ```python
    reviewer = agent("You review specs for contradictions.", role="Reviewer", type_name="explore")
    issues = await reviewer("List contradictions in docs/a.md", {"type": "array", "items": {"type": "string"}})
    ok = await reviewer(f"Check fixes: {fixes}. All resolved?", {"type": "boolean"})
    reviewer.close()
    ```
  - `schema` (required for structured output; defaults to `{"type": "string"}`): the agent MUST call `finish(result)` matching this JSON Schema.
  - `workspace`: `"inherit"` (default) or `"share"` (isolated `git worktree` for parallel code edits).
- `parallel(items, fn, concurrency=None)` — run concurrently, returning results in input order; cancels siblings if one fails.
- `pipeline(items, fn)` — run sequentially in order.
- `await trajectory(last=None, types=None, tools=None, min_index=None, max_index=None)` — inspect steps from the parent conversation before the workflow started (`step.index`, `step.type` in `USER_INPUT|PLANNER_RESPONSE|GENERIC`, `step.status`, `step.text`, `step.tool`, `step.args`, `step.output`).
- `await call_tool(name, **kwargs)` — run a permission-checked local read-only tool (`read`, `ls`, `find`, `grep`, `office_read`) directly without burning LLM tokens; raises `ToolError(tool, message, denied)` if blocked by policy or if execution fails.
- `args` — dict passed via `run_workflow(args={...})`.
- `CWD`, `WORKSPACES` — current working directory.

## When to use `run_workflow` vs `task` / `/swarm`

- Single delegated lookup/task -> `task`
- Deterministic multi-stage pipeline, loops, fan-out + structured JSON aggregation -> `run_workflow`
- Open-ended collaborative problem requiring peer-to-peer board discussion -> `/swarm`

## Reusable workflows

Save recurring workflows to `.ferry/workflows/<name>.py` (project) or `~/.ferry/workflows/<name>.py` (user)
with a 1-line top docstring, then invoke them anytime with `/run-workflow <name> --args '{...}'`.

## Example

```python
phase("Discover")
files = await agent(
    f"List all .docx files under {args.get('dir', 'docs')}. Paths only.",
    schema={"type": "array", "items": {"type": "string"}},
    role="File scanner",
    type_name="explore",
)

phase("Extract")
rows = await parallel(files, lambda f: agent(
    f"Read {f} with office_read and extract company, proposal summary, and affected clauses.",
    schema={
        "type": "object",
        "required": ["file", "company", "summary"],
        "properties": {
            "file": {"type": "string"},
            "company": {"type": "string"},
            "summary": {"type": "string"},
            "clauses": {"type": "array", "items": {"type": "string"}},
        },
    },
    role=f"Extract {f}",
    type_name="explore",
))

phase("Aggregate")
for r in rows:
    log(f"- {r['company']} ({r['file']}): {r['summary']}")
```
