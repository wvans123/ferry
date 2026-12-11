"""Zero-dependency Python runner for Ferry's run_workflow tool.

Executes a workflow script with top-level `await` support and exposes async
primitives (`agent`, `parallel`, `pipeline`, `phase`, `log`) backed by Ferry's
localhost JSON-RPC bridge.
"""
from __future__ import annotations

import ast
import asyncio
import json
import os
import sys
import traceback
import urllib.error
import urllib.request
import uuid
from concurrent.futures import ThreadPoolExecutor

# Ensure UTF-8 stdout/stderr on Windows
if hasattr(sys.stdout, "reconfigure"):
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

RPC_URL = os.environ["FERRY_WF_URL"].rstrip("/")
RPC_TOKEN = os.environ["FERRY_WF_TOKEN"]
CWD = os.environ.get("FERRY_WF_CWD") or os.getcwd()
WORKSPACES = (CWD,)
ARGS = json.loads(os.environ.get("FERRY_WF_ARGS") or "{}")

# Dedicated opener that NEVER routes localhost traffic through corporate proxies.
_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))
_POOL = ThreadPoolExecutor(max_workers=16)


class ToolError(RuntimeError):
    """Raised when `call_tool(...)` fails or is denied by Ferry's permission policy."""

    def __init__(self, tool: str, message: str, denied: bool = False):
        super().__init__(f"{tool}: {message}")
        self.tool = tool
        self.message = message
        self.denied = denied


class Step(dict):
    """Trajectory step dict with attribute access (step.type, step.text, step.tool, step.args, step.output)."""

    def __getattr__(self, key: str):
        try:
            return self[key]
        except KeyError:
            raise AttributeError(key) from None


def _rpc_sync(path: str, payload: dict) -> dict:
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        f"{RPC_URL}{path}",
        data=data,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "X-Ferry-WF-Token": RPC_TOKEN,
        },
    )
    try:
        with _OPENER.open(req, timeout=3600) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", errors="replace")
        try:
            parsed = json.loads(raw)
        except Exception:
            parsed = {"error": raw or str(e)}
        if path == "/rpc/call_tool":
            raise ToolError(
                str(payload.get("name") or "tool"),
                str(parsed.get("error") or raw or str(e)),
                denied=bool(parsed.get("denied") or e.code == 403),
            ) from None
        raise RuntimeError(parsed.get("error") or raw or str(e)) from None
    except urllib.error.URLError as e:
        raise RuntimeError(f"workflow bridge error: {e.reason}") from None


async def _rpc(path: str, payload: dict) -> dict:
    loop = asyncio.get_running_loop()
    return await loop.run_in_executor(_POOL, _rpc_sync, path, payload)


_LIVE_HANDLES: set[str] = set()


def log(*values) -> None:
    text = " ".join(str(v) for v in values)
    _rpc_sync("/rpc/log", {"text": text})


def phase(name: str) -> None:
    _rpc_sync("/rpc/phase", {"name": str(name)})


async def trajectory(
    last: int | None = None,
    types: list[str] | None = None,
    tools: list[str] | None = None,
    min_index: int | None = None,
    max_index: int | None = None,
) -> list[Step]:
    """Read steps from the parent conversation before this workflow started."""
    payload: dict = {}
    if last is not None:
        payload["last"] = int(last)
    if types is not None:
        payload["types"] = list(types)
    if tools is not None:
        payload["tools"] = list(tools)
    if min_index is not None:
        payload["min_index"] = int(min_index)
    if max_index is not None:
        payload["max_index"] = int(max_index)
    res = await _rpc("/rpc/trajectory", payload)
    return [Step(s) for s in res.get("steps") or []]


async def call_tool(name: str, **kwargs):
    """Run a permission-checked local read-only tool (`read`, `ls`, `find`, `grep`, `office_read`) without an LLM call."""
    res = await _rpc("/rpc/call_tool", {"name": str(name), "args": kwargs})
    return res.get("result")


class AgentHandle:
    """Lazy workflow agent.

    - `await agent(prompt, schema=...)` runs once (idempotent if awaited again).
    - `a = agent(standing_prompt, ...)` then `await a(turn_prompt, schema=...)`
      runs sequential turns in a persistent isolated session until closed.
    """

    def __init__(
        self,
        prompt: str | None = None,
        schema=None,
        role: str | None = None,
        type_name: str = "general",
        workspace: str = "inherit",
        model: str | None = None,
        thinking: str | None = None,
        tools: list[str] | None = None,
    ):
        self._id = uuid.uuid4().hex[:12]
        self._prompt = prompt
        self._schema = schema
        self._role = role
        self._type_name = type_name or "general"
        self._workspace = workspace or "inherit"
        self._model = model
        self._thinking = thinking
        self._tools = tools
        self._mode: str | None = None  # "once" | "stateful"
        self._once_task: asyncio.Task | None = None
        self._lock: asyncio.Lock | None = None
        self._closed = False
        self.conversation_id: str | None = None

    def _spec(self, prompt: str | None, schema) -> dict:
        s = schema if schema is not None else self._schema
        if s is None:
            s = {"type": "string"}
        if isinstance(s, str):
            s = json.loads(s)
        return {
            "handle_id": self._id,
            "prompt": prompt or "",
            "standing_prompt": self._prompt or "",
            "schema": s,
            "role": self._role,
            "type_name": self._type_name,
            "workspace": self._workspace,
            "model": self._model,
            "thinking": self._thinking,
            "tools": self._tools,
        }

    async def _run_once(self):
        res = await _rpc("/rpc/agent_run", self._spec(self._prompt, self._schema))
        self.conversation_id = res.get("conversation_id")
        return res.get("result")

    def __await__(self):
        if self._mode == "stateful":
            raise RuntimeError("A stateful agent that was called cannot also be awaited directly.")
        self._mode = "once"
        if self._once_task is None:
            self._once_task = asyncio.create_task(self._run_once())
        return self._once_task.__await__()

    def __call__(self, prompt: str, schema=None):
        if self._mode == "once":
            raise RuntimeError("An awaited one-shot agent cannot be called as a stateful agent.")
        if self._closed:
            raise RuntimeError("This agent has already been closed.")
        self._mode = "stateful"
        _LIVE_HANDLES.add(self._id)

        async def _turn():
            if self._lock is None:
                self._lock = asyncio.Lock()
            async with self._lock:
                res = await _rpc("/rpc/agent_turn", self._spec(prompt, schema))
                self.conversation_id = res.get("conversation_id")
                return res.get("result")

        return _turn()

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        if self._id in _LIVE_HANDLES:
            _LIVE_HANDLES.discard(self._id)
            try:
                _rpc_sync("/rpc/agent_close", {"handle_id": self._id})
            except Exception:
                pass

    def __del__(self):
        self.close()


def agent(
    prompt: str | None = None,
    schema=None,
    role: str | None = None,
    type_name: str = "general",
    workspace: str = "inherit",
    model: str | None = None,
    thinking: str | None = None,
    tools: list[str] | None = None,
) -> AgentHandle:
    return AgentHandle(
        prompt=prompt,
        schema=schema,
        role=role,
        type_name=type_name,
        workspace=workspace,
        model=model,
        thinking=thinking,
        tools=tools,
    )


async def parallel(items, fn, concurrency: int | None = None) -> list:
    seq = list(items)
    if not seq:
        return []
    sem = asyncio.Semaphore(concurrency) if concurrency and concurrency > 0 else None

    async def _one(item):
        async def _go():
            res = fn(item)
            return await res if hasattr(res, "__await__") else res

        if sem is not None:
            async with sem:
                return await _go()
        return await _go()

    tasks = [asyncio.create_task(_one(item)) for item in seq]
    try:
        return await asyncio.gather(*tasks)
    except BaseException:
        for t in tasks:
            if not t.done():
                t.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        raise


async def pipeline(items, fn) -> list:
    out = []
    for item in items:
        res = fn(item)
        out.append(await res if hasattr(res, "__await__") else res)
    return out


def _compile_top_level_async(source: str, filename: str):
    """Wrap script source in `async def __ferry_workflow__()` while preserving line numbers."""
    tree = ast.parse(source, filename=filename, mode="exec")
    body = list(tree.body)
    # Capture a trailing expression's value so repr(val) prints just like a notebook/workflow cell.
    if body and isinstance(body[-1], ast.Expr):
        last = body[-1]
        ret = ast.Return(value=last.value)
        ast.copy_location(ret, last)
        body[-1] = ret
    fn = ast.AsyncFunctionDef(
        name="__ferry_workflow__",
        args=ast.arguments(
            posonlyargs=[], args=[], vararg=None, kwonlyargs=[], kw_defaults=[], kwarg=None, defaults=[]
        ),
        body=body or [ast.Pass()],
        decorator_list=[],
        returns=None,
    )
    fn.lineno = 1
    fn.col_offset = 0
    mod = ast.Module(body=[fn], type_ignores=[])
    ast.fix_missing_locations(mod)
    return compile(mod, filename, "exec")


async def _main() -> int:
    script_path = os.environ.get("FERRY_WF_SCRIPT") or ""
    if script_path:
        with open(script_path, "r", encoding="utf-8") as f:
            source = f.read()
        filename = script_path
    else:
        source = os.environ.get("FERRY_WF_CODE") or ""
        filename = "<workflow>"

    os.chdir(CWD)
    ns = {
        "__name__": "__main__",
        "__file__": filename,
        "args": ARGS,
        "CWD": CWD,
        "WORKSPACES": WORKSPACES,
        "log": log,
        "phase": phase,
        "agent": agent,
        "parallel": parallel,
        "pipeline": pipeline,
        "trajectory": trajectory,
        "call_tool": call_tool,
        "ToolError": ToolError,
        "Step": Step,
    }
    try:
        code = _compile_top_level_async(source, filename)
        exec(code, ns)
        val = await ns["__ferry_workflow__"]()
        if val is not None:
            print(repr(val))
        return 0
    except BaseException:
        traceback.print_exc(file=sys.stderr)
        return 1
    finally:
        for hid in list(_LIVE_HANDLES):
            _LIVE_HANDLES.discard(hid)
            try:
                _rpc_sync("/rpc/agent_close", {"handle_id": hid})
            except Exception:
                pass
        _POOL.shutdown(wait=False)


if __name__ == "__main__":
    sys.exit(asyncio.run(_main()))
