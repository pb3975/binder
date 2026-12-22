// Videos in the real UI, in Chromium: card preview, playback, seeking, an expired link, an unplayable file,
// and a video inside a sandboxed page. Run inside the container after ui.ts. Synthetic data only.
// Usage: BINDER_TOKEN=<write token> bun /e2e/video.ts
import { browser, shutdown } from "./cdp";

const B = process.env.BINDER_URL ?? "http://127.0.0.1:8480";
const SHOTS = process.env.SHOTS;
const headers = { authorization: `Bearer ${process.env.BINDER_TOKEN}`, "x-binder": "1" };
setTimeout(() => { console.log("FAIL video: watchdog: checks took over 2 minutes"); process.exit(1); }, 120_000).unref();
let failures = 0;
const check = (name: string, ok: boolean, detail: unknown = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} video: ${name}${ok ? "" : `: ${JSON.stringify(detail)}`}`);
  if (!ok) failures++;
};

const clip = Bun.file(`${import.meta.dir}/clip.mp4`); // 6 s, 640x360, fades in from black
async function publish(meta: object, files: [string, Blob][]) {
  const f = new FormData();
  f.set("meta", JSON.stringify({ project: "video-checks", kind: "video", ...meta }));
  for (const [name, data] of files) f.append("file", new File([data], name));
  const r = await fetch(`${B}/api/artifacts`, { method: "POST", headers, body: f });
  if (!r.ok) throw new Error(`publish: ${r.status} ${await r.text()}`);
  return (await r.json()) as { content_url: string };
}
const video = await publish({ id: "clip", title: "Checkout Walkthrough", summary: "A short screen recording.", note: "First take" }, [["clip.mp4", clip]]);
await publish({ id: "clip", title: "Checkout Walkthrough", note: "Second take" }, [["clip.mp4", clip]]);
await publish({ id: "broken-clip", title: "Not Really a Video" }, [["broken.mp4", new Blob(["not a video"])]]);
await publish({ id: "mixed", title: "Page, Then Video" }, [["index.html", new Blob(["<p>page</p>"])]]);
await publish({ id: "mixed", title: "Page, Then Video" }, [["clip.mp4", clip]]);
// A page that seeks its own video and tells the parent what happened.
await publish({ id: "page-with-video", title: "Page With a Video", kind: "explainer" }, [
  ["index.html", new Blob([`<!doctype html><video src="clip.mp4" muted></video><script>
    const v = document.querySelector("video");
    v.onloadedmetadata = () => { v.currentTime = 5; };
    v.onseeked = () => parent.postMessage({ at: v.currentTime, of: v.duration }, "*");
    v.onerror = () => parent.postMessage({ error: v.error.message }, "*");
  </script>`])],
  ["clip.mp4", clip],
]);

for (const [label, opts] of [["", {}], ["-dark", { dark: true }], ["-phone", { width: 390, height: 844 }]] as const) {
  const b = await browser(opts);
  const V = `document.querySelector("#v-video")`;
  try {
    await b.goto(`${B}/`);
    await b.waitFor(`!document.querySelector("#signin").hidden`);
    await b.evaluate(`document.querySelector("#signin-token").value = ${JSON.stringify(process.env.BINDER_TOKEN)}; document.querySelector("#signin-form").requestSubmit()`);
    await b.waitFor(`document.querySelector('[data-id="clip"]')`);
    await b.evaluate(`document.querySelector('[data-id="clip"]').scrollIntoView({ block: "center" })`);
    await b.waitFor(`document.querySelector('[data-id="clip"] .duration')`);
    const card = await b.evaluate<{ time: string; light: number }>(`(async () => {
      const card = document.querySelector('[data-id="clip"]'), img = card.querySelector("img");
      await img.decode();
      const c = document.createElement("canvas"); c.width = c.height = 8;
      const g = c.getContext("2d"); g.drawImage(img, 0, 0, 8, 8);
      return { time: card.querySelector(".duration").innerText.split("\\n").pop().replace("Video, ", ""), light: Math.max(...g.getImageData(0, 0, 8, 8).data.filter((_, i) => i % 4 < 3)) };
    })()`);
    check(`the card shows a real frame, not the black first one, and the length${label}`, card.time === "0:06" && card.light > 60, card);
    if (SHOTS) await b.screenshot(`${SHOTS}/video-card${label}.png`);

    await b.evaluate(`document.querySelector('[data-id="clip"]').click()`);
    await b.waitFor(`${V}.readyState >= 1`);
    const open = await b.evaluate<Record<string, unknown>>(`({ frame: document.querySelector("#v-frame").hidden, stage: !document.querySelector("#v-stage").hidden, focus: document.activeElement === ${V}, fits: document.documentElement.scrollWidth <= innerWidth, paused: ${V}.paused })`);
    check(`opening it shows the player, focused and not autoplaying${label}`, Object.values(open).every(Boolean), open);
    const played = await b.evaluate<{ at: number; error: string | null }>(`(async () => {
      const v = ${V}; v.muted = true;
      await new Promise((r) => { v.onseeked = r; v.currentTime = 3; });
      await v.play(); await new Promise((r) => setTimeout(r, 700)); v.pause();
      return { at: v.currentTime, error: v.error?.message ?? null };
    })()`);
    check(`it seeks and plays on from there${label}`, played.at > 3.2 && played.at < 5 && !played.error, played);
    if (SHOTS) await b.screenshot(`${SHOTS}/video-viewer${label}.png`);
    if (label) continue; // the rest does not depend on theme or width

    // The signed URL runs out in an open tab: Binder swaps in a new one and playback stays where it was.
    const before = await b.evaluate<number>(`${V}.currentTime`);
    await b.evaluate(`{ window.__now = Date.now; Date.now = () => __now() + 8.75 * 3600_000; ${V}.dataset.src = "/c/clip/2/1.old/clip.mp4"; document.dispatchEvent(new Event("visibilitychange")); }`);
    await b.waitFor(`${V}.dataset.src.includes("/c/clip/2/") && !${V}.dataset.src.includes(".old") && ${V}.readyState >= 1`);
    const after = await b.evaluate<number>(`Date.now = __now; ${V}.currentTime`);
    check("a refreshed link keeps the playback position", before > 3 && Math.abs(after - before) < 0.1, { before, after });


    // The same during playback of an old version, found by the player: the version, its bar, and playing all stay.
    if (await b.evaluate<boolean>(`document.querySelector("#v-panel").hidden`)) await b.evaluate(`document.querySelector("#v-info").click()`);
    await b.waitFor(`document.querySelectorAll("#v-history button").length === 2`);
    await b.evaluate(`document.querySelector('#v-history button[data-ver="1"]').click()`);
    await b.waitFor(`${V}.readyState >= 1`);
    await b.evaluate(`(async () => { const v = ${V}; v.muted = true; await new Promise((r) => { v.onseeked = r; v.currentTime = 2; }); await v.play();
      Date.now = () => __now() + 8.75 * 3600_000; v.dataset.src = "/c/clip/1/1.old/clip.mp4"; v.src = v.dataset.src; v.currentTime = 2; v.play().catch(() => {}); })()`);
    await b.waitFor(`${V}.dataset.src.includes("/c/clip/1/") && !${V}.dataset.src.includes(".old") && ${V}.readyState >= 2`);
    await Bun.sleep(400);
    const old = await b.evaluate<Record<string, unknown>>(`(Date.now = __now, { bar: document.querySelector("#v-version").innerText.includes("Viewing version 1 of 2"), playing: !${V}.paused, at: ${V}.currentTime })`);
    check("a link that runs out while an old version plays: same version, still playing", old.bar === true && old.playing === true && Number(old.at) >= 2, old);

    // The server stops answering: say so, and play on after a retry.
    await b.send("Network.enable");
    await b.send("Network.setBlockedURLs", { urls: ["*/c/clip/*"] });
    await b.evaluate(`{ const v = ${V}; v.pause(); v.src = v.dataset.src + "?again"; }`);
    await b.waitFor(`!document.querySelector("#v-novideo").hidden`);
    const outage = await b.evaluate<string>(`document.querySelector("#v-novideo").innerText`);
    check("an outage is not blamed on the format", outage.includes("stopped loading") && outage.includes("Try again") && !outage.includes("Download"), outage);
    if (SHOTS) await b.screenshot(`${SHOTS}/video-outage.png`);
    await b.send("Network.setBlockedURLs", { urls: [] });
    await b.evaluate(`document.querySelector("#v-novideo-retry").click()`);
    await b.waitFor(`document.querySelector("#v-novideo").hidden && !${V}.hidden && ${V}.readyState >= 1`);
    check("Try again plays it", true);

    const step = await b.evaluate<Record<string, boolean>>(`(() => {
      const button = ["#v-prev", "#v-next"].map((s) => document.querySelector(s)).find((x) => !x.disabled), was = location.pathname;
      button.click();
      return { moved: location.pathname !== was, clear: document.querySelector("#v-version").hidden };
    })()`);
    check("moving to another artifact clears the old-version bar", Boolean(step.moved && step.clear), step);
    await b.evaluate(`document.querySelector("#v-back").click()`);
    await b.waitFor(`document.querySelector("#viewer").hidden`);
    check("closing the viewer stops the download", await b.evaluate(`!${V}.hasAttribute("src") && ${V}.networkState === 0`));

    await b.evaluate(`document.querySelector('[data-id="broken-clip"]').click()`);
    await b.waitFor(`!document.querySelector("#v-novideo").hidden`);
    const dl = await b.evaluate<string>(`document.querySelector("#v-novideo-download").getAttribute("href")`);
    check("a file the browser cannot play says so and offers the download", dl === "/api/artifacts/broken-clip/versions/1/download", dl);
    check("its card keeps the generated cover", await b.evaluate(`!document.querySelector('[data-id="broken-clip"] img, [data-id="broken-clip"] .duration')`));
    await Bun.sleep(300); // the viewer fades in
    if (SHOTS) await b.screenshot(`${SHOTS}/video-unplayable.png`);

    await b.goto(`${B}/a/mixed`);
    await b.waitFor(`${V}.readyState >= 1`);
    if (await b.evaluate<boolean>(`document.querySelector("#v-panel").hidden`)) await b.evaluate(`document.querySelector("#v-info").click()`);
    await b.waitFor(`document.querySelectorAll("#v-history button").length === 2`);
    check("a video has no Refresh preview button", await b.evaluate(`!document.querySelector('[data-act="rethumb"]')`));
    if (SHOTS) await b.screenshot(`${SHOTS}/video-details.png`);
    await b.evaluate(`document.querySelector('#v-history button[data-ver="1"]').click()`);
    check("an older page version goes back to the sandboxed frame", await b.evaluate(`document.querySelector("#v-stage").hidden && !document.querySelector("#v-frame").hidden && document.querySelector("#v-frame").src.includes("/c/mixed/1/") && !${V}.hasAttribute("src")`));

    await b.evaluate(`window.__video = null; addEventListener("message", (e) => { window.__video = { ...e.data, origin: e.origin }; }); history.pushState({}, "", "/a/page-with-video"); dispatchEvent(new PopStateEvent("popstate"))`);
    await b.waitFor(`window.__video`);
    const inner = await b.evaluate<Record<string, unknown>>(`window.__video`);
    check("a video inside a sandboxed page loads and seeks, still in an opaque origin", Number(inner.at) === 5 && Math.round(Number(inner.of)) === 6 && inner.origin === "null", inner);
    check("the UI trips no CSP rule", (await b.evaluate<string[]>(`window.__csp`)).length === 0, await b.evaluate(`window.__csp`));

    // "Open in new tab" loads the file itself, under the CSP sandbox.
    await b.goto(video.content_url);
    await b.waitFor(`document.querySelector("video")?.readyState >= 1`);
    check("the video opens in its own tab, sandboxed", await b.evaluate(`self.origin === "null"`), await b.evaluate(`self.origin`));
  } finally {
    b.close();
  }
}
await shutdown();
if (failures) process.exit(1);
console.log("all video checks passed");
process.exit(0);
