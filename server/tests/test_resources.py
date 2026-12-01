"""Resource sync acceptance cases through authenticated APIs, including local admin edits."""
import asyncio
import base64
import hashlib
import io
import json
import socket
import subprocess
import threading
import time
import uuid
import zipfile
from pathlib import Path

import httpx
import pytest
import uvicorn
from fastapi import HTTPException

from ferry_server.app import create_app
from ferry_server.config import load_default
from ferry_server.resources import MAX_PART, Resources, resource, sign_web_token


def make(tmp_path, monkeypatch):
    monkeypatch.setenv("FERRY_SERVER_HOME", str(tmp_path))
    monkeypatch.setenv("DEEPSEEK_API_KEY", "test")
    cfg = load_default()
    cfg.users = {"token-a": "Alice", "token-b": "Bob", "token-c": "A/lice"}
    return cfg, create_app(cfg)


def bundle(path=".ferry/skills/research", text="hello", file="SKILL.md"):
    name = path + "/" + file if "/skills/" in path else path
    return {"path": path, "files": [{"path": name, "data": base64.b64encode(text.encode()).decode()}]}


def commit_url(project, base=0, op=None):
    return f"/v1/ferry/resources/commit?project={project}&base={base}&operation={op or uuid.uuid4().hex}"


def test_accounts_devices_admin_history_conflicts_and_restore(tmp_path, monkeypatch):
    cfg, app = make(tmp_path, monkeypatch)
    a, b = {"Authorization": "Bearer token-a"}, {"Authorization": "Bearer token-b"}
    # Use the admin endpoint so the live device registry receives the new device.
    async def go():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1") as c:
            # Admin access remains local and CSRF protected.
            assert (await c.get("/admin/api/resources")).status_code == 403
            c.cookies.set("ferry_admin", (tmp_path / "admin-key").read_text().strip())
            admin = {"X-Ferry-Admin": "1"}
            dev = await c.post("/admin/api/devices", headers=admin, json={"name": "laptop", "user": "Alice"})
            assert dev.status_code == 200
            device = {"Authorization": "Bearer " + dev.json()["token"]}
            project = (await c.post("/v1/ferry/resources/projects", headers=a, json={"name": "Project"})).json()["id"]
            assert (await c.get(f"/v1/ferry/resources/projects/{project}", headers=b)).status_code == 404
            op = uuid.uuid4().hex
            url = commit_url(project, op=op)
            change = {"put": [bundle()]}
            first = await c.post(url, headers=a, json=change)
            assert first.json() == {"ok": True, "revision": 1}
            assert (await c.post(url, headers=a, json=change)).json() == first.json()
            assert (await c.post(commit_url(project), headers=a, json=change)).status_code == 409
            assert (await c.get("/v1/ferry/resources/projects", headers=device)).json()["projects"][0]["id"] == project
            q = "?path=.ferry%2Fskills%2Fresearch"
            data = (await c.get(f"/v1/ferry/resources/projects/{project}" + q, headers=device)).json()
            assert base64.b64decode(data["resource"]["files"][0]["data"]) == b"hello"
            assert "data" not in data["resources"][0]["files"][0]
            accounts = (await c.get("/admin/api/resources")).json()["accounts"]
            assert next(x for x in accounts if x["user"] == "Alice")["projects"][0]["id"] == project
            admin_url = f"/admin/api/resources/{project}?user=Alice&base=1&operation={uuid.uuid4().hex}"
            assert (await c.post(admin_url, json={"put": [bundle(text="edited")]}, headers=admin)).json()["revision"] == 2
            assert (await c.post(admin_url.replace("base=1", "base=0").replace(admin_url.split("operation=")[1], uuid.uuid4().hex),
                                 json=change, headers=admin)).status_code == 409
            assert (await c.post(f"/admin/api/resources/{project}?user=Alice&base=2&operation={uuid.uuid4().hex}", json=change)).status_code == 403
            old = (await c.get(f"/v1/ferry/resources/projects/{project}" + q + "&revision=1", headers=a)).json()["resource"]
            assert base64.b64decode(old["files"][0]["data"]) == b"hello"
            sha0 = old["files"][0]["sha256"]
            assert (await c.post(f"/v1/ferry/resources/projects/{project}/blobs", headers=b, json={"shas": [sha0]})).status_code == 404
            b_batch = (await c.post(f"/v1/ferry/resources/projects/{project}/blobs", headers=device, json={"shas": [sha0]})).json()
            assert base64.b64decode(b_batch["blobs"][sha0]) == b"hello"
            b_slice = (await c.post(f"/v1/ferry/resources/projects/{project}/blobs", headers=device, json={"sha": sha0, "offset": 1, "limit": 3})).json()
            assert b_slice["total"] == 5 and base64.b64decode(b_slice["data"]) == b"ell"
            assert (await c.post(commit_url(project, 2), headers=device, json={"put": [old]})).json()["revision"] == 3
            assert (await c.post(commit_url(project, 3), headers=a, json={"delete": [old["path"]]})).json()["revision"] == 4
            assert (await c.get(f"/v1/ferry/resources/projects/{project}", headers=a)).json()["resources"] == []
            history = (await c.get(f"/v1/ferry/resources/projects/{project}/history", headers=a)).json()["history"]
            assert [r["rev"] for r in history] == [4, 3, 2, 1]
            assert history[2]["actor"] == "Server admin"
            assert (await c.get(f"/v1/ferry/resources/projects/{project}?revision=999", headers=a)).status_code == 404
    asyncio.run(go())
    log = (cfg.data_dir / "audit.jsonl").read_text()
    assert '"resource_commit"' in log and '"hello"' not in log and '"edited"' not in log


def test_staged_uploads_are_bounded_atomic_owned_and_retryable(tmp_path, monkeypatch):
    _, app = make(tmp_path, monkeypatch)
    a = {"Authorization": "Bearer token-a"}
    b = {"Authorization": "Bearer token-b"}
    async def go():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1") as c:
            p = (await c.post("/v1/ferry/resources/projects", headers=a, json={"name": "P"})).json()["id"]
            for bad in [[], {"put": [None]}, {"put": [{}]}, {"put": "invalid"}, {"put": [{"path": "AGENTS.md", "files": [None]}]}]:
                assert (await c.post(commit_url(p), headers=a, json=bad)).status_code == 400
            assert (await c.post("/v1/ferry/resources/projects", headers=a, json=[])).status_code == 400
            body = json.dumps({"put": [bundle(text="a" * (600 * 1024))]}).encode()
            assert (await c.post(commit_url(p), headers=a, content=body)).status_code == 413
            upload = uuid.uuid4().hex
            assert (await c.post(f"/v1/ferry/resources/upload/{upload}/0", headers=a, content=b"x" * (MAX_PART + 1))).status_code == 400
            for seq, start in enumerate(range(0, len(body), MAX_PART)):
                part = body[start:start + MAX_PART]
                assert (await c.post(f"/v1/ferry/resources/upload/{upload}/{seq}", headers=a, content=part)).status_code == 200
            url = commit_url(p) + f"&upload={upload}&parts=2"
            assert (await c.post(url, headers=b)).status_code == 404
            assert (await c.post(url.replace("parts=2", "parts=3"), headers=a)).status_code == 400
            assert (await c.get(f"/v1/ferry/resources/projects/{p}", headers=a)).json()["revision"] == 0
            result = await c.post(url, headers=a)
            assert result.json()["revision"] == 1
            assert (await c.post(url, headers=a)).json() == result.json()
    asyncio.run(go())


@pytest.mark.parametrize("path", ["../AGENTS.md", "/AGENTS.md", "C:/AGENTS.md", ".ferry/skills/CON", ".ferry/skills/a/../b", "foo\\AGENTS.md"])
def test_portable_resource_paths(path):
    with pytest.raises(ValueError):
        resource(bundle(path))


def test_validation_snapshots_dedup_and_concurrent_writers(tmp_path):
    store = Resources(tmp_path)
    p = store.create("user", "project")["id"]
    def save(change, base):
        return store.commit("user", "test", p, base, uuid.uuid4().hex, json.dumps(change).encode())
    skill = bundle()
    assert save({"put": [skill]}, 0)["revision"] == 1
    save({"put": [skill]}, 1)
    with store.db() as c:
        assert c.execute("SELECT count(*) FROM resource_blobs").fetchone()[0] == 1
    bad = bundle(file="../escape")
    with pytest.raises(ValueError): save({"put": [bad]}, 2)
    bad = bundle()
    bad["files"][0]["sha256"] = "wrong"
    with pytest.raises(ValueError): save({"put": [bad]}, 2)
    bad = bundle(file=".env")
    with pytest.raises(ValueError): save({"put": [bad]}, 2)
    duplicate = bundle()
    duplicate["files"].append({**duplicate["files"][0], "path": ".ferry/skills/research/skill.md"})
    with pytest.raises(ValueError): save({"put": [duplicate]}, 2)
    mixed = bundle()
    mixed["files"] += [{"path": ".ferry/skills/research/Refs/a", "data": ""},
                       {"path": ".ferry/skills/research/refs/b", "data": ""}]
    with pytest.raises(ValueError): save({"put": [mixed]}, 2)
    with pytest.raises(ValueError): save({"put": [bundle(".ferry/hooks.json", "[]")]}, 2)
    from concurrent.futures import ThreadPoolExecutor
    def writer(n):
        try: return save({"put": [bundle(text=str(n))]}, 2)["revision"]
        except HTTPException as e: return e.status_code
    with ThreadPoolExecutor(max_workers=2) as executor:
        assert sorted(executor.map(writer, [1, 2])) == [3, 409]
    assert store.read("user", p)["revision"] == 3
    # Similar account names never share namespaces, and global skill library creation is idempotent and sorted first.
    assert store.projects("u/ser") == []
    g1 = store.create("user", "_global")
    g2 = store.create("user", "全局 Skill 库")
    assert g1 == g2 and g1["name"] == "全局 Skill 库"
    assert store.projects("user")[0]["id"] == g1["id"]
    # Global Skill Library tracks independent per-skill versions and merges non-overlapping skill uploads cleanly.
    gid = g1["id"]
    store.commit("user", "pc1", gid, 0, uuid.uuid4().hex, json.dumps({"put": [bundle(".ferry/skills/a", "v1")]}).encode())
    # pc2 still knows base=0, uploads a different skill 'b': succeeds without a whole-library 409!
    store.commit("user", "pc2", gid, 0, uuid.uuid4().hex, json.dumps({"put": [bundle(".ferry/skills/b", "v1")]}).encode())
    # Updating skill 'a' increments only 'a' to ver=2, leaving 'b' at ver=1.
    store.commit("user", "pc1", gid, 2, uuid.uuid4().hex, json.dumps({"put": [bundle(".ferry/skills/a", "v2")]}).encode())
    res_map = {r["path"]: r for r in store.read("user", gid)["resources"]}
    assert res_map[".ferry/skills/a"]["ver"] == 2
    assert res_map[".ferry/skills/b"]["ver"] == 1
    # Concurrent edit to the SAME skill 'a' from stale base=1 still conflicts with 409.
    with pytest.raises(HTTPException) as exc:
        store.commit("user", "pc2", gid, 1, uuid.uuid4().hex, json.dumps({"put": [bundle(".ferry/skills/a", "stale")]}).encode())
    assert exc.value.status_code == 409
    # Local workspace discovery files (local.md / *.local.json) are rejected from server sync.
    for local_file in ("references/local.md", "local.json", "references/paths.local.json"):
        with pytest.raises(ValueError):
            resource(bundle(".ferry/skills/a", "secret", file=local_file))


def test_real_node_client_upload_admin_edit_pull_and_history(tmp_path, monkeypatch):
    """Use the shipping Node transport against a real isolated HTTP server."""
    cfg, app = make(tmp_path / "server", monkeypatch)
    root = tmp_path / "project"
    skill = root / ".ferry/skills/research"
    (skill / "scripts").mkdir(parents=True)
    (skill / "references").mkdir()
    (skill / "SKILL.md").write_text("---\nname: research\ndescription: Research\n---\n调查流程", encoding="utf-8")
    (skill / "scripts/check.py").write_text("print('original')\n", encoding="utf-8")
    (skill / "references/data.bin").write_bytes(bytes(range(256)) * 1600)
    (skill / "references/\ue000.md").write_text("BMP path", encoding="utf-8")
    (skill / "references/\U00010000.md").write_text("Astral path", encoding="utf-8")
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    server = uvicorn.Server(uvicorn.Config(app, log_level="error"))
    worker = threading.Thread(target=lambda: server.run(sockets=[sock]), daemon=True)
    worker.start()
    try:
        for _ in range(500):
            if server.started:
                break
            time.sleep(.01)
        assert server.started
        url = f"http://127.0.0.1:{port}"
        source = Path(__file__).resolve().parents[2]
        script = """
import { collectResource, createResourceClient, applyPull } from './client/lib/resources.mjs';
const [server, root, mode, project] = process.argv.slice(2);
const c = createResourceClient({server, token:'token-a', chunkBytes:90000});
const path = '.ferry/skills/research';
if (mode === 'upload') {
  const p = await c.api('projects', {name:'互通项目'});
  const resources = [collectResource(root,path).resource];
  const result = await c.upload(p.id,0,resources);
  console.log(JSON.stringify({...result, project:p.id, hash:resources[0].hash}));
} else if (mode === 'fresh_pull') {
  const head = await c.api(`projects/${project}`);
  const meta = head.resources.find((r) => r.path === path);
  const full = await c.hydrateResource(project, meta, null, head.revision);
  applyPull(root,root+'-fresh',[null],[full],{bases:{[path]:full.hash}});
  console.log(JSON.stringify({hash:collectResource(root,path).resource.hash,revision:head.revision}));
} else {
  const head = await c.api(`projects/${project}`);
  const meta = head.resources.find((r) => r.path === path);
  const before = collectResource(root,path).resource;
  const full = await c.hydrateResource(project, meta, before, head.revision);
  applyPull(root,root+'-state',[before],[full],{bases:{[path]:full.hash}});
  console.log(JSON.stringify({hash:collectResource(root,path).resource.hash,revision:head.revision}));
}
"""
        def node(mode, project=""):
            result = subprocess.run(["node", "--input-type=module", "-", url, str(root), mode, project],
                                    input=script, text=True, capture_output=True, cwd=source, timeout=60)
            assert result.returncode == 0, result.stderr
            return json.loads(result.stdout)
        uploaded = node("upload")
        assert uploaded["revision"] == 1
        p = uploaded["project"]
        with httpx.Client(base_url=url) as client:
            client.cookies.set("ferry_admin", (cfg.data_dir.parent / "admin-key").read_text().strip())
            admin = {"X-Ferry-Admin": "1"}
            q = {"user": "Alice", "path": ".ferry/skills/research"}
            original = client.get(f"/admin/api/resources/{p}", params=q).json()["resource"]
            assert original["hash"] == uploaded["hash"]
            edited = json.loads(json.dumps(original))
            f = next(f for f in edited["files"] if f["path"].endswith("check.py"))
            f["data"] = base64.b64encode(b"print('edited')\n").decode()
            f.pop("sha256")
            params = {"user": "Alice", "base": 1, "operation": uuid.uuid4().hex}
            assert client.post(f"/admin/api/resources/{p}", params=params, headers=admin,
                               json={"put": [edited]}).json()["revision"] == 2
            current = client.get(f"/admin/api/resources/{p}", params=q).json()["resource"]
            params["operation"] = uuid.uuid4().hex
            assert client.post(f"/admin/api/resources/{p}", params=params, headers=admin,
                               json={"put": [original]}).status_code == 409
            old = client.get(f"/admin/api/resources/{p}", params={**q, "revision": 1}).json()["resource"]
            assert old["hash"] == original["hash"]
        pulled = node("pull", p)
        assert pulled == {"hash": current["hash"], "revision": 2}
        assert (skill / "scripts/check.py").read_bytes() == b"print('edited')\n"
        assert (skill / "references/data.bin").read_bytes() == bytes(range(256)) * 1600
        # Fresh pull with no local cache slices 409 KB data.bin into bounded <60 KB /blobs requests.
        (skill / "references/data.bin").unlink()
        fresh = node("fresh_pull", p)
        assert fresh == {"hash": current["hash"], "revision": 2}
        assert (skill / "references/data.bin").read_bytes() == bytes(range(256)) * 1600
        rows = [json.loads(line) for line in (cfg.data_dir / "access.jsonl").read_text().splitlines()]
        uploads = [r["bytes"] for r in rows if r.get("path", "").startswith("/v1/ferry/resources/")]
        assert max(uploads) == 90000
        assert len([n for n in uploads if n == 90000]) >= 6
        # Incremental upload: editing only check.py uploads a tiny commit omitting the 409 KB data.bin!
        (skill / "scripts/check.py").write_text("print('v3-delta')\n", encoding="utf-8")
        delta_script = """
import { collectResourceMetaAsync, createResourceClient } from './client/lib/resources.mjs';
import { readFile } from 'node:fs/promises';
const [server, root, project] = process.argv.slice(2);
const c = createResourceClient({server, token:'token-a', chunkBytes:90000});
const path = '.ferry/skills/research';
const head = await c.api(`projects/${project}`);
const { resource: meta, filePaths } = await collectResourceMetaAsync(root, path);
const have = await c.have(project, meta.files.map((f) => f.sha256));
const prepared = { ...meta, files: await Promise.all(meta.files.map(async (f) => have.has(f.sha256) ? f : { ...f, data: (await readFile(filePaths.get(f.path))).toString('base64') })) };
const res = await c.upload(project, head.revision, [prepared], undefined, [], { knownServerShas: have });
console.log(JSON.stringify({ revision: res.revision, haveCount: have.size }));
"""
        delta_proc = subprocess.run(["node", "--input-type=module", "-", url, str(root), p],
                                    input=delta_script, text=True, capture_output=True, cwd=source, timeout=60)
        assert delta_proc.returncode == 0, delta_proc.stderr
        delta_res = json.loads(delta_proc.stdout)
        assert delta_res["revision"] == 3
        assert delta_res["haveCount"] == 4  # all 4 unchanged files (incl. 409 KB data.bin) skipped!
        rows_after = [json.loads(line) for line in (cfg.data_dir / "access.jsonl").read_text().splitlines()]
        commit_rows = [r for r in rows_after[len(rows):] if "/commit" in r.get("path", "")]
        assert len(commit_rows) == 1 and commit_rows[0]["bytes"] < 4096
        with httpx.Client(base_url=url) as client:
            client.cookies.set("ferry_admin", (cfg.data_dir.parent / "admin-key").read_text().strip())
            v3 = client.get(f"/admin/api/resources/{p}", params={"user": "Alice", "path": ".ferry/skills/research"}).json()["resource"]
            data_bin = next(f for f in v3["files"] if f["path"].endswith("data.bin"))
            assert base64.b64decode(data_bin["data"]) == bytes(range(256)) * 1600
    finally:
        server.should_exit = True
        worker.join(timeout=10)
        sock.close()


def test_incremental_have_blob_ref_base_lookup_zip_and_signed_web_page(tmp_path, monkeypatch):
    cfg, app = make(tmp_path, monkeypatch)
    cfg.public_url = "https://ferry.example.test"
    a, b = {"Authorization": "Bearer token-a"}, {"Authorization": "Bearer token-b"}

    async def go():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1") as c:
            p = (await c.post("/v1/ferry/resources/projects", headers=a, json={"name": "_global"})).json()["id"]
            big_bytes = b"\x00\x01\x02BIG-TEMPLATE" * 1024
            big_sha = hashlib.sha256(big_bytes).hexdigest()
            v1 = {
                "path": ".ferry/skills/hw-ppt",
                "files": [
                    {"path": ".ferry/skills/hw-ppt/SKILL.md", "data": base64.b64encode(b"v1 body\n").decode()},
                    {"path": ".ferry/skills/hw-ppt/scripts/run.sh", "data": base64.b64encode(b"#!/bin/sh\necho hi\n").decode(), "executable": True},
                    {"path": ".ferry/skills/hw-ppt/templates/deck.bin", "data": base64.b64encode(big_bytes).decode()},
                ],
            }
            r1 = await c.post(commit_url(p, 0), headers=a, json={"put": [v1]})
            assert r1.status_code == 200 and r1.json()["revision"] == 1
            head1 = (await c.get(f"/v1/ferry/resources/projects/{p}", headers=a)).json()
            v1_hash = head1["resources"][0]["hash"]

            # /have reports existing hashes and ignores unknown ones; isolated per account.
            unknown_sha = "0" * 64
            hv = (await c.post(f"/v1/ferry/resources/projects/{p}/have", headers=a, json={"shas": [big_sha, unknown_sha]})).json()
            assert hv == {"have": [big_sha]}
            assert (await c.post(f"/v1/ferry/resources/projects/{p}/have", headers=b, json={"shas": [big_sha]})).status_code == 404

            # Incremental commit omits 'data' for unchanged big_bytes and run.sh!
            run_sha = hashlib.sha256(b"#!/bin/sh\necho hi\n").hexdigest()
            v2 = {
                "path": ".ferry/skills/hw-ppt",
                "files": [
                    {"path": ".ferry/skills/hw-ppt/SKILL.md", "data": base64.b64encode(b"v2 body\n").decode()},
                    {"path": ".ferry/skills/hw-ppt/scripts/run.sh", "sha256": run_sha, "bytes": 18, "executable": True},
                    {"path": ".ferry/skills/hw-ppt/templates/deck.bin", "sha256": big_sha, "bytes": len(big_bytes)},
                ],
            }
            r2 = await c.post(commit_url(p, 1), headers=a, json={"put": [v2]})
            assert r2.status_code == 200 and r2.json()["revision"] == 2

            # Omitting 'data' with an unknown sha must fail with 400.
            bad_ref = {
                "path": ".ferry/skills/hw-ppt",
                "files": [
                    {"path": ".ferry/skills/hw-ppt/SKILL.md", "data": base64.b64encode(b"v3\n").decode()},
                    {"path": ".ferry/skills/hw-ppt/templates/missing.bin", "sha256": unknown_sha, "bytes": 10},
                ],
            }
            assert (await c.post(commit_url(p, 2), headers=a, json={"put": [bad_ref]})).status_code == 400

            # base_hash + meta=1 returns base_resource metadata without inlining file bytes.
            meta_res = (await c.get(f"/v1/ferry/resources/projects/{p}?path=.ferry%2Fskills%2Fhw-ppt&base_hash={v1_hash}&meta=1", headers=a)).json()
            assert meta_res["base_resource"]["hash"] == v1_hash
            assert meta_res["base_resource"]["revision"] == 1
            assert all("data" not in f for f in meta_res["base_resource"]["files"])
            assert all("data" not in f for f in meta_res["resource"]["files"])

            # Direct authenticated ZIP download preserves files and POSIX executable bits.
            z_resp = await c.get(f"/v1/ferry/resources/projects/{p}/zip?path=.ferry%2Fskills%2Fhw-ppt", headers=a)
            assert z_resp.status_code == 200 and z_resp.headers["content-type"] == "application/zip"
            with zipfile.ZipFile(io.BytesIO(z_resp.content)) as zf:
                assert sorted(zf.namelist()) == ["hw-ppt/SKILL.md", "hw-ppt/scripts/run.sh", "hw-ppt/templates/deck.bin"]
                assert zf.read("hw-ppt/SKILL.md") == b"v2 body\n"
                assert zf.read("hw-ppt/templates/deck.bin") == big_bytes
                assert (zf.getinfo("hw-ppt/scripts/run.sh").external_attr >> 16) & 0o111

            # Local admin ZIP endpoint requires admin cookie and returns ZIP.
            assert (await c.get(f"/admin/api/resources/{p}/zip?user=Alice")).status_code == 403
            c.cookies.set("ferry_admin", (tmp_path / "admin-key").read_text().strip())
            az = await c.get(f"/admin/api/resources/{p}/zip?user=Alice")
            assert az.status_code == 200 and zipfile.is_zipfile(io.BytesIO(az.content))

            # Signed expiring visual web page (/m/skills/{token}) works without Bearer auth, blocks tampered/expired tokens.
            wl = (await c.post(f"/v1/ferry/resources/projects/{p}/web-link", headers=a, json={})).json()
            assert wl["url"].startswith("https://ferry.example.test/m/skills/")
            page = await c.get(wl["path"])
            assert page.status_code == 200 and "hw-ppt" in page.text and "下载 ZIP" in page.text
            web_zip = await c.get(wl["path"] + "/zip?path=.ferry%2Fskills%2Fhw-ppt")
            assert web_zip.status_code == 200 and zipfile.is_zipfile(io.BytesIO(web_zip.content))
            assert (await c.get(wl["path"] + "tampered")).status_code == 403
            expired_tok = sign_web_token(cfg, "Alice", p, int(time.time()) - 10)
            assert (await c.get(f"/m/skills/{expired_tok}")).status_code == 410
            assert (await c.get(f"/m/skills/{expired_tok}/zip")).status_code == 410

    asyncio.run(go())


def test_read_reports_deleted_skills_and_local_hash_ancestor(tmp_path, monkeypatch):
    _cfg, app = make(tmp_path, monkeypatch)
    a = {"Authorization": "Bearer token-a"}

    async def go():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1") as c:
            p = (await c.post("/v1/ferry/resources/projects", headers=a, json={"name": "_global"})).json()["id"]
            keep_v1 = {"path": ".ferry/skills/keep-me", "files": [
                {"path": ".ferry/skills/keep-me/SKILL.md", "data": base64.b64encode(b"keep v1\n").decode()},
                {"path": ".ferry/skills/keep-me/references/old.md", "data": base64.b64encode(b"old\n").decode()},
            ]}
            drop_v1 = {"path": ".ferry/skills/drop-me", "files": [
                {"path": ".ferry/skills/drop-me/SKILL.md", "data": base64.b64encode(b"drop v1\n").decode()},
            ]}
            assert (await c.post(commit_url(p, 0), headers=a, json={"put": [keep_v1, drop_v1]})).json()["revision"] == 1
            head1 = (await c.get(f"/v1/ferry/resources/projects/{p}", headers=a)).json()
            assert head1["deleted"] == []
            keep_v1_hash = next(r["hash"] for r in head1["resources"] if r["path"] == ".ferry/skills/keep-me")
            drop_v1_hash = next(r["hash"] for r in head1["resources"] if r["path"] == ".ferry/skills/drop-me")

            # r2: delete drop-me and remove references/old.md from keep-me.
            keep_v2 = {"path": ".ferry/skills/keep-me", "files": [
                {"path": ".ferry/skills/keep-me/SKILL.md", "data": base64.b64encode(b"keep v2\n").decode()},
            ]}
            assert (await c.post(commit_url(p, 1), headers=a, json={"put": [keep_v2], "delete": [".ferry/skills/drop-me"]})).json()["revision"] == 2
            head2 = (await c.get(f"/v1/ferry/resources/projects/{p}", headers=a)).json()
            keep_v2_hash = next(r["hash"] for r in head2["resources"] if r["path"] == ".ferry/skills/keep-me")
            assert head2["deleted"] == [{"path": ".ferry/skills/drop-me", "last_hash": drop_v1_hash, "last_rev": 1}]

            # local_hash matching an earlier revision reports local_is_ancestor=True; unknown/future hash reports False.
            anc_ok = (await c.get(
                f"/v1/ferry/resources/projects/{p}?path=.ferry%2Fskills%2Fkeep-me&meta=1&local_hash={keep_v1_hash}",
                headers=a,
            )).json()
            assert anc_ok["local_is_ancestor"] is True
            anc_bad = (await c.get(
                f"/v1/ferry/resources/projects/{p}?path=.ferry%2Fskills%2Fkeep-me&meta=1&local_hash={'f' * 64}",
                headers=a,
            )).json()
            assert anc_bad["local_is_ancestor"] is False
            anc_future = (await c.get(
                f"/v1/ferry/resources/projects/{p}?path=.ferry%2Fskills%2Fkeep-me&revision=1&meta=1&local_hash={keep_v2_hash}",
                headers=a,
            )).json()
            assert anc_future["local_is_ancestor"] is False

            # Re-uploading drop-me removes it from deleted; deleting it again reports the newer last_rev/last_hash.
            drop_v3 = {"path": ".ferry/skills/drop-me", "files": [
                {"path": ".ferry/skills/drop-me/SKILL.md", "data": base64.b64encode(b"drop v3\n").decode()},
            ]}
            assert (await c.post(commit_url(p, 2), headers=a, json={"put": [drop_v3]})).json()["revision"] == 3
            head3 = (await c.get(f"/v1/ferry/resources/projects/{p}", headers=a)).json()
            assert head3["deleted"] == []
            drop_v3_hash = next(r["hash"] for r in head3["resources"] if r["path"] == ".ferry/skills/drop-me")

            assert (await c.post(commit_url(p, 3), headers=a, json={"delete": [".ferry/skills/drop-me"]})).json()["revision"] == 4
            head4 = (await c.get(f"/v1/ferry/resources/projects/{p}", headers=a)).json()
            assert head4["deleted"] == [{"path": ".ferry/skills/drop-me", "last_hash": drop_v3_hash, "last_rev": 3}]

    asyncio.run(go())
