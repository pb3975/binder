import { crc32, deflateRawSync } from "node:zlib";

/** The most entries a zip without ZIP64 can count (16-bit fields). */
export const ZIP_MAX_ENTRIES = 0xffff;

export type ZipEntry = { path: string; size: number; read: (start: number, end: number) => Promise<Uint8Array> };

/**
 * Files up to this size are deflated in memory. Larger ones are media in practice, which deflate does
 * not shrink, so they are stored as they are and streamed in pieces.
 */
export const ZIP_DEFLATE_MAX = 16 * 1024 * 1024;
const PIECE = 4 * 1024 * 1024;

/**
 * Streams a zip archive, so memory stays bounded whatever the files add up to. A file is
 * stored when deflate does not make it smaller. Binder caps a version below 4 GB (src/config.ts), so
 * offsets and sizes fit in 32 bits; callers must keep entries under ZIP_MAX_ENTRIES.
 * Format: PKWARE APPNOTE.TXT, sections 4.3 (structure) and 4.4 (fields).
 */
export function zipStream(entries: ZipEntry[], mtime: Date): ReadableStream<Uint8Array> {
  if (entries.length > ZIP_MAX_ENTRIES) throw new Error(`a zip holds at most ${ZIP_MAX_ENTRIES} files`);
  const parts = zipParts(entries, mtime);
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const { done, value } = await parts.next();
        if (done) controller.close();
        else controller.enqueue(value);
      },
    },
    { highWaterMark: 0 },
  );
}

async function* zipParts(entries: ZipEntry[], mtime: Date): AsyncGenerator<Uint8Array> {
  const { time, date } = dosTime(mtime);
  const central: Uint8Array[] = [];
  let offset = 0;

  for (const f of entries) {
    const large = f.size > ZIP_DEFLATE_MAX;
    let crc = 0;
    let body: Uint8Array | null = null;
    let store = true;
    if (large) {
      // The checksum goes in front of the data, so a large file is read twice: once for it, once to send.
      for await (const b of pieces(f)) crc = crc32(b, crc);
    } else {
      const data = await f.read(0, f.size);
      const deflated = deflateRawSync(data);
      store = deflated.length >= data.length;
      body = store ? data : deflated;
      crc = crc32(data);
    }
    const stored = body ? body.length : f.size;
    const name = new TextEncoder().encode(f.path);
    // Shared fields: version needed, flags (bit 11: UTF-8 names), method, time, date, crc, sizes.
    const common = (h: DataView, at: number) => {
      h.setUint16(at, 20, true);
      h.setUint16(at + 2, 0x0800, true);
      h.setUint16(at + 4, store ? 0 : 8, true);
      h.setUint16(at + 6, time, true);
      h.setUint16(at + 8, date, true);
      h.setUint32(at + 10, crc, true);
      h.setUint32(at + 14, stored, true);
      h.setUint32(at + 18, f.size, true);
      h.setUint16(at + 22, name.length, true);
    };

    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true);
    common(lh, 4);
    yield new Uint8Array(lh.buffer);
    yield name;
    if (body) yield new Uint8Array(body);
    else yield* pieces(f);

    const ch = new DataView(new ArrayBuffer(46 + name.length));
    ch.setUint32(0, 0x02014b50, true);
    ch.setUint16(4, 0x0314, true); // made by: Unix, spec 2.0
    common(ch, 6);
    ch.setUint32(38, 0o100644 << 16, true); // external attributes: a regular file, rw-r--r--
    ch.setUint32(42, offset, true);
    const c = new Uint8Array(ch.buffer);
    c.set(name, 46);
    central.push(c);

    offset += 30 + name.length + stored;
  }

  yield* central;
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, central.reduce((n, b) => n + b.length, 0), true);
  end.setUint32(16, offset, true);
  yield new Uint8Array(end.buffer);
}

async function* pieces(f: ZipEntry): AsyncGenerator<Uint8Array> {
  for (let at = 0; at < f.size; at += PIECE) yield await f.read(at, Math.min(at + PIECE, f.size));
}

/** MS-DOS date and time, in UTC so an archive does not depend on the server's time zone. */
function dosTime(d: Date) {
  const year = Math.max(1980, d.getUTCFullYear());
  return {
    time: (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | (d.getUTCSeconds() >> 1),
    date: ((year - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate(),
  };
}
