"""Account-owned project resources, immutable revisions and bounded staged uploads."""
from __future__ import annotations

import base64
import hashlib
import hmac
import html
import io
import json
import re
import sqlite3
import time
import uuid
import zipfile
from collections import deque
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import quote

from fastapi import HTTPException, Request
from fastapi.responses import HTMLResponse, JSONResponse, Response

MAX_PART = 512 * 1024
MAX_BUNDLE = 96 * 1024 * 1024
MAX_FILE = 16 * 1024 * 1024
MAX_FILES = 2048
MAX_PROJECT_FILES = 4096
WEB_LINK_S = 30 * 60
GLOBAL_NAME = "全局 Skill 库"
GLOBAL_NAMES = frozenset({GLOBAL_NAME, "_global"})
ID = re.compile(r"^(?:[a-f0-9]{32}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$")
SHA_RE = re.compile(r"^[a-f0-9]{64}$")
RESERVED = re.compile(r"^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)", re.I)
EXCLUDED = {".git", "node_modules", "__pycache__", ".ds_store", ".env", "credentials.json", "secrets.json",
            ".ssh", ".aws", ".npmrc", ".netrc", "id_rsa", "id_ed25519", "local.md", "local.json", ".local"}
LOCAL_ONLY = re.compile(r"\.local\.(?:md|json|ya?ml|py|txt)$", re.I)


def zip_disposition(filename: str) -> str:
    clean = re.sub(r'[\r\n"\\]+', "_", filename).strip() or "skills.zip"
    ascii_name = re.sub(r"[^\x20-\x7e]+", "_", clean).strip(" _") or "skills.zip"
    if not ascii_name.lower().endswith(".zip"):
        ascii_name += ".zip"
    return f'attachment; filename="{ascii_name}"; filename*=UTF-8\'\'{quote(clean)}'


def _web_key(cfg) -> bytes:
    return hashlib.sha256(b"ferry-skills-web\0" + (getattr(cfg, "secret", "") or "").encode("utf-8")).digest()


def sign_web_token(cfg, owner: str, project: str, expires: int) -> str:
    owner_b64 = base64.urlsafe_b64encode(owner.encode("utf-8")).decode("ascii").rstrip("=")
    body = f"{project}.{int(expires)}.{owner_b64}"
    mac = hmac.new(_web_key(cfg), body.encode("ascii"), hashlib.sha256).digest()[:18]
    sig = base64.urlsafe_b64encode(mac).decode("ascii").rstrip("=")
    return f"{body}.{sig}"


def verify_web_token(cfg, token: str, now: float) -> tuple[str, str, int] | str:
    parts = token.split(".")
    if len(parts) != 4 or not ID.fullmatch(parts[0]) or not parts[1].isdigit():
        return "bad"
    try:
        pad = "=" * (-len(parts[2]) % 4)
        owner = base64.urlsafe_b64decode((parts[2] + pad).encode("ascii")).decode("utf-8")
        good = sign_web_token(cfg, owner, parts[0], int(parts[1]))
    except Exception:
        return "bad"
    if not hmac.compare_digest(good.encode("ascii"), token.encode("utf-8", "replace")):
        return "bad"
    exp = int(parts[1])
    if now > exp:
        return "expired"
    return owner, parts[0], exp


def safe_path(value: str) -> str:
    if not isinstance(value, str) or not value or len(value) > 240:
        raise ValueError("invalid resource path")
    parts = value.split("/")
    if any(p in ("", ".", "..") or p.endswith((" ", ".")) or RESERVED.match(p)
           or any(ord(c) < 32 or c in '\\:*?"<>|' for c in p) for p in parts):
        raise ValueError("resource paths must be portable relative paths")
    if any(p.lower() in EXCLUDED or p.lower().startswith(".env.") or p.lower().endswith((".pem", ".key"))
           or LOCAL_ONLY.search(p) for p in parts):
        raise ValueError("excluded credential, local-only or generated file")
    return value


def kind_of(path: str) -> str:
    safe_path(path)
    if re.fullmatch(r"\.(ferry|claude)/skills/[^/]+", path):
        return "skill"
    if re.fullmatch(r"\.(ferry|claude)/agents/[^/]+\.md", path):
        return "agent"
    if path == ".ferry/hooks.json":
        return "hooks"
    if path.split("/")[-1] in ("AGENTS.md", "CLAUDE.md"):
        return "rule"
    raise ValueError("choose a project skill, agent, AGENTS.md, CLAUDE.md or .ferry/hooks.json")


def digest(value) -> str:
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def resource(value: dict, known_blobs: dict[str, int] | None = None) -> dict:
    path = safe_path(value["path"])
    kind = kind_of(path)
    files = value["files"]
    if not isinstance(files, list) or not files or len(files) > MAX_FILES:
        raise ValueError(f"a resource needs 1–{MAX_FILES} files")
    clean = []
    names = set()
    for f in files:
        name = safe_path(f["path"])
        if (kind == "skill" and not name.startswith(path + "/")) or (kind != "skill" and name != path):
            raise ValueError("file is outside the selected resource")
        if name.casefold() in names:
            raise ValueError("duplicate or case-conflicting file path")
        names.add(name.casefold())
        raw_data = f.get("data")
        if raw_data is None:
            if kind == "hooks":
                raise ValueError("hooks require inline file data")
            sha = f.get("sha256")
            if known_blobs is None or not isinstance(sha, str) or not SHA_RE.fullmatch(sha) or sha not in known_blobs:
                raise ValueError("missing file data or unknown blob sha256")
            size = known_blobs[sha]
            if size > MAX_FILE:
                raise ValueError("each file must be at most 16 MiB")
            if "bytes" in f and (isinstance(f["bytes"], bool) or f["bytes"] != size):
                raise ValueError("file size mismatch")
            clean.append({"path": name, "sha256": sha,
                          "executable": bool(f.get("executable", False)), "bytes": size})
        else:
            data = base64.b64decode(raw_data, validate=True)
            if len(data) > MAX_FILE:
                raise ValueError("each file must be at most 16 MiB")
            sha = hashlib.sha256(data).hexdigest()
            if f.get("sha256", sha) != sha:
                raise ValueError("file checksum mismatch")
            clean.append({"path": name, "data": base64.b64encode(data).decode(), "sha256": sha,
                          "executable": bool(f.get("executable", False)), "bytes": len(data)})
    if kind == "skill" and path + "/SKILL.md" not in {f["path"] for f in clean}:
        raise ValueError("a skill needs SKILL.md")
    if kind == "hooks":
        hooks = json.loads(base64.b64decode(clean[0]["data"]).decode("utf-8"))
        if not isinstance(hooks, dict) or any(k not in ("afterEdit", "onDone") for k in hooks):
            raise ValueError("hooks must contain afterEdit/onDone arrays")
        if any(not isinstance(v, list) or any(not isinstance(h, dict) or not isinstance(h.get("run"), str) for h in v)
               for v in hooks.values()):
            raise ValueError("invalid hook command")
    clean.sort(key=lambda f: f["path"])
    meta = [{k: f[k] for k in ("path", "sha256", "executable")} for f in clean]
    return {"path": path, "kind": kind, "files": clean, "hash": digest(meta)}


def index(snapshot: dict) -> list[dict]:
    return [{"ver": r.get("ver", 1), **r, "files": [{k: v for k, v in f.items() if k != "data"} for f in r["files"]]}
            for r in snapshot.values()]


class Resources:
    def __init__(self, data_dir: Path):
        self.path = data_dir / "resources.sqlite3"
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self.db() as c:
            c.executescript("""
                CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS revisions(project TEXT, rev INTEGER, at REAL, actor TEXT, snapshot TEXT,
                    PRIMARY KEY(project, rev));
                CREATE TABLE IF NOT EXISTS parts(owner TEXT, upload TEXT, seq INTEGER, data BLOB, at REAL,
                    PRIMARY KEY(owner, upload, seq));
                CREATE TABLE IF NOT EXISTS operations(owner TEXT, op TEXT, project TEXT, rev INTEGER,
                    PRIMARY KEY(owner, op));
                CREATE TABLE IF NOT EXISTS resource_blobs(owner TEXT, sha TEXT, data BLOB,
                    PRIMARY KEY(owner, sha));
            """)
        try:
            self.path.chmod(0o600)
        except OSError:
            pass

    @contextmanager
    def db(self):
        c = sqlite3.connect(self.path, timeout=30)
        c.row_factory = sqlite3.Row
        try:
            with c:
                yield c
        finally:
            c.close()

    def owned(self, c, owner, project):
        row = c.execute("SELECT * FROM projects WHERE id=? AND owner=?", (project, owner)).fetchone()
        if row is None:
            raise HTTPException(404, "project not found for this account")
        return dict(row)

    def projects(self, owner):
        with self.db() as c:
            rows = [dict(r) for r in c.execute("SELECT id,name FROM projects WHERE owner=? ORDER BY name,id", (owner,))]
        rows.sort(key=lambda r: (0 if r["name"] in GLOBAL_NAMES else 1, r["name"], r["id"]))
        return rows

    def create(self, owner, name):
        name = str(name).strip()
        if not name or len(name) > 120:
            raise ValueError("project name must be 1–120 characters")
        if name in GLOBAL_NAMES:
            name = GLOBAL_NAME
        with self.db() as c:
            c.execute("BEGIN IMMEDIATE")
            if name == GLOBAL_NAME:
                existing = c.execute("SELECT id,name FROM projects WHERE owner=? AND name IN (?,?) ORDER BY rowid LIMIT 1",
                                     (owner, GLOBAL_NAME, "_global")).fetchone()
                if existing:
                    return dict(existing)
            project = uuid.uuid4().hex
            c.execute("INSERT INTO projects VALUES(?,?,?)", (project, owner, name))
        return {"id": project, "name": name}

    def read(self, owner, project, revision=None, path=None, base_hash=None, local_hash=None, meta_only: bool = False):
        with self.db() as c:
            p = self.owned(c, owner, project)
            if revision is None:
                row = c.execute("SELECT * FROM revisions WHERE project=? ORDER BY rev DESC LIMIT 1", (project,)).fetchone()
            else:
                row = c.execute("SELECT * FROM revisions WHERE project=? AND rev=?", (project, revision)).fetchone()
                if revision != 0 and row is None:
                    raise HTTPException(404, "revision not found")
            snapshot = json.loads(row["snapshot"]) if row else {}
            cur_rev = int(row["rev"]) if row else 0
            result = {"id": project, "name": p["name"], "revision": cur_rev,
                      "resources": index(snapshot)}
            if path is None and revision is None and cur_rev > 0:
                deleted: dict[str, dict] = {}
                for hist in c.execute("SELECT rev, snapshot FROM revisions WHERE project=? ORDER BY rev DESC LIMIT 200", (project,)):
                    hsnap = json.loads(hist["snapshot"])
                    for hp, hres in hsnap.items():
                        if hp not in snapshot and hp not in deleted and hres.get("kind") == "skill":
                            deleted[hp] = {"path": hp, "last_hash": hres.get("hash"), "last_rev": int(hist["rev"])}
                result["deleted"] = [deleted[k] for k in sorted(deleted)]
            if path is not None:
                selected = snapshot.get(path)
                if selected and not meta_only:
                    for f in selected["files"]:
                        data = c.execute("SELECT data FROM resource_blobs WHERE owner=? AND sha=?",
                                         (owner, f["sha256"])).fetchone()[0]
                        f["data"] = base64.b64encode(data).decode()
                elif selected and meta_only:
                    selected = {"ver": selected.get("ver", 1), **selected,
                                "files": [{k: v for k, v in f.items() if k != "data"} for f in selected["files"]]}
                result["resource"] = selected
                want_base = base_hash if (base_hash and SHA_RE.fullmatch(str(base_hash))) else None
                want_local = local_hash if (local_hash and SHA_RE.fullmatch(str(local_hash))) else None
                if want_base or want_local:
                    found_base = None
                    local_ancestor = False
                    for hist in c.execute("SELECT rev, snapshot FROM revisions WHERE project=? AND rev<=? ORDER BY rev DESC LIMIT 200",
                                          (project, cur_rev)):
                        cand = json.loads(hist["snapshot"]).get(path)
                        if not cand:
                            continue
                        ch = cand.get("hash")
                        if want_base and found_base is None and ch == want_base:
                            found_base = {
                                "ver": cand.get("ver", 1),
                                "revision": int(hist["rev"]),
                                **cand,
                                "files": [{k: v for k, v in f.items() if k != "data"} for f in cand["files"]],
                            }
                        if want_local and ch == want_local:
                            local_ancestor = True
                        if (not want_base or found_base is not None) and (not want_local or local_ancestor):
                            break
                    if want_base:
                        result["base_resource"] = found_base
                    if want_local:
                        result["local_is_ancestor"] = local_ancestor
            return result

    def have_blobs(self, owner, project, body):
        if not isinstance(body, dict):
            raise ValueError("expected a blob hash object")
        shas = body.get("shas")
        if not isinstance(shas, list) or len(shas) > MAX_PROJECT_FILES:
            raise ValueError(f"expected 0–{MAX_PROJECT_FILES} blob hashes")
        clean = []
        seen = set()
        for s in shas:
            if not isinstance(s, str) or not SHA_RE.fullmatch(s):
                raise ValueError("invalid blob sha256")
            if s not in seen:
                seen.add(s)
                clean.append(s)
        with self.db() as c:
            self.owned(c, owner, project)
            found = set()
            for i in range(0, len(clean), 500):
                batch = clean[i:i + 500]
                marks = ",".join("?" for _ in batch)
                for row in c.execute(f"SELECT sha FROM resource_blobs WHERE owner=? AND sha IN ({marks})", (owner, *batch)):
                    found.add(row["sha"])
            return {"have": sorted(found)}

    def export_zip(self, owner, project, path=None, revision=None) -> tuple[str, bytes]:
        with self.db() as c:
            p = self.owned(c, owner, project)
            if revision is None:
                row = c.execute("SELECT * FROM revisions WHERE project=? ORDER BY rev DESC LIMIT 1", (project,)).fetchone()
            else:
                row = c.execute("SELECT * FROM revisions WHERE project=? AND rev=?", (project, revision)).fetchone()
                if revision != 0 and row is None:
                    raise HTTPException(404, "revision not found")
            snapshot = json.loads(row["snapshot"]) if row else {}
            if path is not None:
                item = snapshot.get(path)
                if item is None:
                    raise HTTPException(404, "skill not found")
                items = [item]
                zip_name = f"{item['path'].rsplit('/', 1)[-1]}.zip"
            else:
                items = [r for r in snapshot.values() if r.get("kind") == "skill"]
                if not items:
                    raise HTTPException(404, "no skills in this workspace")
                items.sort(key=lambda r: r["path"])
                zip_name = "ferry-skills.zip" if p["name"] in GLOBAL_NAMES else f"{p['name']}-skills.zip"
            buf = io.BytesIO()
            with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
                for item in items:
                    base_path = item["path"]
                    folder = base_path.rsplit("/", 1)[-1]
                    for f in item["files"]:
                        rel = f["path"][len(base_path) + 1:] if f["path"].startswith(base_path + "/") else f["path"].rsplit("/", 1)[-1]
                        arcname = f"{folder}/{rel}"
                        blob_row = c.execute("SELECT data FROM resource_blobs WHERE owner=? AND sha=?", (owner, f["sha256"])).fetchone()
                        if blob_row is None:
                            raise HTTPException(404, "blob not found")
                        zi = zipfile.ZipInfo(arcname)
                        zi.compress_type = zipfile.ZIP_DEFLATED
                        zi.create_system = 3
                        zi.external_attr = (0o100755 if f.get("executable") else 0o100644) << 16
                        zf.writestr(zi, bytes(blob_row[0]))
            return zip_name, buf.getvalue()

    def read_blobs(self, owner, project, body):
        sha_re = re.compile(r"^[a-f0-9]{64}$")
        if not isinstance(body, dict):
            raise ValueError("expected a blob request object")
        with self.db() as c:
            self.owned(c, owner, project)
            if "sha" in body:
                sha = body.get("sha")
                offset = body.get("offset", 0)
                limit = body.get("limit", 262144)
                if not isinstance(sha, str) or not sha_re.fullmatch(sha):
                    raise ValueError("invalid blob sha256")
                if isinstance(offset, bool) or not isinstance(offset, int) or offset < 0:
                    raise ValueError("invalid blob offset")
                if isinstance(limit, bool) or not isinstance(limit, int) or not (1 <= limit <= MAX_PART):
                    raise ValueError("invalid blob slice limit")
                row = c.execute(
                    "SELECT length(data) AS total, substr(data, ?, ?) AS chunk FROM resource_blobs WHERE owner=? AND sha=?",
                    (offset + 1, limit, owner, sha),
                ).fetchone()
                if row is None:
                    raise HTTPException(404, "blob not found")
                return {
                    "sha": sha,
                    "total": int(row["total"]),
                    "offset": offset,
                    "data": base64.b64encode(bytes(row["chunk"] or b"")).decode(),
                }
            shas = body.get("shas")
            if not isinstance(shas, list) or not (1 <= len(shas) <= 128):
                raise ValueError("expected 1–128 blob hashes")
            clean = []
            for s in shas:
                if not isinstance(s, str) or not sha_re.fullmatch(s):
                    raise ValueError("invalid blob sha256")
                if s not in clean:
                    clean.append(s)
            marks = ",".join("?" for _ in clean)
            rows = c.execute(
                f"SELECT sha, data FROM resource_blobs WHERE owner=? AND sha IN ({marks})",
                (owner, *clean),
            ).fetchall()
            found = {r["sha"]: bytes(r["data"]) for r in rows}
            if len(found) != len(clean):
                raise HTTPException(404, "blob not found")
            if sum(len(v) for v in found.values()) > MAX_PART:
                raise ValueError("blob batch exceeds 512 KiB; split into smaller requests")
            return {"blobs": {k: base64.b64encode(v).decode() for k, v in found.items()}}

    def history(self, owner, project):
        with self.db() as c:
            self.owned(c, owner, project)
            return [dict(r) for r in c.execute("SELECT rev,at,actor FROM revisions WHERE project=? ORDER BY rev DESC", (project,))]

    def part(self, owner, upload, seq, data):
        if not ID.fullmatch(upload) or not 0 <= seq < 8192 or not 0 < len(data) <= MAX_PART:
            raise ValueError("invalid upload part (maximum 512 KiB)")
        with self.db() as c:
            c.execute("BEGIN IMMEDIATE")
            c.execute("DELETE FROM parts WHERE at<?", (time.time() - 86400,))
            total = c.execute("SELECT COALESCE(SUM(length(data)),0) FROM parts WHERE owner=? AND NOT(upload=? AND seq=?)",
                              (owner, upload, seq)).fetchone()[0]
            if total + len(data) > MAX_BUNDLE * 2:
                raise ValueError(f"staged uploads exceed this account's {MAX_BUNDLE * 2 // (1024 * 1024)} MiB limit")
            c.execute("INSERT OR REPLACE INTO parts VALUES(?,?,?,?,?)", (owner, upload, seq, data, time.time()))

    def commit(self, owner, actor, project, base, operation, body, upload=None, parts=0):
        if not ID.fullmatch(operation) or (upload and not ID.fullmatch(upload)):
            raise ValueError("invalid operation id")
        with self.db() as c:
            c.execute("BEGIN IMMEDIATE")
            proj_row = self.owned(c, owner, project)
            done = c.execute("SELECT project,rev FROM operations WHERE owner=? AND op=?", (owner, operation)).fetchone()
            if done:
                if done["project"] != project:
                    raise ValueError("operation belongs to a different project")
                return {"ok": True, "revision": done["rev"]}
            if upload:
                if body or not 1 <= parts <= 8192:
                    raise ValueError("invalid multipart commit")
                rows = c.execute("SELECT seq,data FROM parts WHERE owner=? AND upload=? AND seq<? ORDER BY seq",
                                 (owner, upload, parts)).fetchall()
                if len(rows) != parts or [r["seq"] for r in rows] != list(range(parts)):
                    raise ValueError("upload is incomplete")
                body = b"".join(r["data"] for r in rows)
            if len(body) > MAX_BUNDLE:
                raise ValueError("resource bundle exceeds 96 MiB")
            change = json.loads(body)
            if not isinstance(change, dict) or not isinstance(change.get("put", []), list) or not isinstance(change.get("delete", []), list):
                raise ValueError("expected put and delete arrays")
            raw_puts = change.get("put", [])
            need_shas = sorted({
                f["sha256"]
                for r in raw_puts if isinstance(r, dict)
                for f in (r.get("files") if isinstance(r.get("files"), list) else [])
                if isinstance(f, dict) and f.get("data") is None and isinstance(f.get("sha256"), str) and SHA_RE.fullmatch(f["sha256"])
            })
            known_blobs: dict[str, int] = {}
            for i in range(0, len(need_shas), 500):
                batch = need_shas[i:i + 500]
                marks = ",".join("?" for _ in batch)
                for r_blob in c.execute(f"SELECT sha, length(data) AS sz FROM resource_blobs WHERE owner=? AND sha IN ({marks})",
                                        (owner, *batch)):
                    known_blobs[r_blob["sha"]] = int(r_blob["sz"])
            puts = [resource(r, known_blobs) for r in raw_puts]
            deletes = [safe_path(p) for p in change.get("delete", [])]
            if not puts and not deletes:
                raise ValueError("choose at least one resource")
            paths = [r["path"] for r in puts] + deletes
            if len(set(p.casefold() for p in paths)) != len(paths):
                raise ValueError("duplicate resource path")
            row = c.execute("SELECT rev,snapshot FROM revisions WHERE project=? ORDER BY rev DESC LIMIT 1", (project,)).fetchone()
            rev = row["rev"] if row else 0
            snapshot = json.loads(row["snapshot"]) if row else {}
            if base != rev:
                if proj_row["name"] in GLOBAL_NAMES and 0 <= base < rev:
                    base_row = c.execute("SELECT snapshot FROM revisions WHERE project=? AND rev=?", (project, base)).fetchone() if base > 0 else None
                    base_snap = json.loads(base_row["snapshot"]) if base_row else {}
                    if any((base_snap.get(p) or {}).get("hash") != (snapshot.get(p) or {}).get("hash") for p in paths):
                        raise HTTPException(409, "This skill was updated on the Server. Fetch the latest version and review differences before retrying.")
                else:
                    raise HTTPException(409, "Server changed. Fetch the latest revision and review the differences before retrying.")
            now = time.time()
            for path in deletes:
                snapshot.pop(path, None)
            for r in puts:
                prev = snapshot.get(r["path"])
                if not prev:
                    r["ver"] = 1
                    r["updated"] = now
                elif prev.get("hash") != r["hash"]:
                    r["ver"] = int(prev.get("ver", 1)) + 1
                    r["updated"] = now
                else:
                    r["ver"] = int(prev.get("ver", 1))
                    r["updated"] = prev.get("updated", now)
                for f in r["files"]:
                    if "data" in f:
                        c.execute("INSERT OR IGNORE INTO resource_blobs VALUES(?,?,?)",
                                  (owner, f["sha256"], base64.b64decode(f.pop("data"))))
                snapshot[r["path"]] = r
            all_paths = [f["path"].casefold() for r in snapshot.values() for f in r["files"]]
            if len(all_paths) > MAX_PROJECT_FILES or len(set(all_paths)) != len(all_paths):
                raise ValueError(f"project exceeds {MAX_PROJECT_FILES} files or has overlapping resources")
            # A file cannot also be a directory, even on a different operating system.
            names = set(all_paths)
            if any("/".join(p.split("/")[:i]) in names for p in all_paths for i in range(1, len(p.split("/")))):
                raise ValueError("file/directory path conflict")
            spelling = {}
            for r in snapshot.values():
                for f in r["files"]:
                    components = f["path"].split("/")
                    for i in range(1, len(components) + 1):
                        prefix = "/".join(components[:i])
                        previous = spelling.setdefault(prefix.casefold(), prefix)
                        if previous != prefix:
                            raise ValueError("case-conflicting directory or file path")
            text = json.dumps(snapshot, ensure_ascii=False, separators=(",", ":"))
            encoded_bytes = sum(4 * ((f["bytes"] + 2) // 3) for r in snapshot.values() for f in r["files"])
            if len(text.encode()) + encoded_bytes > MAX_BUNDLE:
                raise ValueError("project exceeds 96 MiB")
            c.execute("INSERT INTO revisions VALUES(?,?,?,?,?)", (project, rev + 1, time.time(), actor, text))
            c.execute("INSERT INTO operations VALUES(?,?,?,?)", (owner, operation, project, rev + 1))
            if upload:
                c.execute("DELETE FROM parts WHERE owner=? AND upload=?", (owner, upload))
            return {"ok": True, "revision": rev + 1}


def _fmt_bytes(n: int) -> str:
    if n >= 1024 * 1024:
        return f"{n / (1024 * 1024):.1f} MB"
    if n >= 1024:
        return f"{n / 1024:.1f} KB"
    return f"{n} B"


def _web_headers() -> dict[str, str]:
    return {
        "Cache-Control": "no-store",
        "X-Frame-Options": "DENY",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'",
    }


def _render_skills_web_page(token: str, proj_name: str, skills: list[dict], expires_in: int) -> str:
    esc = lambda s: html.escape(str(s), quote=True)
    total_files = sum(len(s.get("files") or []) for s in skills)
    total_bytes = sum(sum(int(f.get("bytes") or 0) for f in (s.get("files") or [])) for s in skills)
    mins = max(1, round(expires_in / 60))
    cards = []
    for s in sorted(skills, key=lambda x: x["path"].lower()):
        path = s["path"]
        name = path.rsplit("/", 1)[-1]
        ver = s.get("ver", 1)
        files = s.get("files") or []
        fbytes = sum(int(f.get("bytes") or 0) for f in files)
        prefix = path + "/"
        rows = []
        for f in files:
            rel = f["path"][len(prefix):] if f["path"].startswith(prefix) else f["path"]
            rows.append(f'<li><span>{esc(rel)}</span><span class="sz">{esc(_fmt_bytes(int(f.get("bytes") or 0)))}</span></li>')
        dl = f"/m/skills/{esc(token)}/zip?path={quote(path, safe='')}"
        cards.append(
            f'<article class="card">'
            f'<div class="head"><div><h2>{esc(name)} <span class="badge">v{esc(ver)}</span></h2>'
            f'<div class="meta">{len(files)} 个文件 · {esc(_fmt_bytes(fbytes))}</div></div>'
            f'<a class="btn primary" href="{dl}">下载 ZIP</a></div>'
            f'<div class="cmd">Client 命令：<code>/sync install {esc(name)}</code></div>'
            f'<details><summary>查看全部文件（{len(files)}）</summary><ul class="files">{"".join(rows)}</ul></details>'
            f'</article>'
        )
    body = "".join(cards) if cards else '<div class="empty">这个空间里还没有 Skill。请先在客户端运行 <code>/sync upload</code> 上传。</div>'
    all_btn = f'<a class="btn" href="/m/skills/{esc(token)}/zip">全部打包下载 ZIP</a>' if skills else ""
    return f"""<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Ferry Skills · {esc(proj_name)}</title>
<style>
:root{{--bg:#f6f7f9;--card:#fff;--fg:#1c1f24;--muted:#5c6573;--border:#e2e6ec;--accent:#1f6feb;--accent-fg:#fff}}
*{{box-sizing:border-box}}body{{margin:0;background:var(--bg);color:var(--fg);font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}}
.wrap{{max-width:860px;margin:0 auto;padding:24px 16px 48px}}
.top{{display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between;margin-bottom:18px}}
h1{{margin:0;font-size:20px}}h2{{margin:0;font-size:16px;display:flex;align-items:center;gap:8px}}
.sub{{color:var(--muted);font-size:13px;margin-top:4px}}
.badge{{font-size:12px;font-weight:600;background:#eef3ff;color:#1f57c3;padding:1px 7px;border-radius:999px}}
.card{{background:var(--card);border:1px solid var(--border);border-radius:10px;padding:16px;margin-bottom:12px}}
.head{{display:flex;gap:12px;align-items:center;justify-content:space-between;flex-wrap:wrap}}
.meta{{color:var(--muted);font-size:13px;margin-top:2px}}
.cmd{{margin-top:10px;font-size:12px;color:var(--muted)}}
code{{background:#f0f2f6;padding:2px 6px;border-radius:5px;font-family:ui-monospace,SFMono-Regular,Consolas,monospace}}
.btn{{display:inline-block;text-decoration:none;border:1px solid var(--border);background:#fff;color:var(--fg);padding:7px 14px;border-radius:8px;font-weight:500;font-size:13px}}
.btn.primary{{background:var(--accent);border-color:var(--accent);color:var(--accent-fg)}}
.btn:hover{{opacity:.9}}
details{{margin-top:10px}}summary{{cursor:pointer;color:var(--muted);font-size:13px;user-select:none}}
.files{{list-style:none;margin:8px 0 0;padding:8px 0 0;border-top:1px solid var(--border);max-height:260px;overflow:auto}}
.files li{{display:flex;justify-content:space-between;gap:12px;padding:3px 0;font-size:12.5px;font-family:ui-monospace,SFMono-Regular,Consolas,monospace}}
.sz{{color:var(--muted);white-space:nowrap}}
.tip{{background:#fff;border:1px solid var(--border);border-radius:10px;padding:12px 14px;font-size:13px;color:var(--muted);margin-bottom:16px}}
.empty{{background:#fff;border:1px dashed var(--border);border-radius:10px;padding:32px;text-align:center;color:var(--muted)}}
</style></head><body><div class="wrap">
<header class="top"><div><h1>Ferry Skills · {esc(proj_name)}</h1>
<div class="sub">共 {len(skills)} 个 Skill · {total_files} 个文件 · {esc(_fmt_bytes(total_bytes))} · 本页链接约 {mins} 分钟后失效</div></div>
<div>{all_btn}</div></header>
<div class="tip">下载 ZIP 后直接解压到 <code>~/.ferry/skills/</code>（Windows 为 <code>%USERPROFILE%\\.ferry\\skills\\</code>）即可使用；上传修改请仍通过客户端 <code>/sync upload</code>。</div>
{body}
</div></body></html>"""


def mount_resources(app, cfg, audit_log, write):
    store = Resources(cfg.data_dir)
    app.state.resources = store
    web_hits: dict[str, deque[float]] = {}

    @app.exception_handler(ResourceError)
    async def bad_resource(request, exc):
        return JSONResponse({"error": {"message": str(exc)}}, status_code=400)

    def checked(fn, *args, **kwargs):
        try:
            return fn(*args, **kwargs)
        except (ValueError, KeyError, TypeError, UnicodeError, AttributeError) as e:
            raise ResourceError(str(e)) from e

    def allow_web(request: Request) -> bool:
        ip = request.headers.get("cf-connecting-ip") or (request.client.host if request.client else "unknown")
        now = time.time()
        q = web_hits.setdefault(ip, deque())
        while q and now - q[0] > 60:
            q.popleft()
        if len(q) >= 60:
            return False
        q.append(now)
        return True

    @app.get("/v1/ferry/resources/projects")
    async def projects(request: Request):
        return {"projects": store.projects(request.state.user)}

    @app.post("/v1/ferry/resources/projects")
    async def create(request: Request):
        b = checked(json.loads, await request.body())
        if not isinstance(b, dict):
            raise ResourceError("expected a project name object")
        return checked(store.create, request.state.user, b.get("name", ""))

    @app.get("/v1/ferry/resources/projects/{project}")
    async def read(project: str, request: Request, revision: int | None = None, path: str | None = None,
                   base_hash: str | None = None, local_hash: str | None = None, meta: bool = False):
        return store.read(request.state.user, project, revision, path, base_hash=base_hash, local_hash=local_hash, meta_only=meta)

    @app.post("/v1/ferry/resources/projects/{project}/have")
    async def have(project: str, request: Request):
        raw = await request.body()
        if len(raw) > MAX_PART:
            raise HTTPException(413, "hash list too large")
        return checked(store.have_blobs, request.state.user, project, checked(json.loads, raw))

    @app.post("/v1/ferry/resources/projects/{project}/blobs")
    async def blobs(project: str, request: Request):
        raw = await request.body()
        if len(raw) > MAX_PART:
            raise HTTPException(413, "blob request too large")
        return checked(store.read_blobs, request.state.user, project, checked(json.loads, raw))

    @app.get("/v1/ferry/resources/projects/{project}/zip")
    async def project_zip(project: str, request: Request, revision: int | None = None, path: str | None = None):
        filename, data = store.export_zip(request.state.user, project, path=path, revision=revision)
        return Response(content=data, media_type="application/zip",
                        headers={"Content-Disposition": zip_disposition(filename), "Cache-Control": "no-store"})

    @app.post("/v1/ferry/resources/projects/{project}/web-link")
    async def web_link(project: str, request: Request):
        with store.db() as c:
            store.owned(c, request.state.user, project)
        exp = int(time.time() + WEB_LINK_S)
        token = sign_web_token(cfg, request.state.user, project, exp)
        rel = f"/m/skills/{token}"
        base = (getattr(cfg, "public_url", "") or "").rstrip("/")
        return {"path": rel, "url": f"{base}{rel}" if base else rel, "expires_in": WEB_LINK_S}

    @app.get("/m/skills/{token}")
    async def skills_web_page(token: str, request: Request):
        if not allow_web(request):
            return HTMLResponse("Too many requests.", status_code=429, headers=_web_headers())
        now = time.time()
        ver = verify_web_token(cfg, token, now)
        if isinstance(ver, str):
            msg = "下载链接已过期，请在客户端重新运行 /sync web 生成新链接。" if ver == "expired" else "无效的下载链接。"
            return HTMLResponse(f"<!doctype html><meta charset='utf-8'><p style='font:15px sans-serif;padding:24px'>{msg}</p>",
                                status_code=410 if ver == "expired" else 403, headers=_web_headers())
        owner, project, exp = ver
        data = store.read(owner, project)
        skills = [r for r in data["resources"] if r.get("kind") == "skill"]
        return HTMLResponse(_render_skills_web_page(token, data["name"], skills, max(0, int(exp - now))),
                            headers=_web_headers())

    @app.get("/m/skills/{token}/zip")
    async def skills_web_zip(token: str, request: Request, path: str | None = None, revision: int | None = None):
        if not allow_web(request):
            return Response("Too many requests.", status_code=429)
        ver = verify_web_token(cfg, token, time.time())
        if isinstance(ver, str):
            return Response("Expired or invalid link.", status_code=410 if ver == "expired" else 403)
        owner, project, _exp = ver
        filename, data = store.export_zip(owner, project, path=path, revision=revision)
        return Response(content=data, media_type="application/zip",
                        headers={"Content-Disposition": zip_disposition(filename), **_web_headers()})

    @app.get("/v1/ferry/resources/projects/{project}/history")
    async def history(project: str, request: Request):
        return {"history": store.history(request.state.user, project)}

    @app.post("/v1/ferry/resources/upload/{upload}/{seq}")
    async def part(upload: str, seq: int, request: Request):
        checked(store.part, request.state.user, upload, seq, await request.body())
        return {"ok": True}

    @app.post("/v1/ferry/resources/commit")
    async def commit(request: Request, project: str, base: int, operation: str, upload: str | None = None, parts: int = 0):
        body = await request.body()
        if len(body) > MAX_PART:
            raise HTTPException(413, "split resource uploads into parts of at most 512 KiB")
        result = checked(store.commit, request.state.user, request.state.device_name, project, base, operation,
                         body, upload, parts)
        write(audit_log, event="resource_commit", user=request.state.user, device=request.state.device_name,
              project=project, revision=result["revision"])
        return result


class ResourceError(Exception):
    pass
