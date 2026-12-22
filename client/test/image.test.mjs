import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createImage, parseImageSSE } from "../lib/image.mjs";

const PNG_B64 = Buffer.from(
	"89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5f0000000049454e44ae426082",
	"hex",
).toString("base64");

function registerImageTool(serverUrl) {
	let tool = null;
	const cfg = { server: serverUrl, token: "tok", features: ["image"] };
	createImage(cfg)({
		registerTool(def) {
			tool = def;
		},
	});
	assert.ok(tool, "image_create tool should be registered");
	return tool;
}

async function withServer(handler, run) {
	const server = http.createServer(handler);
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address();
	const dir = mkdtempSync(join(tmpdir(), "ferry-image-test-"));
	try {
		return await run(`http://127.0.0.1:${port}`, dir);
	} finally {
		await new Promise((resolve) => server.close(resolve));
		rmSync(dir, { recursive: true, force: true });
	}
}

test("parseImageSSE ignores keepalive comments and extracts done or error events", () => {
	const ok = parseImageSSE(`: ferry waiting\n\n: ferry waiting\n\nevent: done\ndata: {"model":"m1","images":[{"b64":"AAA"}]}\n\n`);
	assert.equal(ok.model, "m1");
	assert.equal(ok.images[0].b64, "AAA");

	const err = parseImageSSE(`: ferry waiting\r\n\r\nevent: error\r\ndata: {"error":"m1: HTTP 502 boom"}\r\n\r\n`);
	assert.deepEqual(err, { error: "m1: HTTP 502 boom" });

	assert.equal(parseImageSSE(`: ferry waiting\n\n: ferry waiting\n\n`), null);
	assert.deepEqual(parseImageSSE(`event: done\ndata: {"broken":`), { error: "incomplete stream" });
});

test("image_create handles fast JSON responses and sends SSE Accept header", async () => {
	let seenAccept = "";
	await withServer((req, res) => {
		seenAccept = req.headers.accept ?? "";
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ model: "gpt-image", images: [{ b64: PNG_B64, mime: "image/png", revised_prompt: "river" }] }));
	}, async (url, dir) => {
		const tool = registerImageTool(url);
		const out = await tool.execute("id1", { prompt: "a ferry", path: "out/pic" }, undefined, undefined, { cwd: dir });
		assert.match(seenAccept, /text\/event-stream/);
		assert.match(out.content[0].text, /Saved .*pic\.png/);
		assert.match(out.content[0].text, /drawn by gpt-image/);
		assert.ok(readFileSync(join(dir, "out/pic.png")).subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])));
	});
});

test("image_create handles slow SSE keepalive stream followed by done event", async () => {
	await withServer((req, res) => {
		res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
		res.write(": ferry waiting\n\n");
		setTimeout(() => {
			res.write(": ferry waiting\n\n");
		}, 20);
		setTimeout(() => {
			const payload = JSON.stringify({ model: "gpt-image-slow", images: [{ b64: PNG_B64, mime: "image/png", revised_prompt: "plum" }] });
			res.end(`event: done\ndata: ${payload}\n\n`);
		}, 40);
	}, async (url, dir) => {
		const tool = registerImageTool(url);
		const out = await tool.execute("id2", { prompt: "plum blossoms", path: "bg.png" }, undefined, undefined, { cwd: dir });
		assert.match(out.content[0].text, /drawn by gpt-image-slow/);
		assert.ok(readFileSync(join(dir, "bg.png")).subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])));
	});
});

test("image_create surfaces SSE error event and truncated stream errors clearly", async () => {
	await withServer((_req, res) => {
		res.writeHead(200, { "Content-Type": "text/event-stream" });
		res.write(": ferry waiting\n\n");
		res.end(`event: error\ndata: ${JSON.stringify({ error: "pics: HTTP 500 upstream boom" })}\n\n`);
	}, async (url, dir) => {
		const tool = registerImageTool(url);
		await assert.rejects(
			() => tool.execute("id3", { prompt: "x", path: "a.png" }, undefined, undefined, { cwd: dir }),
			/The picture was not made: pics: HTTP 500 upstream boom/,
		);
	});

	await withServer((_req, res) => {
		res.writeHead(200, { "Content-Type": "text/event-stream" });
		res.end(": ferry waiting\n\n");
	}, async (url, dir) => {
		const tool = registerImageTool(url);
		await assert.rejects(
			() => tool.execute("id4", { prompt: "x", path: "a.png" }, undefined, undefined, { cwd: dir }),
			/The picture was not made: stream ended before the picture arrived/,
		);
	});
});
