# Stillplay

Stillplay turns a photo card into a small AR screen. A creator uploads a
video (up to 3 minutes), chooses a still image or a video frame, and makes a
portrait or landscape card with a QR code. A viewer scans the QR, taps **Start
camera**, and points the phone at the photo. The video plays over the photo window and follows
the card as it moves.

Printing is optional for testing. The card PDF can be shown on a computer screen
and scanned from there. Paper gives the most reliable tracking.

## What is in the app

- **Studio** at `/`: one signed-in creator manages projects, uploads video,
  picks a frame or image, crops a 3:4 or 4:3 photo window, checks trackability,
  chooses a layout, publishes, and downloads print files.
- **Public AR page** at `/e/{slug}`: no sign-in, hidden from search engines,
  camera starts on a tap, video pauses when the card is lost and resumes when it
  is found, replay at the end, muted start with a **Tap for sound** button, and a
  **Watch video** fallback.
- **Demo** at `/e/demo`: a built-in short sample clip
  (`assets/videos/footsteps-sfx.mp4`, 21 seconds, transcoded to 1280 × 720) and
  sample target for testing the AR view and card alignment without Mux keys.
  The 3-minute video limit is unchanged; the demo clip is short only so tests
  are faster.

### Layouts and downloads

- **Together**: photo and QR in separate panels of one piece.
- **Front and back**: QR and caption on the front, photo and caption on the back.
- Portrait sizes: 4 × 6 in, 5 × 7 in, and A6 (3:4 photo window).
- Landscape sizes: 6 × 4 in, 7 × 5 in, and A6 landscape (4:3 photo window).
- Changing the card orientation clears the saved crop and tracking target.
- Simple paper/border themes: Cream, White, Ink, Forest, Blush.
- Downloads: separate still PNG (3:4 or 4:3), QR SVG, QR PNG, 300-DPI card PNGs,
  print PDF with bleed and crop marks, two-page front/back PDF, and a flip-alignment
  test sheet.
- Print at **100% / Actual size**. Do not use “Fit to page”. Print the QR at
  least 25 mm (about 1 inch) wide and keep its blank margin.

## Stack and key choices

- **Hosting: Vercel** for the first web version. `vercel.json` builds the Vite
  studio and AR pages into static files and sends `/api/*` (including
  `/api/auth/*`) to one Node function (`api/index.js`).
- **Database and files on Vercel: Postgres** (Neon). The `experiences` and
  `files` tables are created on the first request, and app queries use the Neon
  HTTP driver through `DATABASE_URL`. The source photo, target image, and
  tracking data live in the database. This keeps storage to one service.
- **Sign-in: Google with self-hosted Better Auth** (`better-auth` 1.7.30),
  limited to one email. Only the Google account whose verified email matches
  `OWNER_EMAIL` (without case) can sign in. Better Auth uses its own small `pg`
  pool on `DATABASE_URL`; its tables come from `migrations/0001_better_auth.sql`.
  The studio keys projects on the Better Auth `user.id`, stored in
  `experiences.owner_sub`. Viewers never sign in.
- **Local dev**: Cloudflare's Vite plugin with local D1 (`DB`) and R2
  (`FILES`). The Worker entry is `src/worker/index.ts`. The shared app code
  talks to small database and file-store interfaces, so local and hosted
  targets run the same routes.
- **AR**: the MIT `@8thwall/engine` version `0.1.0`, image tracking only. The
  engine is vendored in `public/xr/` with its `LICENSE` and `README.md`. World
  tracking is disabled. The adapter is in `src/ar/main.ts`.
- **Video**: Mux direct upload. The upload asks for basic quality (no encoding
  charge) with a 1080p resolution cap and one 720p static MP4 rendition. Mux
  keeps a 1080p source for stills and frame thumbnails, and a 720p MP4 for AR.
  Frame picking uses Mux thumbnails, or a frame captured in the browser for the
  sample clip. The 3-minute limit is checked in the browser and again on the
  server; overlong assets are deleted.
- **QR, tracking file, and print files**: QR codes, 3:4 or 4:3 crops, 480 × 640 or
  640 × 480 grayscale luminance images, and print files are made in the browser
  with
  `qrcode`, Canvas, and `pdf-lib`. The server assembles the 8th Wall target JSON
  and serves the luminance image.
- **No reference site**: no name, URL, copy, asset, or visual style from the
  inspiration site is used.

## Run locally

```sh
bun install
bun run dev
bun test
bun run typecheck
bun run build
```

Open the URL printed by Vite. Local dev uses the Cloudflare Vite plugin with
local D1 and R2, so no database setup is needed. On a loopback host with no
Postgres database wired, the app uses one clearly labelled local preview
identity. This fallback never applies on a hosted origin or when Postgres is
wired. When Postgres is wired (Vercel, or a local run with `DATABASE_URL`), the
app requires Google sign-in; if any sign-in setting is missing, the app reports
`setup` mode and refuses sign-in. The hosted app runs on Vercel with Neon; see
Deploy on Vercel.

### Environment variables for Vercel

Set these in **Vercel → Project → Settings → Environment Variables**. A local
copy of the names is in `.env.example`.

| Variable | Needed for | Notes |
| --- | --- | --- |
| `DATABASE_URL` | Studio and public pages | Pooled Postgres connection string (for example from Vercel Marketplace → Neon). The `experiences` and `files` tables are created automatically. Better Auth uses a `pg` pool (max 2) on this URL. |
| `DATABASE_URL_UNPOOLED` | Schema setup and owner move | Direct Postgres connection string. Use only to apply `migrations/0001_better_auth.sql` and to run `scripts/move-owner.mjs`. |
| `APP_ORIGIN` | Sign-in, QR links, and tracking files | The single source for every public URL the app emits, for example `https://stillplay.example`. Never a preview URL for final cards. |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Studio sign-in | Google OAuth Web client. Add `<APP_ORIGIN>/api/auth/callback/google` as an authorized redirect URI and the origin as an authorized JavaScript origin. |
| `BETTER_AUTH_SECRET` | Studio sign-in | Random secret of at least 32 bytes (for example `openssl rand -base64 32`). Changing it signs the owner out. Server-only: no `VITE_` prefix. |
| `OWNER_EMAIL` | Studio sign-in | The one Google email allowed to sign in. Compared without case. Server-only: no `VITE_` prefix. |
| `MUX_TOKEN_ID`, `MUX_TOKEN_SECRET` | Real video upload | Without them the studio still works with **Use demo clip**. |
| `MUX_WEBHOOK_SECRET` | Mux webhook | Set the Mux webhook URL to `https://<your-domain>/api/webhooks/mux`. |

### Deploy on Vercel

1. Push the project to a Git provider and import it at Vercel, or link it with
   the Vercel CLI. Keep the Vite preset. `vercel.json` already sets the build
   command (`bun run build`) and output folder (`dist/client`). Vercel installs
   with `bun install` because `bun.lock` is present. `api/index.js` is a
   generated bundle of `src/worker/vercel-entry.ts`; run `bun run build:api`
   after worker changes and commit the result. Vercel detects functions in
   `api/` before the build runs, so the bundle must be in the repository.
2. Add a Postgres database (Neon, from the Vercel Marketplace) and set
   `DATABASE_URL` (pooled) and `DATABASE_URL_UNPOOLED` (direct) for Production.
   Leave Preview env vars unset: preview URLs have no sign-in.
3. Apply the Better Auth migration once with the direct connection:

   ```sh
   psql -v ON_ERROR_STOP=1 "$DATABASE_URL_UNPOOLED" -f migrations/0001_better_auth.sql
   ```

   This only adds the `user`, `session`, `account`, and `verification` tables
   and their indexes. It does not touch `experiences` or `files`, so the current
   deployment keeps working while you prepare the new one.
4. Create a Google Cloud OAuth client of type **Web application**. Add
   `https://<your-domain>` as an authorized JavaScript origin and
   `https://<your-domain>/api/auth/callback/google` as an authorized redirect
   URI. Set `APP_ORIGIN` to the final origin. Set `GOOGLE_CLIENT_ID`,
   `GOOGLE_CLIENT_SECRET`, `BETTER_AUTH_SECRET`, and `OWNER_EMAIL`. If the OAuth
   consent screen is still in **Testing**, add the owner email as a test user,
   or publish the app.
5. Add the Mux variables and set the Mux webhook URL to
   `https://<your-domain>/api/webhooks/mux`.
6. Deploy. Open the studio and sign in once with Google as the owner. This
   creates the Better Auth user row and its id.
7. Move the existing project rows from the old sign-in id to the new user id
   (see below). Then check that the studio lists the projects and that the
   session shows the database and storage as ready. The new code ignores
   `FREEBUFF_CLIENT_ID`; remove it from Vercel if an old deployment still sets
   it. Make the final QR codes only after the final domain is set in
   `APP_ORIGIN`.

Without `DATABASE_URL`, the studio reports that setup is incomplete. Without Mux
keys, the demo clip, studio, and AR demo still work. Mux's free plan stores up
to 10 videos; it is paid after that.

### Owner-row move, rollback, and changing `OWNER_EMAIL`

Existing projects were stored with the old Freebuff `sub` in
`experiences.owner_sub`. The new code stores the Better Auth `user.id` in the
same column. After the owner signs in once, run the one-off move with the old
value and the direct connection:

```sh
OWNER_EMAIL=you@example.com \
OLD_OWNER_SUB=<old-freebuff-sub> \
DATABASE_URL_UNPOOLED="postgres://..." \
bun scripts/move-owner.mjs
```

The script reads the new user id from `"user"` by `OWNER_EMAIL`, requires
exactly one experience row with the old `owner_sub` (override with
`EXPECTED_OLD_ROWS` if needed), and updates only `owner_sub` in a transaction.
It does not change `updated_at`. A project created by the new owner before the
move is left alone and does not fail it. Running the script a second time
prints a clear “Nothing to move” message and changes nothing.

**What stays live:** the public AR routes (`/e/{slug}`,
`/api/public/experiences/{slug}`) never check `owner_sub`. Image files and Mux
assets are keyed by experience id, and slugs do not change. Published cards stay
live through the migration and the move. Only the studio project list is empty
between the first Google sign-in and the move.

**Rollback:** restore the previous deployment (Freebuff sign-in), and restore
its `FREEBUFF_CLIENT_ID` (and `FREEBUFF_ISSUER`, if it was used) in Vercel.
The new deployment ignores both variables. Then move the rows back with the
direct connection:

```sql
UPDATE experiences SET owner_sub = '<old-freebuff-sub>'
WHERE owner_sub = '<new-better-auth-user-id>';
```

This moves every row back, including rows created during the new window. Leave
`slug`, `files`, and Mux assets unchanged.

**Changing `OWNER_EMAIL`:** the allowlist is checked on every sign-in and on
every request (`/api/session` and every owner route), without case.

- If the same Google account changes its email, Google keeps the same `sub`.
  Update `OWNER_EMAIL`, then also update the stored email:
  `UPDATE "user" SET email = lower('<new-address>') WHERE id = '<user-id>';`
  Without that update the stored session email no longer matches `OWNER_EMAIL`
  and the studio refuses access.
- If you switch to a different Google account, set `OWNER_EMAIL` to the new
  address and sign in once. The new account gets a new `user.id`. Run the move
  again with `OLD_OWNER_SUB` set to the previous `user.id` (and `EXPECTED_OLD_ROWS`
  set to the number of projects to move), or run:
  `UPDATE experiences SET owner_sub = '<new-user-id>' WHERE owner_sub = '<old-user-id>';`

### Size limits

Images are resized in the browser and sent as a base64 JPEG. Vercel Functions
accept request bodies up to 4.5 MB by default, so the browser keeps the encoded
image under about 4.2 MB and the server rejects source images over 3 MB. Video
files go straight from the browser to Mux and do not pass through the function.

## Project map

- `api/index.js` — generated Vercel function bundle (`/api/*`), built from
  `src/worker/vercel-entry.ts`.
- `migrations/0001_better_auth.sql` — Better Auth core tables and indexes.
- `scripts/move-owner.mjs` — one-off owner-row move from the old sign-in id to
  the Better Auth user id.
- `src/worker/vercel-entry.ts` — Vercel function source.
- `vercel.json` — Vercel build settings, rewrites, and AR page headers.
- `src/client/main.tsx` — studio UI and project flow.
- `src/client/print.ts` — Canvas card rendering, QR exports, PDFs, test sheet.
- `src/client/style.css` — studio styles.
- `src/ar/main.ts` — public AR page and 8th Wall adapter.
- `src/ar/style.css` — AR page styles.
- `src/worker/app.ts` — API, public routes, webhook, asset serving.
- `src/worker/handler.ts` — app handler shared by the Worker and Vercel entries.
- `src/worker/auth.ts` — sign-in setup checks, local preview identity, the
  single-email owner gate, same-origin check, and session mode.
- `src/worker/betterauth.ts` — Better Auth engine for Google sign-in and the
  single-email gate.
- `src/worker/db.ts` — schema, D1 adapter, and row mapping.
- `src/worker/files.ts` — R2 file storage adapter.
- `src/worker/pg.ts` — Postgres database and file storage adapters.
- `src/worker/vercel.ts` — Vercel environment, Neon HTTP client, and the Better
  Auth `pg` pool.
- `src/worker/index.ts` — Worker entry used by local dev.
- `src/worker/mux.ts` — Mux upload, sync, deletion, and webhook verification.
- `src/shared/` — types, crop math, layout, QR, trackability, demo config.
- `public/xr/` — vendored MIT 8th Wall engine.
- `public/demo/` — demo target, luminance image, target JSON, and clip.
- `scripts/make-demo-assets.mjs` — regenerates the demo assets with `ffmpeg`.
- `tests/app.test.ts` — API, validation, QR decode, trackability, and target
  JSON tests on D1/R2.
- `tests/auth-gate.test.ts` — owner gate, setup modes, exact-origin writes, and
  auth-route caching and error redirects.
- `tests/auth.test.ts` — Better Auth Google callback flows (owner, wrong email,
  unverified email, second Google account with the same email, consent denial)
  and the owner-row move on PGlite.
- `tests/built-output.test.ts` — the built `api/index.js` invoked in the shape
  Vercel delivers for the `/api/(.*)` rewrite, plus a check that the built
  client and server output show Google sign-in and contain no Freebuff sign-in
  references.
- `tests/postgres.test.ts` — the Vercel/Postgres path and migration apply test
  on PGlite.

## Limits in version 1

- Video must be at least 720p (720 pixels on the short side). Smaller clips cannot make the
  720p MP4 for AR. The studio rejects them before upload. If the browser cannot read the
  size, the server rejects them after upload with the same clear error message.
- No customer accounts, analytics, print ordering, in-app QR scanner, or free
  design editor.
- Web only for now. The public viewer data is plain JSON under
  `/api/public/experiences/{slug}`, so a future mobile app can read it.
- Tracking depends on the photo, light, and surface. Paper gives the best
  result. A screen test can work, but glare, low brightness, or moiré can make
  tracking weaker. A printed test on real phones is the only proof of print
  quality.
- The studio warns on weak photos and blocks clearly flat ones. A weak photo can
  still be published, but tracking may be less reliable.

## Verify before publishing

`bun test` checks the Worker path with a real local D1 and R2 through Miniflare
(owner isolation, signed-out refusals, origin checks, validation, the full
photo/target/publish/disable flow, webhook signatures), the Google/Better Auth
owner gate and callback flows with PGlite, the owner-row move, the Postgres/
Vercel path, QR decoding, and trackability. `bun run typecheck` and
`bun run build` check the client, worker/API code, and AR bundle.

To test the AR view from a screen:

1. Open the studio on a computer and click **Download demo card**. Open
   `demo-card.pdf` at full size on the screen. Do not print it.
2. On a real iPhone and Android phone, open `https://<your-domain>/e/demo`.
3. Tap **Start camera** and point the phone at the photo on the computer screen.
   (Scanning the QR from the screen with the phone camera opens the same page.)
4. Check that the browser-made tracking file loads, the video lines up with the
   photo window, loss and resume work, autoplay starts muted, sound turns on
   with a tap, and the **Watch video** fallback works.
5. If the screen has glare or the tracking is weak, download the PDF, print it
   at 100%, and repeat. Then test a real Mux upload and your own card.

Use the final domain for the QR. Code checks cannot confirm tracking on a real
phone; check it on both iOS and Android.
