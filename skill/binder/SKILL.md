---
name: binder
description: Publish a canvas artifact (an interactive HTML explainer, diagram, dashboard, quiz, report, design gallery, or any other page an agent built) or a video (such as a screen recording) to a Binder library. Use only when the user explicitly asks to put something in the binder, for example "put it in the binder", "add this to the binder", or "binder it".
---

# Binder

Binder is a self-hosted library of agent-built pages and videos. It files each one by project, kind, and date, keeps every version, serves pages in a sandbox, and plays videos. This skill publishes to the Binder at `$BINDER_URL`.

## Setup (once per machine)

The person who runs the Binder gives you two values. Keep them in the environment, not in files you commit:

- `BINDER_URL`: the Binder address, such as `https://binder.example.com`.
- `BINDER_TOKEN`: a token made with `binder token create --name <agent-name>`. Tokens work whatever sign-in the Binder uses for people, including single sign-on. Leave it unset only when Binder sits behind a proxy that identifies you, such as Tailscale, or runs on your own machine with sign-in off.

Never print the token, paste it into an artifact, or pass it on a command line that is logged.

## Rules

- Publish only when the user explicitly asks to put the artifact in the binder. Building an artifact is not a request to publish it.
- Never put credentials, tokens, private keys, or data you may not share in an artifact.
- The artifact must work as static files. Binder serves it in a sandbox with an opaque origin: `localStorage` may throw, so wrap it in `try`/`catch`, and there is no host runtime. Scripts, styles, and fonts from public CDNs work.

## Steps

1. Finish the artifact as one self-contained HTML file, or as a folder with an `index.html` and relative links.
2. Write `meta.json`:

   ```json
   {
     "id": "queue-retries-explainer",
     "title": "How the Job Queue Retries",
     "summary": "One plain sentence that says what the page is.",
     "project": "acme-api",
     "kind": "explainer",
     "tags": ["queues", "reliability"],
     "note": "What changed in this version.",
     "agent": "<your model or harness>",
     "source_url": "https://github.com/acme/api/pull/123"
   }
   ```

   - `id`: a stable kebab-case slug. Publishing the same `id` again makes a new version; old versions stay readable. Leave it out only for a one-off.
   - `project`: the repository or product name in kebab case. Reuse an existing one when it fits (see "Look up projects").
   - `kind`: for example `explainer`, `whitepaper`, `diagram`, `dashboard`, `quiz`, `report`, `design`, `plan`, `prototype`, `deck`, `video`.
   - `note`: one line on what changed. It shows in the version history.
   - Optional: `domain`, `tags` (two to five), `source_url` (http or https only), `published_at` (a date), `host`, `entry` (the entry file of a folder).
3. Publish. One HTML file becomes `index.html`:

   ```sh
   curl -fsS "$BINDER_URL/api/artifacts" -H 'X-Binder: 1' \
     ${BINDER_TOKEN:+-H "Authorization: Bearer $BINDER_TOKEN"} \
     -F 'meta=<meta.json' -F 'file=@explainer.html'
   ```

   For a folder, send each file with its relative path as the filename:

   ```sh
   cd site && args=() && while IFS= read -r f; do args+=(-F "file=@${f#./};filename=${f#./}"); done < <(find . -type f) \
     && curl -fsS "$BINDER_URL/api/artifacts" -H 'X-Binder: 1' ${BINDER_TOKEN:+-H "Authorization: Bearer $BINDER_TOKEN"} \
        -F 'meta=<../meta.json' "${args[@]}"
   ```

   A video is one file too: `-F 'file=@demo.mp4'`. See "Videos".

4. Read `url` and `version` from the JSON response. Give the user the `url`.

## Videos

- Publish MP4 (H.264 video, AAC audio) or WebM. Binder does not convert videos, and other formats may not play in every browser. To convert one, such as a `.mov` screen recording:

  ```sh
  ffmpeg -i in.mov -c:v libx264 -crf 23 -pix_fmt yuv420p -c:a aac -movflags +faststart demo.mp4
  ```

  `+faststart` puts the index first, so playback starts at once.
- Set `kind` to `video`. For a video inside a page, send the page and the video as a folder and use `<video controls src="demo.mp4">`.
- Watch the recording before you publish it. Screens show things such as tokens, email addresses, and private tabs.

## Look up projects

```sh
curl -fsS "$BINDER_URL/api/artifacts" ${BINDER_TOKEN:+-H "Authorization: Bearer $BINDER_TOKEN"} \
  | python3 -c 'import json,sys; print(sorted({a["project"] for a in json.load(sys.stdin)["artifacts"]}))'
```

## Get the current files to update an artifact

```sh
curl -fsSOJ "$BINDER_URL/api/artifacts/<id>/download" ${BINDER_TOKEN:+-H "Authorization: Bearer $BINDER_TOKEN"}
```

This saves `<id>-v<n>.html` for a one-file artifact, or `<id>-v<n>.zip` with a top folder for several files. Add `/versions/<n>` before `/download` for an older version. Edit the files, then publish with the same `id`.

## If it fails

- `401`: no token, or the token is wrong or revoked. Ask the user for a new one.
- `403`: the token is read-only, the `X-Binder: 1` header is missing, or your proxy login is not on the Binder's allowlist.
- `421`: the Binder has sign-in off and answers only on `localhost`. Use the address the user gave you, such as `http://localhost:8480`.
- `400`: the response's `error` names the problem (bad `meta` JSON, no `file`, an unsafe path, or a `source_url` that is not http or https).
- `413`: the artifact is over this Binder's limit (1 GB unless its owner changed it). The `error` names the limit. Compress the video. If the answer is not JSON, a proxy in front of Binder refused it.
- `507`: the server's disk is full. Tell the user.
