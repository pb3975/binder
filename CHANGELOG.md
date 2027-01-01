# Changelog

All notable changes to Binder are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and Binder uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html). [docs/releasing.md](docs/releasing.md) says what each kind of version bump means for Binder.

## [Unreleased]

## [0.3.1] - 2027-01-01

### Fixed

- The first start no longer fails when `binder token create` runs at the same moment, as it can in the quick start. The token command or the server stopped with `table versions already exists` or `database is locked`. An upgrade from schema v1 is safe in the same way.
- The bare Bun steps in [docs/self-hosting.md](docs/self-hosting.md#bare-bun) create the token in the data folder that the server reads. Before, that token did not sign in.

## [0.3.0] - 2026-12-22

Binder now stores and plays videos.

### Upgrading from 0.2

- The upload limit is now 1 GB, up from 64 MB. Set `BINDER_MAX_UPLOAD_MB=64` to keep the old limit.
- A proxy in front of Binder may have its own upload limit. Raise it there too if large videos fail with `413`.
- Uploads are staged in the data folder, and Binder keeps every version. On a small volume, such as the 1 GB one in the Fly.io example, set `BINDER_MAX_UPLOAD_MB` lower.
- Copy `skill/binder/` to your agents again, so they know about video and the new limit. `/llms.txt` updates itself.
- The database schema does not change.

### Added

- Videos. Publish an MP4, WebM, or MOV file with the same request, and Binder plays it in the viewer, with seeking and full screen. Its card shows a frame and the length, in both images. Playback also works for a video inside a multi-file page. Binder does not convert videos; a file the browser cannot play offers a download. MP4 and WebM are the safe choices; MOV plays only in some browsers. With S3 storage, seeking works in Chromium and Firefox. GNOME Web cannot seek past the first 8 MB, and Safari is untested.
- `BINDER_MAX_UPLOAD_MB` sets the most one publish may hold.
- `/c/` and one-file downloads answer `Range` requests, on local and S3 storage.
- A landing page at <https://pb3975.github.io/binder/>, built from `site/` by `scripts/build-site.sh` and deployed by `.github/workflows/pages.yml` when its files change on `main`. It loads nothing from another origin. CI checks that its commands match `README.md` and that it works in Chrome at phone and desktop widths, in light and dark.
- `docs/images/library-dark.png`, the library in dark mode, from the same e2e run as `library.png`, and `docs/images/video.png` and `video-dark.png`, the player with a synthetic recording.

### Changed

- The upload limit is 1 GB by default. It was 64 MB.
- Uploads stream to disk instead of memory, and S3 storage reads and writes large files in pieces, so memory use no longer grows with file size.
- When a publish has no HTML file, a video in it becomes the entry before other files.

### Fixed

- The viewer no longer stays blank when you move to another page while one still loads.

## [0.2.0] - 2026-11-22

First public release. It adds single sign-on, S3 storage, and an AWS quick start.

### Upgrading from 0.1

- Back up the data folder first. The database moves to schema v2 on first start, and Binder 0.1 cannot read it back.
- Binder refuses to start with `ALLOWED_LOGINS`, `DEV_ALLOW_ANONYMOUS`, or `BINDER_DEV_ANONYMOUS`. Use `BINDER_AUTH_HEADER` with `BINDER_ALLOWED_USERS`, or `BINDER_AUTH=none`. See [docs/self-hosting.md](docs/self-hosting.md).
- A setting that belongs to another auth mode now stops startup instead of being ignored.

### Added

- Version history. Publishing the same `id` again makes a new version. The history shows who published each version, when, their note, and which files changed. Old versions open at their own URL, and restore copies one forward as a new version.
- Download any version: one file as itself, several files as a zip (`GET /api/artifacts/:id[/versions/:n]/download`).
- Named tokens with `read` or `write` scope, managed by the `binder token` CLI. Only a hash of each token is stored.
- Browser sign-in with a token. Binder sets a 30-day `HttpOnly`, `SameSite=Strict` session cookie.
- Header mode for Tailscale and other sign-in proxies (`BINDER_AUTH_HEADER`, `BINDER_ALLOWED_USERS`, `BINDER_TRUSTED_PROXIES`).
- The `slim` image (no Chromium) is the default. The `full` image renders previews.
- Docker Compose quick start, a Fly.io example, multi-arch images (amd64 and arm64), and a drop-in agent skill (`skill/binder/SKILL.md`).
- `/healthz` reports the version and build.
- `/llms.txt` serves the publish instructions to any agent, with the instance's URL and auth filled in.
- S3 storage for container hosts with no persistent disk, such as AWS Fargate (`BINDER_STORAGE=s3://<bucket>/<prefix>`). Version files and previews live in S3. The database stays local and Litestream copies it to S3, then restores it on the next start. Credentials come from the standard AWS variables or an ECS task role. See [docs/self-hosting.md](docs/self-hosting.md#storage).
- `BINDER_SECRET_KEY` sets the signing key from the environment instead of `secret.key`. S3 storage requires it.
- Both images include Litestream, built from an upstream commit with three fixes no release has yet: uncommitted frames replicated after a writer dies mid-commit (issue 1580), the sync target pinned before the upload, and snapshot WAL reads. About 55 MB.
- With S3 storage, every API write and `binder token` change is answered only after the database copy is in S3; a failed copy answers `503`, and `binder token create` prints no token. `/healthz` answers `503` when the oldest change S3 lacks is more than 60 seconds old, or when Litestream cannot be reached.
- With S3 storage, version files are created with a conditional PUT, so a second Binder on the same prefix fails loudly instead of overwriting them.
- `BINDER_AUTH` picks how people sign in: `token` (default), `none`, `oidc`, or `header`. Bearer tokens work in every mode, so agents publish the same way everywhere.
- Single sign-on with OpenID Connect (`BINDER_AUTH=oidc`): Keycloak, Okta, Entra ID, Google, Authentik, and others. Authorization code flow with PKCE, `state`, and `nonce`; Binder verifies the ID token itself, with one configured algorithm (`BINDER_OIDC_SIGNING_ALG`: RS256, PS256, or ES256). Allow people by email (`BINDER_ALLOWED_USERS`), group (`BINDER_ALLOWED_GROUPS`), or Google Workspace domain (`BINDER_OIDC_HOSTED_DOMAIN`, checked against the signed `hd` claim). SSO sessions last 8 hours. The issuer, its endpoints, and `BINDER_PUBLIC_URL` must be https except on loopback (`BINDER_OIDC_ALLOW_HTTP=true` is for test networks only). CI signs in through a real Keycloak.
- `BINDER_AUTH=none` for one person on a laptop. It answers only requests addressed to `localhost`, `127.0.0.1`, `[::1]`, or the host of `BINDER_PUBLIC_URL` (421 otherwise), against DNS rebinding.
- A signed-out `GET /api/session` says which sign-in is on (`auth`, and `label` in oidc mode).
- AWS quick start (`deploy/aws/`, [docs/aws.md](docs/aws.md)): one AWS CDK stack runs a private Binder on one ECS Fargate task (arm64) with S3 storage, an internal load balancer, and optional HTTPS and OIDC. Not yet deployed by CI.

### Changed

- `BINDER_AUTH_HEADER` with an explicit `BINDER_AUTH` other than `header` stops startup. With `BINDER_AUTH` unset, `BINDER_AUTH_HEADER` alone still means header mode.
- The `binder token` CLI ignores auth settings, so a broken one never stops an admin from making a token.
- Configuration that Binder would ignore now stops startup: a blank `BINDER_AUTH`, a setting that belongs to another auth mode (such as `BINDER_ALLOWED_GROUPS` with `BINDER_AUTH=none`, or `BINDER_TRUSTED_PROXIES` outside header mode), and a `BINDER_PUBLIC_URL` that is not an `http` or `https` origin. Hosting under a subpath is not supported.

- Artifact content is served from signed, expiring URLs (`/c/...`), because sandboxed pages send no cookies. `/raw/...` links redirect there.
- Previews render through a pinned wrapper with a CDN-only CSP and a network allowlist.
- The UI shell has a strict CSP. `source_url` must be `http` or `https`.
- Database schema v2. Binder 0.1 data upgrades on first start. Back up first: an older Binder cannot read the new schema.

### Removed

- `BINDER_DEV_ANONYMOUS`. Use `BINDER_AUTH=none`. Binder refuses to start when it sees the old name.

- `ALLOWED_LOGINS` and `DEV_ALLOW_ANONYMOUS`. Binder refuses to start when it sees them, so auth never changes silently. See [docs/self-hosting.md](docs/self-hosting.md).

### Security

- The preview wrapper (`/render`) encodes the entry file name, so a file name with quotes or tags cannot add markup to the page Chromium screenshots.

## [0.1.0] - 2026-11-14

Initial private version: one library of agent-built pages behind Tailscale, with previews, filters, and a publish API.

[Unreleased]: https://github.com/pb3975/binder/compare/v0.3.1...HEAD
[0.3.1]: https://github.com/pb3975/binder/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/pb3975/binder/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/pb3975/binder/releases/tag/v0.2.0
[0.1.0]: https://github.com/pb3975/binder
