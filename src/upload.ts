// Receives a publish: every file goes straight to a scratch folder on disk, hashed on the way.
import { mkdirSync, rmSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { join, normalize } from "node:path";
import { boundaryOf, readMultipart } from "./multipart";

const MAX_META_BYTES = 1024 * 1024;

/** A file on local disk, waiting to become part of a version. */
export type UploadedFile = { path: string; staged: string; size: number; sha256: string };

/** A publish that cannot be accepted, with the HTTP status and message to answer. */
export class UploadError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export function safePath(p: string): string | null {
  const clean = normalize(p.replace(/\\/g, "/")).replace(/^(\.\/)+/, "");
  if (!clean || clean.startsWith("/") || clean.startsWith("..") || clean.includes("/../") || clean.includes("\0"))
    return null;
  return clean;
}

export const tooLarge = (limit: number) => new UploadError(413, `artifact exceeds ${limit / 1024 / 1024} MB`);

/**
 * Writes each `file` part to `dir` and returns them with the `meta` field. Files are named by number
 * there, so a publisher's path never touches the disk before `safePath` and storage have placed it.
 * The caller removes `dir`, whatever happens.
 */
export async function receiveUpload(req: Request, dir: string, limit: number): Promise<{ meta: string | null; files: UploadedFile[] }> {
  const boundary = boundaryOf(req.headers.get("content-type"));
  if (!boundary || !req.body)
    throw new UploadError(400, "expected multipart/form-data with a 'meta' JSON field and one or more 'file' parts");
  // Known to be too large before a byte is written. A chunked upload is caught while it arrives.
  if (Number(req.headers.get("content-length") ?? 0) > limit + 2 * MAX_META_BYTES) throw tooLarge(limit);

  mkdirSync(dir, { recursive: true });
  const files: (UploadedFile & { hash: Bun.CryptoHasher })[] = [];
  const handles: FileHandle[] = [];
  const meta: Uint8Array[] = [];
  let metaSeen = false;
  let metaBytes = 0;
  let bytes = 0;
  try {
    await readMultipart(req.body, boundary, async ({ name, filename }) => {
      if (name === "meta" && filename === null && !metaSeen) {
        metaSeen = true;
        return (chunk) => {
          if ((metaBytes += chunk.length) > MAX_META_BYTES) throw new UploadError(413, "'meta' is larger than 1 MB");
          meta.push(chunk.slice());
        };
      }
      if (name !== "file" || filename === null) return null;
      const path = safePath(filename || "index.html");
      if (!path) throw new UploadError(400, `unsafe file path: ${filename}`);
      if (files.some((x) => x.path === path)) throw new UploadError(400, `duplicate file path: ${path}`);
      const file = { path, staged: join(dir, String(files.length)), size: 0, sha256: "", hash: new Bun.CryptoHasher("sha256") };
      files.push(file);
      await handles.pop()?.close(); // the previous file is complete
      const out = await open(file.staged, "wx");
      handles.push(out);
      return async (chunk) => {
        if ((bytes += chunk.length) > limit) throw tooLarge(limit);
        file.size += chunk.length;
        file.hash.update(chunk);
        await out.writeFile(chunk);
      };
    });
  } catch (e) {
    if (e instanceof UploadError) throw e;
    if ((e as NodeJS.ErrnoException).code === "ENOSPC") throw new UploadError(507, "the server's disk is full; nothing was published");
    if ((e as NodeJS.ErrnoException).syscall) throw e; // the server's disk, not the request
    throw new UploadError(400, `could not read the multipart/form-data body: ${(e as Error).message}`);
  } finally {
    for (const h of handles) await h.close();
  }
  return {
    // TextDecoder drops a byte order mark, which some Windows tools write and JSON.parse refuses.
    meta: metaSeen ? new TextDecoder().decode(Buffer.concat(meta)) : null,
    files: files.map(({ hash, ...f }) => ({ ...f, sha256: hash.digest("hex") })),
  };
}

export const discard = (dir: string) => rmSync(dir, { recursive: true, force: true });
