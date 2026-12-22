import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { authenticator, readCookie, SESSION_COOKIE, type Principal } from "./auth";
import { loadConfig, type Config } from "./config";
import { loadSecret, signer } from "./content";
import { oidcClient } from "./oidc";
import { openDb, type Artifact, type ArtifactRow, type FileEntry, type Version } from "./db";
import { parseRange } from "./range";
import { openReplication, retry, type Replication } from "./replication";
import { openStorage, thumbKey, typeOf, versionKey, type NewFile, type Storage } from "./storage";
import { thumbnailer } from "./thumbs";
import { discard, receiveUpload, safePath, UploadError, type UploadedFile } from "./upload";
import { BUILD, VERSION } from "./version";
import { ZIP_MAX_ENTRIES, zipStream } from "./zip";

/** The most a JSON body may hold. Only a publish may be large, and it is streamed to disk. */
const MAX_JSON_BYTES = 1024 * 1024;
const PUBLIC_DIR = join(import.meta.dir, "..", "public");

// Opaque-origin sandbox for artifact documents: scripts run, but the page can
// never read Binder's origin, cookies, or storage. Same header on every content file.
const VIEW_CSP =
  "sandbox allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads";

// The agent skill, without its frontmatter. /llms.txt serves it so an agent given only
// Binder's URL can learn to publish. One source, so the two never drift apart.
const SKILL_BODY = readFileSync(join(import.meta.dir, "..", "skill", "binder", "SKILL.md"), "utf8")
  .replace(/^---\n[\s\S]*?\n---\n+/, "")
  .replace(/^# Binder\n+/, "");

const kebab = (s: unknown, fallback: string) =>
  String(s ?? "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\w\s-]/g, "")
    .trim()
    .replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-")
    .slice(0, 64) || fallback;

const text = (s: unknown, max: number) => (s == null ? "" : String(s).trim().slice(0, max));
const opt = (s: unknown, max: number) => text(s, max) || null;
const tagList = (t: unknown): string[] | null => {
  const raw = Array.isArray(t) ? t : typeof t === "string" ? t.split(",") : null;
  return raw && [...new Set(raw.map((x) => kebab(x, "")).filter(Boolean))].slice(0, 12);
};

function isoDate(s: unknown, fallback: string): string {
  if (!s) return fallback;
  // A bare date means that calendar day; noon UTC keeps it on the same day in every US/EU time zone.
  const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(String(s)) ? `${s}T12:00:00Z` : String(s));
  return Number.isNaN(d.getTime()) ? fallback : d.toISOString();
}

/** Files added, removed, or changed (by hash) from one version to the next. */
export function diffFiles(prev: FileEntry[] | undefined, next: FileEntry[]) {
  if (!prev) return { added: next.map((f) => f.path), removed: [], changed: [] };
  const before = new Map(prev.map((f) => [f.path, f.sha256]));
  const after = new Map(next.map((f) => [f.path, f.sha256]));
  return {
    added: next.filter((f) => !before.has(f.path)).map((f) => f.path),
    removed: prev.filter((f) => !after.has(f.path)).map((f) => f.path),
    changed: next.filter((f) => before.has(f.path) && before.get(f.path) !== f.sha256).map((f) => f.path),
  };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });

// The UI shell may only run its own scripts and frame Binder's own content.
// Artifact pages never run here: they load from /c/ in a sandboxed frame with an opaque origin.
const SHELL_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; " +
  "frame-src 'self'; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; " +
  "form-action 'self'; frame-ancestors 'none'";

/** Only http(s) links are kept, so a link in the details panel can never run script. */
function httpUrl(s: unknown): string | null | undefined {
  const t = text(s, 500);
  if (!t) return null;
  try {
    const u = new URL(t);
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : undefined;
  } catch {
    return undefined;
  }
}
const fail = (status: number, error: string) => json({ error }, status);

/** A JSON body of at most MAX_JSON_BYTES. Throws on a larger one before it fills memory. */
async function readJson(req: Request): Promise<Record<string, unknown>> {
  const parts: Uint8Array[] = [];
  let bytes = 0;
  if (req.body)
    for await (const chunk of req.body) {
      if ((bytes += chunk.length) > MAX_JSON_BYTES) throw new Error("body too large");
      parts.push(chunk);
    }
  return JSON.parse(Buffer.concat(parts).toString("utf8"));
}

/** Bun closes a connection that is quiet for this long. Seconds; 0 means never. */
type SetIdleTimeout = (seconds: number) => void;
const DEFAULT_IDLE = 10;
/** Bun's largest value: a slow client gets four minutes between bytes, not the default ten seconds. */
const SLOW_CLIENT = 255;

export function createApp(cfg: Config, opts: { now?: () => number; storage?: Storage; replication?: Replication | null } = {}) {
  const now = opts.now ?? Date.now;
  const iso = () => new Date(now()).toISOString();
  for (const d of ["versions", "trash"]) mkdirSync(join(cfg.dataDir, d), { recursive: true });
  // Staged uploads that never committed are not artifact data; clear them on start.
  rmSync(join(cfg.dataDir, "tmp"), { recursive: true, force: true });
  mkdirSync(join(cfg.dataDir, "tmp"), { recursive: true });
  const storage = opts.storage ?? openStorage(cfg.storage, cfg.dataDir);
  // With S3 storage, Litestream copies the database; a write is answered only once the copy is in S3.
  const replication =
    opts.replication !== undefined
      ? opts.replication
      : openReplication(cfg);
  const db = openDb(cfg.dataDir, { migrate: cfg.storage.kind === "local" });
  const sign = signer(cfg.secretKey ?? loadSecret(cfg.dataDir), now);
  const thumbs = thumbnailer({ db, storage, tmpDir: join(cfg.dataDir, "tmp"), signer: sign, chromium: cfg.chromium, hosts: cfg.previewHosts });
  let renderOrigin = "http://127.0.0.1"; // set by started()
  const hostSources = cfg.previewHosts.map((h) => `https://${h}`).join(" ");
  let renderSources = `${renderOrigin} ${hostSources}`;

  // Backfill previews that are missing (first boot, or Chromium added later).
  for (const a of db.list()) if (!a.thumb) thumbs.enqueue(a.id);

  const auth = authenticator(cfg, db, sign, now);
  const oidc = cfg.auth.mode === "oidc" ? oidcClient(cfg.auth, sign, now) : null;

  // DNS rebinding defense for none mode: a page on another site can point its own name at
  // 127.0.0.1, but its requests still carry that name in Host. Only Binder's own names pass.
  const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
  const publicHost = cfg.publicUrl ? new URL(cfg.publicUrl).hostname : null;
  const hostAllowed = (req: Request) => {
    try {
      const name = new URL(`http://${req.headers.get("host")}`).hostname;
      return LOOPBACK.has(name) || name === publicHost;
    } catch {
      return false;
    }
  };

  // Mutations need a custom header. A browser only sends one after a CORS
  // preflight, which Binder never approves, so artifact pages cannot write.
  const mutationAllowed = (req: Request) => req.headers.get("x-binder") === "1";

  const originOf = (req: Request) => cfg.publicUrl ?? new URL(req.url).origin;

  function view(a: Artifact, origin: string) {
    return {
      ...a,
      url: `${origin}/a/${a.id}`,
      content_url: `${origin}${sign.contentPath(a.id, a.version)}/${a.entry}`,
      raw_url: `${origin}/raw/${a.id}/${a.entry}`,
    };
  }

  function uniqueId(base: string): string {
    let id = base;
    for (let n = 2; db.row(id); n++) id = `${base}-${n}`;
    return id;
  }

  // Every write to an artifact row runs one at a time: publish, restore, edit, and remove. Publish
  // and restore read the row, await storage, then write the row back; an edit or removal in between
  // would be overwritten (a removed artifact could come back). The id, the version number, and the
  // stored files are also decided together, so two requests never claim the same number.
  let tail: Promise<unknown> = Promise.resolve();
  function serially<T>(fn: () => Promise<T>): Promise<T> {
    const run = tail.then(fn, fn);
    tail = run.catch(() => {});
    return run;
  }

  /** Stores `files` as the next version of `next.id` and records it. Call only inside `serially`. */
  async function commitVersion(
    files: NewFile[],
    next: Omit<ArtifactRow, "version">,
    v: Omit<Version, "version" | "artifact_id">,
  ): Promise<number> {
    const n = await storage.addVersion(next.id, files, {
      next: () => db.nextVersion(next.id),
      commit: (n, place) => db.commit(next, v, n, place),
    });
    // The version is recorded; an old preview that fails to delete is only stale until the next render.
    await storage.delete(thumbKey(next.id)).catch((e) => console.warn(`could not remove the old preview of ${next.id}:`, e));
    thumbs.enqueue(next.id);
    return n;
  }

  /** Runs `use` with a new scratch folder in the data folder, and removes the folder afterwards. */
  async function withScratch<T>(use: (dir: string) => Promise<T>): Promise<T> {
    const dir = join(cfg.dataDir, "tmp", crypto.randomUUID());
    try {
      return await use(dir);
    } finally {
      discard(dir);
    }
  }

  const publish = (req: Request, who: Principal, idle: SetIdleTimeout): Promise<Response> =>
    withScratch(async (dir) => {
      idle(SLOW_CLIENT);
      try {
        const { meta, files } = await receiveUpload(req, dir, cfg.maxUploadBytes);
        idle(0); // the upload is here; storing it in S3 may take longer than any timeout
        return await store(req, who, meta, files);
      } catch (e) {
        if (e instanceof UploadError) return fail(e.status, e.message);
        throw e;
      }
    });

  async function store(req: Request, who: Principal, rawMeta: string | null, files: UploadedFile[]): Promise<Response> {
    let meta: Record<string, unknown> = {};
    if (rawMeta?.trim()) {
      try {
        meta = JSON.parse(rawMeta);
      } catch {
        return fail(400, "'meta' is not valid JSON");
      }
      if (!meta || typeof meta !== "object" || Array.isArray(meta)) return fail(400, "'meta' must be a JSON object");
    }
    if (!files.length) return fail(400, "at least one 'file' part is required");

    // A lone HTML upload becomes index.html, so every page has a predictable entry.
    if (files.length === 1 && /\.html?$/i.test(files[0]!.path)) files[0]!.path = "index.html";
    const paths = files.map((f) => f.path);
    const requested = meta.entry ? safePath(String(meta.entry)) : null;
    const entry =
      (requested && paths.includes(requested) && requested) ||
      paths.find((p) => p === "index.html") ||
      paths.find((p) => /\.html?$/i.test(p)) ||
      paths.find((p) => typeOf(p).startsWith("video/")) ||
      paths[0]!;
    const entries: FileEntry[] = files.map((f) => ({ path: f.path, size: f.size, type: typeOf(f.path), sha256: f.sha256 }));
    const bytes = files.reduce((n, f) => n + f.size, 0);

    const source = meta.source_url === undefined ? null : httpUrl(meta.source_url);
    if (source === undefined) return fail(400, "'source_url' must be an http or https URL");
    const title = text(meta.title, 200) || entry;
    const wanted = meta.id ? kebab(meta.id, "") : "";
    return serially(async () => {
      const existing = wanted ? db.row(wanted) : null;
      const id = existing ? existing.id : uniqueId(wanted || kebab(title, "artifact"));
      const t = iso();
      const next: Omit<ArtifactRow, "version"> = {
        id,
        title,
        summary: text(meta.summary, 600) || existing?.summary || "",
        project: kebab(meta.project ?? existing?.project, "general"),
        domain: kebab(meta.domain ?? existing?.domain, "general"),
        kind: kebab(meta.kind ?? existing?.kind, "other"),
        tags: tagList(meta.tags) ?? existing?.tags ?? [],
        source_url: source ?? existing?.source_url ?? null,
        published_at: isoDate(meta.published_at, existing?.published_at ?? t),
        created_at: existing?.created_at ?? t,
        updated_at: t,
        thumb: false,
        deleted_at: null, // publishing a removed id brings it back
      };
      await commitVersion(files, next, {
        title,
        entry,
        files: entries,
        bytes,
        note: text(meta.note, 300),
        published_by: who.name,
        agent: opt(meta.agent, 80),
        host: opt(meta.host, 80),
        created_at: t,
      });
      const a = db.get(id)!;
      return json({ ...view(a, originOf(req)), updated: Boolean(existing) }, existing ? 200 : 201);
    });
  }

  function restore(id: string, n: number, who: Principal, req: Request, idle: SetIdleTimeout): Promise<Response> {
    idle(0); // copying a large version may take longer than any timeout
    return serially(() => withScratch(async (dir) => {
      const row = db.row(id);
      const old = db.version(id, n);
      if (!row || row.deleted_at || !old) return fail(404, "not found");
      const files: NewFile[] = [];
      mkdirSync(dir, { recursive: true });
      for (const f of old.files) {
        const staged = join(dir, String(files.length));
        if (!(await storage.copyOut(versionKey(id, n, f.path), staged, f.size)))
          return fail(500, `version ${n} of ${id} is missing ${f.path} in storage`);
        files.push({ path: f.path, staged });
      }
      const t = iso();
      const { version: _, ...rest } = row;
      await commitVersion(files, { ...rest, title: old.title, updated_at: t, thumb: false }, {
        ...old,
        note: `Restored version ${n}`,
        published_by: who.name,
        created_at: t,
      });
      return json(view(db.get(id)!, originOf(req)));
    }));
  }

  function history(id: string, req: Request): Response {
    if (!db.get(id)) return fail(404, "not found");
    const origin = originOf(req);
    const vs = db.versions(id); // newest first
    return json({
      versions: vs.map((v, i) => ({
        ...v,
        content_url: `${origin}${sign.contentPath(id, v.version)}/${v.entry}`,
        changes: diffFiles(vs[i + 1]?.files, v.files),
      })),
    });
  }

  async function patch(id: string, req: Request): Promise<Response> {
    if (!db.get(id)) return fail(404, "not found");
    let m: Record<string, unknown>;
    try {
      m = await readJson(req);
    } catch {
      return fail(400, "expected a JSON body");
    }
    return serially(async () => edit(id, m, req));
  }

  function edit(id: string, m: Record<string, unknown>, req: Request): Response {
    const row = db.row(id);
    if (!row || row.deleted_at) return fail(404, "not found");
    if (m.title !== undefined) row.title = text(m.title, 200) || row.title;
    if (m.summary !== undefined) row.summary = text(m.summary, 600);
    if (m.project !== undefined) row.project = kebab(m.project, "general");
    if (m.domain !== undefined) row.domain = kebab(m.domain, "general");
    if (m.kind !== undefined) row.kind = kebab(m.kind, "other");
    const tags = tagList(m.tags);
    if (tags) row.tags = tags;
    if (m.source_url !== undefined) {
      const source = httpUrl(m.source_url);
      if (source === undefined) return fail(400, "'source_url' must be an http or https URL");
      row.source_url = source;
    }
    if (m.published_at !== undefined) row.published_at = isoDate(m.published_at, row.published_at);
    row.updated_at = iso();
    db.saveArtifact(row);
    return json(view(db.get(id)!, originOf(req)));
  }

  function remove(id: string): Promise<Response> {
    return serially(async () => {
      if (!db.get(id)) return fail(404, "not found");
      // A soft delete: every version stays on disk, and publishing the id again restores it.
      db.softDelete(id, iso());
      return json({ deleted: id });
    });
  }

  /**
   * A stored file, or the one byte range the request asks for. Null when it is missing. Both storage
   * backends answer the same way, and neither holds a large file in memory.
   */
  async function sendFile(req: Request, key: string, size: number, headers: Record<string, string>, maxRange = Infinity): Promise<Response | null> {
    // If-Range needs no check: a version's files never change, so any range is a range of the same file.
    const range = parseRange(req.headers.get("range"), size);
    if (range === "unsatisfiable")
      return new Response(null, { status: 416, headers: { ...headers, "accept-ranges": "bytes", "content-range": `bytes */${size}` } });
    // A server may answer with less than the range asked for; a player then asks for the rest (RFC 9110, 15.3.7).
    if (range) range.end = Math.min(range.end, range.start + maxRange);
    const body = await storage.open(key, range?.start ?? 0, range?.end ?? size);
    if (!body) return null;
    return new Response(body, {
      status: range ? 206 : 200,
      headers: {
        ...headers,
        "accept-ranges": "bytes",
        ...(range ? { "content-range": `bytes ${range.start}-${range.end - 1}/${size}` } : {}),
      },
    });
  }

  /**
   * One version as a file to keep: the file itself when the version has one file, otherwise a zip
   * with a top folder. It is an attachment with a sandbox CSP, so a browser saves it and never runs it here.
   */
  async function download(req: Request, id: string, n: number | null, idle: SetIdleTimeout): Promise<Response> {
    idle(SLOW_CLIENT); // a large file in a zip is checksummed before its first byte is sent
    const row = db.row(id);
    const v = row && !row.deleted_at ? db.version(id, n ?? row.version) : null;
    if (!v) return fail(404, "not found");
    const name = `${id}-v${v.version}`;
    const headers = (filename: string, type: string) => ({
      "content-type": type,
      "content-disposition": `attachment; filename="${filename}"`,
      "content-security-policy": "sandbox",
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-store",
    });
    if (v.files.length === 1) {
      const f = v.files[0]!;
      // The id is [\w-]+; keep the extension only when it is plain ASCII, so the header stays well-formed.
      const ext = f.path.match(/\.[A-Za-z0-9]{1,10}$/)?.[0] ?? "";
      const res = await sendFile(req, versionKey(id, v.version, f.path), f.size, headers(`${name}${ext}`, f.type || "application/octet-stream"));
      return res ?? fail(404, "not found");
    }
    if (v.files.length > ZIP_MAX_ENTRIES) return fail(422, `this version has more than ${ZIP_MAX_ENTRIES} files, too many for a zip`);
    const entries = v.files.map((f) => ({ path: `${name}/${f.path}`, size: f.size, read: (start: number, end: number) => readBytes(versionKey(id, v.version, f.path), start, end) }));
    return new Response(zipStream(entries, new Date(v.created_at)), { headers: headers(`${name}.zip`, "application/zip") });
  }

  /** How to publish here, for agents (https://llmstxt.org). Public: it says nothing the repo does not. */
  function llmsTxt(req: Request): Response {
    const origin = originOf(req);
    const token = "send `Authorization: Bearer <token>` with every API request. Ask your user for one; never guess or create one.";
    const access =
      cfg.auth.mode === "none"
        ? "This instance has authentication off. No token is needed."
        : cfg.auth.mode === "header"
          ? `This instance trusts a sign-in proxy (such as Tailscale). If you reach it through that proxy as an allowed user, no token is needed. Otherwise ${token}`
          : `This instance needs a token: ${token}`;
    const body = `# Binder\n\n> A self-hosted library of agent-built pages, at ${origin}. ${access}\n\nSet \`BINDER_URL=${origin}\` and follow the steps below.\n\n${SKILL_BODY}`;
    return new Response(body, { headers: { "content-type": "text/markdown; charset=utf-8", "cache-control": "no-cache", "x-content-type-options": "nosniff" } });
  }

  async function readBytes(key: string, start: number, end: number): Promise<Uint8Array> {
    const body = await storage.open(key, start, end);
    if (!body) throw new Error(`storage is missing ${key}`);
    return new Response(body).bytes();
  }

  /** Serves one file of one version. The token in the path is the only credential. */
  async function content(req: Request, id: string, n: number, tok: string, rest: string): Promise<Response> {
    const mode = sign.verify(id, n, tok);
    if (!mode) return new Response("link expired or invalid; reopen it from Binder", { status: 403 });
    const v = db.version(id, n);
    if (!v || db.row(id)?.deleted_at) return new Response("not found", { status: 404 });
    const path = safePath(rest || v.entry);
    const file = v.files.find((f) => f.path === path);
    if (!path || !file) return new Response("not found", { status: 404 });
    const res = await sendFile(req, versionKey(id, n, path), file.size, {
      "content-type": typeOf(path),
      // Render mode also limits every fetch to Binder and a few public CDNs, so a preview
      // cannot capture a private http or https service. Frames may only come from Binder.
      "content-security-policy":
        mode === "render"
          ? `sandbox allow-scripts; default-src ${renderSources} data: blob: 'unsafe-inline' 'unsafe-eval'; ` +
            // No frames, objects, or workers: a nested document (even another artifact's
            // view-mode URL on Binder's own origin) would not carry this policy.
            `frame-src 'none'; object-src 'none'; worker-src 'none'`
          : VIEW_CSP,
      "x-content-type-options": "nosniff",
      "cache-control": "private, max-age=3600", // a version never changes; the URL rotates hourly
      "referrer-policy": "no-referrer",
    }, storage.maxRange);
    return res ?? new Response("not found", { status: 404 });
  }

  /** The page Chromium screenshots for previews. Frames are limited to Binder's own content path. */
  function renderWrapper(id: string, n: number, tok: string): Response {
    if (sign.verify(id, n, tok) !== "render") return new Response("forbidden", { status: 403 });
    const v = db.version(id, n);
    if (!v) return new Response("not found", { status: 404 });
    const prefix = `/c/${id}/${n}/${tok}/`;
    // The entry is a publisher-chosen file name; encode each segment so it stays inside the attribute.
    const src = prefix + v.entry.split("/").map(encodeURIComponent).join("/");
    return new Response(
      `<!doctype html><style>html,body,iframe{margin:0;border:0;width:100%;height:100%;display:block}</style>` +
        `<iframe sandbox="allow-scripts" src="${src}"></iframe>`,
      {
        headers: {
          "content-type": "text/html; charset=utf-8",
          // Pinned to this render grant, so the frame cannot navigate itself to any other /c/ URL.
          "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; frame-src ${renderOrigin}${prefix}`,
          "referrer-policy": "no-referrer",
        },
      },
    );
  }
  async function staticFile(path: string): Promise<Response> {
    const p = safePath(path);
    const file = p ? Bun.file(join(PUBLIC_DIR, p)) : null;
    if (!file || !(await file.exists())) return new Response("not found", { status: 404 });
    const headers: Record<string, string> = { "cache-control": "no-cache" };
    if (p!.endsWith(".html")) headers["content-security-policy"] = SHELL_CSP;
    return new Response(file, { headers });
  }

  const secureCookie = (req: Request) =>
    originOf(req).startsWith("https:") || req.headers.get("x-forwarded-proto") === "https";

  /** Trades a token for a browser session cookie. The cookie never reaches artifact pages (SameSite=Strict). */
  async function signIn(req: Request): Promise<Response> {
    let body: { token?: unknown };
    try {
      body = await readJson(req);
    } catch {
      return fail(400, "expected a JSON body with a 'token' field");
    }
    const t = typeof body.token === "string" ? auth.checkToken(body.token.trim()) : null;
    if (!t) return fail(401, "invalid or revoked token");
    const { value, maxAge } = auth.sessionValue(t);
    return json({ name: t.name, scope: t.scope, via: "session" }, 200, { "set-cookie": sessionCookie(req, value, maxAge) });
  }
  const signOut = (req: Request) => json({ signed_out: true }, 200, { "set-cookie": sessionCookie(req, "", 0) });
  const sessionCookie = (req: Request, value: string, maxAge: number) =>
    `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secureCookie(req) ? "; Secure" : ""}`;

  /** /auth/login and /auth/callback, in oidc mode only. A failed sign-in lands on the sign-in screen with a reason code. */
  async function sso(req: Request, path: string, url: URL): Promise<Response> {
    if (!oidc) return new Response("not found", { status: 404 });
    const go = (location: string, ...cookies: string[]) => {
      const headers = new Headers({ location, "cache-control": "no-store", "referrer-policy": "no-referrer" });
      for (const c of cookies) headers.append("set-cookie", c);
      return new Response(null, { status: 302, headers });
    };
    if (path === "/auth/login") {
      try {
        const { location, setCookie } = await oidc.login(url.searchParams.get("next"));
        return go(location, setCookie);
      } catch (e) {
        console.warn(`sign-in could not start: ${(e as Error).message}`);
        return go("/?signin=failed");
      }
    }
    const r = await oidc.callback(url.searchParams, (name) => readCookie(req, name));
    const clear = r.clear ? [r.clear] : [];
    if (!r.ok) {
      console.warn(`sign-in refused (${r.reason}): ${r.detail}`);
      return go(`/?signin=${r.reason}`, ...clear);
    }
    const { value, maxAge } = auth.oidcSessionValue(r.user);
    return go(r.next, ...clear, sessionCookie(req, value, maxAge));
  }

  /**
   * A successful write is answered only once it is durable: with S3 storage, the database copy must be
   * in S3 first. Otherwise a task stop right after a 201 could lose the write (see src/replication.ts).
   */
  async function durable(res: Response): Promise<Response> {
    if (!replication || res.status >= 400) return res;
    try {
      await replication.flush();
      return res;
    } catch (e) {
      console.error(`write not confirmed in S3: ${(e as Error).message}`);
      return fail(503, `the change is saved on this server, but copying it to S3 failed, so it may be lost if the server stops: ${(e as Error).message}`);
    }
  }

  async function healthz(): Promise<Response> {
    if (!replication) return json({ ok: true, version: VERSION, build: BUILD });
    const h = await replication.health();
    return json({ ok: h.ok, version: VERSION, build: BUILD, replication: h.detail }, h.ok ? 200 : 503);
  }

  async function fetch(req: Request, server?: { requestIP(r: Request): { address: string } | null; timeout?(r: Request, seconds: number): void }): Promise<Response> {
    const url = new URL(req.url);
    let path: string;
    try {
      path = decodeURIComponent(url.pathname);
    } catch {
      return fail(400, "bad url");
    }
    const method = req.method;
    let m: RegExpMatchArray | null;

    if (path === "/healthz") return healthz();
    if (cfg.auth.mode === "none" && !hostAllowed(req))
      return fail(421, `BINDER_AUTH=none answers only on localhost. Open Binder at http://localhost, or set BINDER_PUBLIC_URL to the URL you use.`);
    if (path === "/llms.txt") return llmsTxt(req);
    if (method === "GET" || method === "HEAD") {
      if (path === "/auth/login" || path === "/auth/callback") return sso(req, path, url);
      // The UI shell is public. It holds no data, so a signed-out browser can show the sign-in screen.
      if (path === "/" || path.startsWith("/a/")) return staticFile("index.html");
      if (!/^\/(api|raw|thumb|c|render)\//.test(path)) return staticFile(path.slice(1));
      if ((m = path.match(/^\/c\/([\w-]+)\/(\d+)\/([\w.-]+)\/?(.*)$/))) return content(req, m[1]!, Number(m[2]), m[3]!, m[4]!);
      if ((m = path.match(/^\/render\/([\w-]+)\/(\d+)\/([\w.-]+)$/))) return renderWrapper(m[1]!, Number(m[2]), m[3]!);
    }

    const isWrite = method !== "GET" && method !== "HEAD";
    if (isWrite && !mutationAllowed(req)) return fail(403, "mutations need the header 'X-Binder: 1'");
    if (path === "/api/session" && method === "POST") return signIn(req);
    if (path === "/api/session" && method === "DELETE") return signOut(req);

    const result = auth.identify(req, server?.requestIP(req)?.address ?? null);
    if (!result.ok && path === "/api/session" && method === "GET") {
      // Tells a signed-out UI which sign-in to offer.
      const how = cfg.auth.mode === "oidc" ? { auth: "oidc", label: cfg.auth.label } : { auth: cfg.auth.mode };
      return json({ error: result.error, ...how }, result.status);
    }
    if (!result.ok) return fail(result.status, result.error);
    const who = result.who;
    if (path === "/api/session" && method === "GET") return json(who);
    if (isWrite && who.scope !== "write") return fail(403, "this identity can read but not write");
    // Decided here, after the router decoded the path and the caller may write: every write that reaches a
    // handler waits for the copy, whatever spelling of the URL reached it.
    const idle: SetIdleTimeout = (seconds) => server?.timeout?.(req, seconds);
    const res = await authorized(req, path, method, who, idle);
    if (!isWrite) return res;
    const answer = await durable(res);
    idle(DEFAULT_IDLE); // the timeout belongs to the connection, which may stay open after a publish
    return answer;
  }

  /** Routes for an identified caller. Writes here are made durable by the caller, `fetch`. */
  async function authorized(req: Request, path: string, method: string, who: Principal, idle: SetIdleTimeout): Promise<Response> {
    let m: RegExpMatchArray | null;
    if (path === "/api/artifacts") {
      if (method === "GET") return json({ artifacts: db.list().map((a) => view(a, originOf(req))) });
      if (method === "POST") return publish(req, who, idle);
    }
    if ((m = path.match(/^\/api\/artifacts\/([\w-]+)$/))) {
      const id = m[1]!;
      if (method === "GET") {
        const a = db.get(id);
        return a ? json(view(a, originOf(req))) : fail(404, "not found");
      }
      if (method === "PATCH") return patch(id, req);
      if (method === "DELETE") return remove(id);
    }
    if ((m = path.match(/^\/api\/artifacts\/([\w-]+)\/versions$/)) && method === "GET") return history(m[1]!, req);
    if ((m = path.match(/^\/api\/artifacts\/([\w-]+)(?:\/versions\/(\d+))?\/download$/)) && method === "GET")
      return download(req, m[1]!, m[2] ? Number(m[2]) : null, idle);
    if ((m = path.match(/^\/api\/artifacts\/([\w-]+)\/versions\/(\d+)\/restore$/)) && method === "POST")
      return restore(m[1]!, Number(m[2]), who, req, idle);
    if ((m = path.match(/^\/api\/artifacts\/([\w-]+)\/thumbnail$/)) && method === "POST") {
      if (!db.get(m[1]!)) return fail(404, "not found");
      await storage.delete(thumbKey(m[1]!));
      db.setThumb(m[1]!, false);
      thumbs.enqueue(m[1]!);
      return json({ queued: m[1] }, 202);
    }
    // Old links: send the caller to the signed URL of the current version.
    if ((m = path.match(/^\/raw\/([\w-]+)\/?(.*)$/))) {
      const a = db.get(m[1]!);
      if (!a) return new Response("not found", { status: 404 });
      const rest = safePath(m[2] || a.entry) ?? a.entry;
      return new Response(null, {
        status: 302,
        headers: { location: `${sign.contentPath(a.id, a.version)}/${rest}`, "cache-control": "no-store" },
      });
    }
    if ((m = path.match(/^\/thumb\/([\w-]+)\.png$/))) {
      const f = await storage.read(thumbKey(m[1]!));
      return f
        ? new Response(f, { headers: { "content-type": "image/png", "cache-control": "private, max-age=31536000, immutable" } })
        : new Response("not found", { status: 404 });
    }
    if (path.startsWith("/api/")) return fail(404, "no such route");
    return method === "GET" ? new Response("not found", { status: 404 }) : fail(405, "method not allowed");
  }

  /** Call once the server listens, with an http origin on loopback that Chromium can reach. */
  function started(loopbackOrigin: string) {
    renderOrigin = loopbackOrigin;
    renderSources = `${renderOrigin} ${hostSources}`;
    thumbs.start(loopbackOrigin);
  }

  return { fetch, started, db, thumbs, storage, replication };
}

if (import.meta.main) {
  let cfg: Config;
  let app: ReturnType<typeof createApp>;
  try {
    cfg = loadConfig();
    app = createApp(cfg);
    // Fail now, not on the first publish, when S3 cannot be reached with these settings.
    await app.storage.check();
    // Litestream starts its control socket next to Binder. Wait for it, and for the database to be in S3
    // (this also makes Litestream pick up a new, empty database at once instead of on its first tick).
    if (app.replication) await retry(() => app.replication!.flush(), 30_000);
  } catch (e) {
    console.error(`binder: cannot start: ${(e as Error).message}`);
    process.exit(1);
  }
  if (cfg.auth.mode === "none")
    console.warn("BINDER_AUTH=none: anyone who can reach Binder can read and publish. Use it only on your own machine.");
  if (cfg.auth.mode === "oidc" && cfg.auth.allowHttp)
    console.warn("BINDER_OIDC_ALLOW_HTTP=true: sign-in may use plain http. Use it only on an isolated test network.");
  if (cfg.auth.mode === "token" && !app.db.tokens.list().some((t) => !t.revoked_at))
    console.log("No tokens yet. Create one with: binder token create --name <you>   (in Docker: docker compose exec binder binder token create --name <you>)");
  const server = Bun.serve({
    port: cfg.port,
    hostname: cfg.host,
    // Binder enforces its own limits as a body arrives (receiveUpload, readJson), with a clear message.
    maxRequestBodySize: Number.MAX_SAFE_INTEGER,
    fetch: app.fetch,
    error(e) {
      console.error(e);
      return new Response("internal error", { status: 500 });
    },
  });
  const loopback = ["0.0.0.0", "::", "127.0.0.1", "localhost"].includes(cfg.host) ? "127.0.0.1" : cfg.host;
  app.started(`http://${loopback}:${server.port}`);
  console.log(`binder ${VERSION}${BUILD ? ` (${BUILD})` : ""} on http://${server.hostname}:${server.port} (data ${cfg.dataDir}, files ${app.storage.location}, previews ${app.thumbs.available ? "on" : "off"})`);
}
