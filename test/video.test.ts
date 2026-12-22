// Videos: publish by streaming to disk, seek by byte range, and stay inside the sandbox rules.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import { sha256 } from "../src/db";
import { parseRange } from "../src/range";
import { zipStream, ZIP_DEFLATE_MAX } from "../src/zip";
import { form, owner, startBinder, writer } from "./helpers";

const MB = 1024 * 1024;
const b = startBinder({ maxUploadBytes: 40 * MB });
afterAll(() => b.stop());
const clip = Bun.file(join(import.meta.dir, "e2e", "clip.mp4")); // synthetic, made with ffmpeg
const send = (body: BodyInit, headers: Record<string, string> = {}) =>
  fetch(`${b.base}/api/artifacts`, { method: "POST", headers: { ...writer, ...headers }, body });
const upload = (meta: object, files: [string, Blob | Uint8Array<ArrayBuffer>][]) => {
  const f = new FormData();
  f.set("meta", JSON.stringify(meta));
  for (const [name, data] of files) f.append("file", new File([data], name));
  return send(f);
};
const scratch = () => readdirSync(join(b.dataDir, "tmp"));

test("one video file publishes like a page and plays by byte range", async () => {
  const whole = await clip.bytes();
  const r = await upload({ id: "demo", title: "Demo", kind: "video" }, [["demo.mp4", clip]]);
  expect(r.status).toBe(201);
  const a = await r.json();
  expect(a).toMatchObject({ entry: "demo.mp4", bytes: whole.length, files: [{ path: "demo.mp4", type: "video/mp4", size: whole.length, sha256: sha256(whole) }] });

  const full = await fetch(a.content_url);
  expect(full.status).toBe(200);
  expect(full.headers.get("accept-ranges")).toBe("bytes");
  expect(full.headers.get("content-type")).toBe("video/mp4");
  expect(Buffer.from(await full.arrayBuffer()).equals(whole)).toBe(true);

  for (const [range, from, to] of [["bytes=0-1", 0, 2], ["bytes=100-", 100, whole.length], ["bytes=-50", whole.length - 50, whole.length], [`bytes=5-${whole.length * 2}`, 5, whole.length]] as const) {
    const part = await fetch(a.content_url, { headers: { range } });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe(`bytes ${from}-${to - 1}/${whole.length}`);
    // A range must carry the same protection as the whole file.
    expect(part.headers.get("content-security-policy")).toBe(full.headers.get("content-security-policy"));
    expect(part.headers.get("x-content-type-options")).toBe("nosniff");
    expect(Buffer.from(await part.arrayBuffer()).equals(whole.subarray(from, to))).toBe(true);
  }
  const past = await fetch(a.content_url, { headers: { range: `bytes=${whole.length}-` } });
  expect(past.status).toBe(416);
  expect(past.headers.get("content-range")).toBe(`bytes */${whole.length}`);
  // A range never gets around the signature.
  expect((await fetch(a.content_url.replace(/\.[\w-]{43}\//, `.${"A".repeat(43)}/`), { headers: { range: "bytes=0-1" } })).status).toBe(403);
});

test("a page keeps its entry next to a video; without a page, the video is the entry", async () => {
  const page = await (await upload({ title: "With page" }, [["demo.mp4", clip], ["index.html", new Blob(["<video src=demo.mp4>"])]])).json();
  expect(page.entry).toBe("index.html");
  const poster = await (await upload({ title: "No page" }, [["poster.png", new Blob(["x"])], ["demo.mp4", clip]])).json();
  expect(poster.entry).toBe("demo.mp4");
});

test("over the limit is a 413 that stores nothing, declared or chunked", async () => {
  const big = new Uint8Array(41 * MB);
  const declared = await upload({ id: "big", title: "Big" }, [["big.mp4", big]]);
  expect(declared.status).toBe(413);
  expect((await declared.json()).error).toBe("artifact exceeds 40 MB");
  // Without a Content-Length, the limit is found while the bytes arrive.
  const f = new FormData();
  f.append("file", new File([big], "big.mp4"));
  const encoded = new Response(f);
  const type = encoded.headers.get("content-type")!; // read before the body: it names the boundary
  const chunked = await send(encoded.body!, { "content-type": type });
  expect(chunked.status).toBe(413);
  expect((await fetch(`${b.base}/api/artifacts/big`, { headers: owner })).status).toBe(404);
  expect(scratch()).toEqual([]);
});

test("a refused or broken upload leaves no files behind", async () => {
  expect((await send(form({ title: "x" }, [["../evil.html", "x"]]))).status).toBe(400);
  expect((await send(form({ title: "x" }, [["a.html", "x"], ["./a.html", "y"]]))).status).toBe(400);
  expect((await send(form({ title: "x" }, []))).status).toBe(400);
  expect((await send("{}", { "content-type": "application/json" })).status).toBe(400);
  const cut = await send('--B\r\nContent-Disposition: form-data; name="file"; filename="a.mp4"\r\n\r\nhalf', { "content-type": "multipart/form-data; boundary=B" });
  expect(cut.status).toBe(400);
  expect((await cut.json()).error).toContain("closing boundary");
  expect(scratch()).toEqual([]);
});

test("only a publish may be large: a JSON body stops at 1 MB, before or after sign-in", async () => {
  const body = JSON.stringify({ token: "x".repeat(2 * MB) });
  expect((await fetch(`${b.base}/api/session`, { method: "POST", headers: { "x-binder": "1" }, body })).status).toBe(400);
  expect((await fetch(`${b.base}/api/artifacts/demo`, { method: "PATCH", headers: writer, body })).status).toBe(400);
});

test("a meta file with a byte order mark still publishes", async () => {
  const body = '--B\r\nContent-Disposition: form-data; name="meta"\r\n\r\n\uFEFF{"title":"From Windows"}\r\n--B\r\nContent-Disposition: form-data; name="file"; filename="a.html"\r\n\r\nx\r\n--B--\r\n';
  const r = await send(body, { "content-type": "multipart/form-data; boundary=B" });
  expect(r.status).toBe(201);
  expect((await r.json()).title).toBe("From Windows");
});

test("a publish gives a slow client time, then puts the connection's idle timeout back", async () => {
  const set: number[] = [];
  const req = () => new Request(`${b.base}/api/artifacts`, { method: "POST", headers: writer, body: form({ title: "Idle" }, [["index.html", "x"]]) });
  const server = { requestIP: () => ({ address: "127.0.0.1" }), timeout: (_: Request, s: number) => void set.push(s) };
  expect((await b.app.fetch(req(), server)).status).toBe(201);
  expect(set).toEqual([255, 0, 10]);
});

test("restoring a video version copies it byte for byte", async () => {
  await upload({ id: "demo", title: "Demo" }, [["index.html", new Blob(["<p>v2</p>"])]]);
  const r = await fetch(`${b.base}/api/artifacts/demo/versions/1/restore`, { method: "POST", headers: writer });
  const a = await r.json();
  expect(a).toMatchObject({ version: 3, entry: "demo.mp4" });
  expect(sha256(await (await fetch(a.content_url)).arrayBuffer())).toBe(sha256(await clip.arrayBuffer()));
  expect(scratch()).toEqual([]);
});

const python = Bun.which("python3");
test.skipIf(!python)("a zip stores a large file as it is, and other tools can read it", async () => {
  const large = new Uint8Array(2 * ZIP_DEFLATE_MAX + 123).map((_, i) => (i >> 8) ^ i); // several pieces
  const small = new TextEncoder().encode("caption ".repeat(500));
  const entry = (path: string, data: Uint8Array) => ({ path, size: data.length, read: async (s: number, e: number) => data.subarray(s, e) });
  const zip = await new Response(zipStream([entry("a/clip.mp4", large), entry("a/notes.txt", small)], new Date("2026-12-01T00:00:00Z"))).bytes();
  const r = Bun.spawnSync([python!, "-c", `import sys, zipfile, io, json, hashlib
z = zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()))
print(json.dumps([z.testzip()] + [[i.filename, i.compress_type, hashlib.sha256(z.read(i)).hexdigest()] for i in z.infolist()]))`], { stdin: zip });
  expect(JSON.parse(r.stdout.toString())).toEqual([null, ["a/clip.mp4", 0, sha256(large)], ["a/notes.txt", 8, sha256(small)]]);
});

test("byte ranges: the forms players send, and what is ignored", () => {
  expect(parseRange("bytes=0-", 10)).toEqual({ start: 0, end: 10 });
  expect(parseRange("bytes=2-4", 10)).toEqual({ start: 2, end: 5 });
  expect(parseRange("bytes=-20", 10)).toEqual({ start: 0, end: 10 });
  for (const past of ["bytes=10-", "bytes=99-100", "bytes=-0"]) expect(parseRange(past, 10)).toBe("unsatisfiable");
  expect(parseRange("bytes=-5", 0)).toBe("unsatisfiable");
  for (const ignored of [null, "", "bytes=-", "bytes=4-2", "bytes=0-1,3-4", "items=0-1", "bytes=a-b"]) expect(parseRange(ignored, 10)).toBeNull();
});

test("BINDER_MAX_UPLOAD_MB: 1 GB by default, and a bad value stops startup", () => {
  const env = { BINDER_DATA_DIR: mkdtempSync(join(tmpdir(), "binder-cfg-")), BINDER_PREVIEWS: "off" };
  expect(loadConfig(env).maxUploadBytes).toBe(1024 * MB);
  expect(loadConfig({ ...env, BINDER_MAX_UPLOAD_MB: "200" }).maxUploadBytes).toBe(200 * MB);
  for (const bad of ["0", "-1", "1.5", "lots", "4001"]) expect(() => loadConfig({ ...env, BINDER_MAX_UPLOAD_MB: bad })).toThrow("BINDER_MAX_UPLOAD_MB");
});
