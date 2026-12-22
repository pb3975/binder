// The streaming multipart reader: same answers as Request.formData(), however the bytes are split.
import { expect, test } from "bun:test";
import { boundaryOf, readMultipart } from "../src/multipart";

async function read(body: string | Uint8Array, boundary: string, step: number) {
  const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
  const parts: { name: string; filename: string | null; data: Buffer[] }[] = [];
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      for (let i = 0; i < bytes.length; i += step) c.enqueue(bytes.slice(i, i + step));
      c.close();
    },
  });
  await readMultipart(stream, boundary, (p) => {
    const part = { ...p, data: [] as Buffer[] };
    parts.push(part);
    return (chunk) => void part.data.push(Buffer.from(chunk));
  });
  return parts.map((p) => ({ name: p.name, filename: p.filename, text: Buffer.concat(p.data).toString("latin1") }));
}

test("reads what fetch sends, byte for byte, at every chunk size", async () => {
  // Data that looks like boundaries, ends in line breaks, and is not text.
  const tricky = "\r\n--\r\n------WebKit\r\n\r\n--x--\r\n";
  const binary = new Uint8Array(3000).map((_, i) => (i * 7) % 256);
  const f = new FormData();
  f.set("meta", '{"title":"é"}');
  f.append("file", new File([tricky], "a/b c.html"));
  f.append("file", new File([binary], "é.mp4"));
  f.append("file", new File([], "empty.txt"));
  const req = new Response(f);
  const boundary = boundaryOf(req.headers.get("content-type"))!;
  const body = new Uint8Array(await req.arrayBuffer());
  for (const step of [1, 2, 3, 7, 61, 1024, body.length]) {
    expect(await read(body, boundary, step)).toEqual([
      { name: "meta", filename: null, text: Buffer.from('{"title":"é"}').toString("latin1") },
      { name: "file", filename: "a/b c.html", text: tricky },
      { name: "file", filename: "é.mp4", text: Buffer.from(binary).toString("latin1") },
      { name: "file", filename: "empty.txt", text: "" },
    ]);
  }
});

test("file names match Request.formData(), so paths in the history stay the same", async () => {
  for (const disposition of [
    'form-data; name="file"; filename="a%22b.html"', // curl and browsers escape a quote this way
    'form-data; name="file"; filename="a\\"b.html"', // older curl
    'form-data; name="file"; filename="a;b.html"',
    'form-data; filename="z.html"; name="file"',
    'form-data; name="file"; filename="é.html"',
    'Form-Data; Name="file"; FileName="u.html"',
  ]) {
    const body = `--B\r\nContent-Disposition: ${disposition}\r\nContent-Type: text/html\r\n\r\nhi\r\n--B--\r\n`;
    const theirs = (await new Response(body, { headers: { "content-type": "multipart/form-data; boundary=B" } }).formData()).get("file") as unknown as File;
    expect(await read(body, "B", 5)).toEqual([{ name: "file", filename: theirs.name, text: "hi" }]);
  }
});

test("a body cut short, or not multipart at all, is an error and never a partial success", async () => {
  const whole = '--B\r\nContent-Disposition: form-data; name="file"; filename="a.mp4"\r\n\r\nhello\r\n--B--\r\n';
  for (let cut = 0; cut < whole.length - 4; cut++) await expect(read(whole.slice(0, cut), "B", 16)).rejects.toThrow();
  await expect(read("no boundary here", "B", 4)).rejects.toThrow("closing boundary");
  await expect(read(`--B\r\nX: ${"y".repeat(20_000)}`, "B", 1000)).rejects.toThrow("too long");
  await expect(read("--Bjunk\r\n\r\nx\r\n--B--", "B", 4)).rejects.toThrow("malformed boundary");
});

test("the boundary comes from the header, quoted or not", () => {
  expect(boundaryOf("multipart/form-data; boundary=abc")).toBe("abc");
  expect(boundaryOf('multipart/form-data; charset=utf-8; boundary="a b"')).toBe("a b");
  expect(boundaryOf("application/json")).toBeNull();
  expect(boundaryOf("multipart/form-data")).toBeNull();
  expect(boundaryOf(null)).toBeNull();
});
