/** Bytes `start` to `end`, not including `end`. */
export type Range = { start: number; end: number };

/**
 * One byte range from a Range header (RFC 9110, section 14). Video players use it to seek, and Safari
 * plays nothing without it. Returns null when the whole file should be sent (no header, several
 * ranges, or a form Binder does not know: a server may ignore those), and "unsatisfiable" for 416.
 */
export function parseRange(header: string | null, size: number): Range | "unsatisfiable" | null {
  const m = header?.match(/^bytes=(\d*)-(\d*)$/);
  if (!m || (!m[1] && !m[2])) return null;
  if (!m[1]) {
    const last = Number(m[2]);
    return last && size ? { start: Math.max(0, size - last), end: size } : "unsatisfiable";
  }
  const start = Number(m[1]);
  if (m[2] && Number(m[2]) < start) return null; // last before first: not a valid range
  if (start >= size) return "unsatisfiable";
  return { start, end: m[2] ? Math.min(Number(m[2]) + 1, size) : size };
}
