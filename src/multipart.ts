/**
 * A streaming multipart/form-data reader (RFC 7578). `Request.formData()` holds the whole body in
 * memory (measured with Bun 1.4.2: a 1 GB upload takes 1.1 GB), which a video would not survive on a
 * small container. This one hands each part's bytes to a sink as they arrive and keeps only a tail
 * the size of the boundary. Names and filenames are returned raw, as `formData()` returns them.
 */
export type PartInfo = { name: string; /** Null when the part is a plain field. */ filename: string | null };
export type Sink = (chunk: Uint8Array) => void | Promise<void>;

const MAX_HEADER_BYTES = 16 * 1024;
const CRLF = Buffer.from("\r\n");
const HEADERS_END = Buffer.from("\r\n\r\n");

/** The boundary from a Content-Type header, or null when it is not multipart/form-data. */
export function boundaryOf(contentType: string | null): string | null {
  if (!contentType || !/^multipart\/form-data\s*;/i.test(contentType)) return null;
  const m = contentType.match(/;\s*boundary=(?:"([^"]{1,200})"|([^\s;"]{1,200}))/i);
  return m ? (m[1] ?? m[2]!) : null;
}

/**
 * Reads every part. `open` is called with each part's name and returns where its bytes go, or null to
 * skip them. Each write is awaited, so a slow disk slows the client instead of filling memory.
 * Throws when the body is malformed or ends before the closing boundary (a dropped connection).
 */
export async function readMultipart(
  body: ReadableStream<Uint8Array>,
  boundary: string,
  open: (part: PartInfo) => Sink | null | Promise<Sink | null>,
): Promise<void> {
  const delimiter = Buffer.from(`\r\n--${boundary}`);
  // The first boundary has no line break before it, so add one: then every boundary looks the same.
  let buf: Buffer = Buffer.from(CRLF);
  let state: "data" | "boundary" | "headers" | "done" = "data";
  let sink: Sink | null = null; // null also skips the preamble before the first boundary

  for await (const chunk of body) {
    if (state === "done") continue; // the epilogue is ignored
    buf = buf.length ? Buffer.concat([buf, chunk]) : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    for (let more = true; more; ) {
      more = false;
      if (state === "data") {
        const at = buf.indexOf(delimiter);
        // Without a match, the last bytes may be the start of a boundary that the next chunk completes.
        const end = at === -1 ? Math.max(0, buf.length - delimiter.length + 1) : at;
        if (end && sink) await sink(buf.subarray(0, end));
        buf = buf.subarray(at === -1 ? end : at + delimiter.length);
        if (at !== -1) (state = "boundary"), (more = true);
      } else if (state === "boundary") {
        // After a boundary: "--" ends the body; otherwise optional blanks and a line break.
        if (buf.length >= 2 && buf[0] === 0x2d && buf[1] === 0x2d) state = "done";
        else {
          const at = buf.indexOf(CRLF);
          if (at > 0 && buf.subarray(0, at).toString("latin1").trim()) throw new Error("malformed boundary");
          // Keep the line break: headers then always end with a blank line, even when there are none.
          if (at !== -1) (buf = buf.subarray(at)), (state = "headers"), (more = true);
          else if (buf.length > MAX_HEADER_BYTES) throw new Error("malformed boundary");
        }
      } else if (state === "headers") {
        const at = buf.indexOf(HEADERS_END);
        if ((at === -1 ? buf.length : at) > MAX_HEADER_BYTES) throw new Error("part headers are too long");
        if (at !== -1) {
          sink = await open(partInfo(buf.subarray(0, at).toString("utf8")));
          buf = buf.subarray(at + HEADERS_END.length);
          state = "data";
          more = true;
        }
      }
    }
  }
  if (state !== "done") throw new Error("the body ends before its closing boundary");
}

function partInfo(headers: string): PartInfo {
  const value = headers.match(/(?:^|\r\n)content-disposition:\s*form-data\s*((?:;[^\r\n]*)?)/i)?.[1] ?? "";
  const out: PartInfo = { name: "", filename: null };
  // One parameter at a time, so text inside a quoted value is never read as another parameter.
  for (const m of value.matchAll(/;\s*([\w*-]+)\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^;]*))/gy)) {
    const key = m[1]!.toLowerCase();
    const v = m[2] ?? m[3]!.trim();
    if (key === "name") out.name = v;
    else if (key === "filename") out.filename = v;
  }
  return out;
}
