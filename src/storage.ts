// Where version files and previews live: the data folder (default) or an S3 bucket.
// Keys are the same on both: versions/<id>/<n>/<path> and thumbs/<id>.png.
// The SQLite database is not here. It always stays on local disk (see docs/design.md, "Storage").
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { credentialProvider, s3Clients, type Credentials } from "./aws";
import type { StorageConfig } from "./config";

export const versionKey = (id: string, n: number, path = "") => `versions/${id}/${n}/${path}`;
export const thumbKey = (id: string) => `thumbs/${id}.png`;
/** The content type for a stored path, from its extension. Both backends use it, so headers match. */
export const typeOf = (path: string) => Bun.file(path).type;

/** `staged` is a file on local disk that the backend may move; an upload of any size arrives that way. */
export type NewFile = { path: string; data: Blob | Uint8Array } | { path: string; staged: string };

/** Files are read from S3, and sent to it, in pieces of this size, so memory does not grow with the file. */
export const CHUNK = 8 * 1024 * 1024;

/** How a backend records a new version once its files are in place. Both calls are synchronous. */
export type Ledger = {
  /** The lowest free version number. */
  next(): number;
  /** Records version n. `place` runs inside the database transaction. Throws when n is taken. */
  commit(n: number, place?: () => void): void;
};

export interface Storage {
  /** For logs, such as "s3://bucket/prefix". */
  readonly location: string;
  /**
   * A stored file, or null when it is missing. The Blob is never an S3File: a Response built from one
   * answers with a redirect to a presigned URL, which would drop Binder's sandbox headers.
   */
  read(key: string): Promise<Blob | null>;
  /**
   * Bytes `start` to `end` (not including `end`) of a stored file, ready for a Response, or null when it
   * is missing. Use this instead of `read` for files of any size: at most one CHUNK is in memory.
   */
  open(key: string, start: number, end: number): Promise<Blob | Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array> | null>;
  /**
   * The largest range `open` returns with a known length. Beyond it `open` gives a stream, which Bun
   * sends without Content-Length (measured with Bun 1.4.2), and players rely on a length to seek.
   */
  readonly maxRange: number;
  /** Copies a stored file of `size` bytes to a local path. False when it is missing. */
  copyOut(key: string, path: string, size: number): Promise<boolean>;
  write(key: string, data: Blob | Uint8Array): Promise<void>;
  /** Removes one key. Only for derived data (previews); version files are never deleted. */
  delete(key: string): Promise<void>;
  /**
   * Stores the files of a new version of `id`, then records it with `ledger.commit`. A failure before
   * the commit leaves no recorded version, and files of a recorded version are never overwritten.
   */
  addVersion(id: string, files: NewFile[], ledger: Ledger): Promise<number>;
  /** Fails when the store cannot be reached with the current settings (startup check). */
  check(): Promise<void>;
}

export function openStorage(cfg: StorageConfig, dataDir: string, env: Record<string, string | undefined> = process.env): Storage {
  return cfg.kind === "local" ? localStorage(dataDir) : s3Storage(cfg, credentialProvider(env));
}

/** Files under the data folder. Staged in tmp/ and renamed into place inside the commit transaction. */
export function localStorage(dataDir: string): Storage {
  const full = (key: string) => join(dataDir, key);
  return {
    location: dataDir,
    maxRange: Infinity,
    async read(key) {
      const f = Bun.file(full(key));
      return (await f.exists()) ? f : null;
    },
    async open(key, start, end) {
      const f = Bun.file(full(key));
      if (!(await f.exists())) return null;
      return start === 0 && end >= f.size ? f : f.slice(start, end);
    },
    async copyOut(key, path) {
      const f = Bun.file(full(key));
      if (!(await f.exists())) return false;
      await Bun.write(path, f);
      return true;
    },
    async write(key, data) {
      await Bun.write(full(key), data);
    },
    async delete(key) {
      rmSync(full(key), { force: true });
    },
    async addVersion(id, files, ledger) {
      const staging = join(dataDir, "tmp", crypto.randomUUID());
      try {
        for (const f of files) {
          const to = join(staging, f.path);
          if ("data" in f) await Bun.write(to, f.data);
          else {
            mkdirSync(dirname(to), { recursive: true });
            renameSync(f.staged, to); // same disk: uploads are staged under the data folder too
          }
        }
        // No await from here on: the number and the rename happen in one synchronous step.
        const n = ledger.next();
        ledger.commit(n, () => {
          const dir = join(dataDir, "versions", id, String(n));
          mkdirSync(dirname(dir), { recursive: true });
          // A folder left by a crash between rename and commit is an orphan; keep it in trash.
          if (existsSync(dir)) renameSync(dir, join(dataDir, "trash", `${id}-v${n}-orphan-${Date.now()}`));
          renameSync(staging, dir);
        });
        return n;
      } finally {
        rmSync(staging, { recursive: true, force: true });
      }
    },
    async check() {},
  };
}

/** A stream of bytes `start` to `end`, read one CHUNK at a time as the receiver takes them. */
function chunks(start: number, end: number, piece: (from: number, to: number) => Promise<Uint8Array>): ReadableStream<Uint8Array> {
  let at = start;
  return new ReadableStream<Uint8Array>(
    {
      async pull(c) {
        const b = await piece(at, Math.min(at + CHUNK, end));
        if (!b.length) throw new Error("a stored file is shorter than its recorded size");
        at += b.length;
        c.enqueue(b);
        if (at >= end) c.close();
      },
    },
    { highWaterMark: 0 },
  );
}

const UPLOADS_AT_ONCE = 4;
/** Attempts for a conditional PUT that S3 answers 409 (ConditionalRequestConflict). */
export const CONFLICT_ATTEMPTS = 4;

/** Objects in one bucket under one prefix. Binder must be the only writer of that prefix. */
export function s3Storage(cfg: Extract<StorageConfig, { kind: "s3" }>, credentials: () => Promise<Credentials>): Storage {
  const client = s3Clients(cfg, credentials);
  const full = (key: string) => (cfg.prefix ? `${cfg.prefix}/${key}` : key);
  const has = async (prefix: string) => ((await (await client()).list({ prefix: full(prefix), maxKeys: 1 })).keyCount ?? 0) > 0;
  const put = async (key: string, data: Blob | Uint8Array) => {
    await (await client()).write(full(key), data, { type: typeOf(key) || "application/octet-stream" });
  };
  /**
   * Writes a key only if it does not exist yet (a conditional PUT with If-None-Match: *). Version files
   * are written this way, so a second Binder on the same prefix fails loudly instead of overwriting them.
   * Bun.S3Client cannot send that header, so this signs a short-lived URL and sends the PUT itself.
   */
  const putNew = async (key: string, f: NewFile) => {
    const type = typeOf(key) || "application/octet-stream";
    for (let attempt = 1; ; attempt++) {
      const url = (await client()).presign(full(key), { method: "PUT", expiresIn: 300 });
      const headers: Record<string, string> = { "if-none-match": "*", "content-type": type };
      let body: BodyInit;
      if ("data" in f) body = f.data as BodyInit;
      else {
        // Pulled a piece at a time. Given the file itself, Bun's fetch reads all of it into memory over
        // https (measured with Bun 1.4.2: 2 GB for a 1 GB file; 71 MB this way). S3 needs the length.
        const file = Bun.file(f.staged);
        headers["content-length"] = String(file.size);
        body = file.size ? chunks(0, file.size, (start, end) => file.slice(start, end).bytes()) : new Uint8Array();
      }
      const r = await fetch(url, { method: "PUT", body, headers });
      if (r.ok) return;
      const detail = (await r.text()).slice(0, 200);
      // 412: the object exists, so someone else wrote this version's file.
      if (r.status === 412)
        throw new Error(`${full(key)} already exists: another Binder is writing to this prefix. Run one Binder per prefix.`);
      // 409: S3 saw a concurrent operation on the key and asks to try again. The retry is the same
      // conditional PUT, so it can never overwrite anything.
      if (r.status === 409 && attempt < CONFLICT_ATTEMPTS) {
        await Bun.sleep(100 * 2 ** (attempt - 1));
        continue;
      }
      if (r.status === 409)
        throw new Error(`S3 answered 409 (a concurrent operation on ${full(key)}) ${CONFLICT_ATTEMPTS} times; the publish was not stored. ${detail}`);
      throw new Error(`S3 PUT ${full(key)} answered ${r.status}: ${detail}`);
    }
  };

  return {
    location: `s3://${cfg.bucket}/${cfg.prefix}`,
    maxRange: CHUNK,
    async read(key) {
      try {
        // The whole file, so a missing or failed read is known before any header is sent. Large files use `open`.
        return new Blob([await (await client()).file(full(key)).bytes()]);
      } catch (e) {
        if ((e as { code?: string }).code === "NoSuchKey") return null;
        throw e;
      }
    },
    async open(key, start, end) {
      if (end <= start) return this.read(key); // an empty file has no byte range to ask for
      const piece = async (from: number, to: number) => (await client()).file(full(key)).slice(from, to).bytes();
      try {
        // The first piece is read before any header is sent, so a missing file is still a 404.
        const first = (await piece(start, Math.min(start + CHUNK, end))) as Uint8Array<ArrayBuffer>;
        return end - start <= CHUNK ? first : chunks(start, end, async (from, to) => (from === start ? first : piece(from, to)));
      } catch (e) {
        if ((e as { code?: string }).code === "NoSuchKey") return null;
        throw e;
      }
    },
    async copyOut(key, path, size) {
      const body = await this.open(key, 0, size);
      if (!body) return false;
      const out = await open(path, "w");
      try {
        if (body instanceof ReadableStream) for await (const chunk of body) await out.writeFile(chunk);
        else await out.writeFile(body instanceof Blob ? await body.bytes() : body);
      } finally {
        await out.close();
      }
      return true;
    },
    write: put,
    async delete(key) {
      await (await client()).delete(full(key));
    },
    async addVersion(id, files, ledger) {
      // A number with objects but no database row belongs to an upload that never committed, or to a
      // version the database lost in a crash before Litestream copied it. Skip it, so those files stay.
      let n = ledger.next();
      while (await has(versionKey(id, n))) {
        console.warn(`storage: ${full(versionKey(id, n))} has objects but no version row; using the next number`);
        n++;
      }
      const done: string[] = [];
      for (let i = 0; i < files.length; i += UPLOADS_AT_ONCE) {
        // allSettled, not all: every upload of the batch has finished before any cleanup starts.
        const batch = await Promise.allSettled(
          files.slice(i, i + UPLOADS_AT_ONCE).map(async (f) => {
            const key = versionKey(id, n, f.path);
            await putNew(key, f);
            done.push(key);
          }),
        );
        const failed = batch.find((r) => r.status === "rejected");
        if (failed) {
          // Nothing points at these yet. Remove them, so the number stays free.
          await Promise.allSettled(done.map(async (k) => (await client()).delete(full(k))));
          throw failed.reason;
        }
      }
      ledger.commit(n);
      return n;
    },
    async check() {
      await (await client()).list({ prefix: full(""), maxKeys: 1 });
    },
  };
}
