# Stillplay

Stillplay turns a photo card into a small AR screen. A creator uploads a
video (up to 3 minutes), chooses a still image or a video frame, and makes a
portrait card with a QR code. A viewer scans the QR, taps **Start camera**, and
points the phone at the photo. The video plays over the photo window and follows
the card as it moves.

Printing is optional for testing. The card PDF can be shown on a computer screen
and scanned from there. Paper gives the most reliable tracking.

## What is in the app

- **Studio** at `/`: one signed-in creator manages projects, uploads video,
  picks a frame or image, crops a 3:4 photo window, checks trackability, chooses
  a layout, downloads print files, and publishes.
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
- Portrait sizes: 4 × 6 in, 5 × 7 in, and A6.
- Simple paper/border themes: Cream, White, Ink, Forest, Blush.
- Downloads: separate 3:4 still PNG, QR SVG, QR PNG, 300-DPI card PNGs, print
  PDF with bleed and crop marks, two-page front/back PDF, and a flip-alignment
  test sheet.
- Print at **100% / Actual size**. Do not use “Fit to page”. Print the QR at
  least 25 mm (about 1 inch) wide and keep its blank margin.

## Stack and key choices

- **Hosting: Vercel** for the first web version. `vercel.json` builds the Vite
  studio and AR pages into static files and sends `/api/*` and
  `/auth/freebuff/*` to one Node function (`api/index.ts`).
- **Database and files on Vercel: Postgres** (Neon serverless driver). The
  `experiences` and `files` tables are created on the first request. The source
  photo, target image, and tracking data live in the database. This keeps setup
  to one service (`DATABASE_URL`).
- **Sign-in: Sign in with Freebuff** (`@freebuff/auth`), keyed on `sub`. No app
  secrets. The creator signs in; viewers do not.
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
- **QR, tracking file, and print files**: QR codes, 3:4 crops, 480 × 640
  grayscale luminance images, and print files are made in the browser with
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
local D1 and R2, so no database setup is needed. On a loopback origin with no
auth configuration, the app uses one clearly labelled local preview identity.
This fallback never applies on a hosted origin or with incomplete sign-in
configuration. The hosted app runs on Vercel with Neon; see Deploy on Vercel.

### Environment variables for Vercel

Set these in **Vercel → Project → Settings → Environment Variables**. A local
copy of the names is in `.env.example`.

| Variable | Needed for | Notes |
| --- | --- | --- |
| `DATABASE_URL` | Studio and public pages | Postgres connection string (for example from Vercel Marketplace → Neon). The `experiences` and `files` tables are created automatically. |
| `APP_ORIGIN` | Sign-in, QR links, and tracking files | The single source for every public URL the app emits, for example `https://stillplay.example`. Never a preview URL for final cards. |
| `FREEBUFF_CLIENT_ID` | Studio sign-in | Public client ID registered for `<APP_ORIGIN>/auth/freebuff/callback`. |
| `FREEBUFF_ISSUER` | Only for a non-production Freebuff | Leave unset for normal use. |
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
2. Add a Postgres database (Neon, from the Vercel Marketplace) to the project
   and make sure `DATABASE_URL` is set for Production (and Preview if wanted).
3. Set `APP_ORIGIN` to the final origin. Register the sign-in callback for that
   exact origin and copy the printed `FREEBUFF_CLIENT_ID`:

   ```sh
   npx @freebuff/auth register --project stillplay --name "Stillplay" \
     --environment production \
     --redirect-uri https://<your-domain>/auth/freebuff/callback
   ```

   Sign-in only works on an origin whose callback is registered with the client
   ID. Vercel preview URLs change, so use the main domain for sign-in.
4. Add the Mux variables and set the Mux webhook URL to
   `https://<your-domain>/api/webhooks/mux`.
5. Deploy, open the studio, sign in, and check that the session shows the
   database and storage as ready. Make the final QR codes only after the final
   domain is set in `APP_ORIGIN`.

Without `DATABASE_URL`, the studio reports that setup is incomplete. Without Mux
keys, the demo clip, studio, and AR demo still work. Mux's free plan stores up
to 10 videos; it is paid after that.

### Size limits

Images are resized in the browser and sent as a base64 JPEG. Vercel Functions
accept request bodies up to 4.5 MB by default, so the browser keeps the encoded
image under about 4.2 MB and the server rejects source images over 3 MB. Video
files go straight from the browser to Mux and do not pass through the function.

## Project map

- `api/index.js` — generated Vercel function bundle (`/api/*` and
  `/auth/freebuff/*`), built from `src/worker/vercel-entry.ts`.
- `src/worker/vercel-entry.ts` — Vercel function source.
- `vercel.json` — Vercel build settings, rewrites, and AR page headers.
- `src/client/main.tsx` — studio UI and project flow.
- `src/client/print.ts` — Canvas card rendering, QR exports, PDFs, test sheet.
- `src/client/style.css` — studio styles.
- `src/ar/main.ts` — public AR page and 8th Wall adapter.
- `src/ar/style.css` — AR page styles.
- `src/worker/app.ts` — API, public routes, webhook, asset serving.
- `src/worker/handler.ts` — auth wrapper shared by the Worker and Vercel entries.
- `src/worker/auth.ts` — Freebuff sign-in and local preview identity.
- `src/worker/db.ts` — schema, D1 adapter, and row mapping.
- `src/worker/files.ts` — R2 file storage adapter.
- `src/worker/pg.ts` — Postgres database and file storage adapters.
- `src/worker/vercel.ts` — Vercel environment and Neon client.
- `src/worker/index.ts` — Worker entry used by local dev.
- `src/worker/mux.ts` — Mux upload, sync, deletion, and webhook verification.
- `src/shared/` — types, crop math, layout, QR, trackability, demo config.
- `public/xr/` — vendored MIT 8th Wall engine.
- `public/demo/` — demo target, luminance image, target JSON, and clip.
- `scripts/make-demo-assets.mjs` — regenerates the demo assets with `ffmpeg`.
- `tests/app.test.ts` — API, auth, validation, QR decode, trackability, and
  target JSON tests on D1/R2.
- `tests/postgres.test.ts` — the Vercel/Postgres path on PGlite.

## Limits in version 1

- Video must be at least 720p (720 pixels on the short side). Smaller clips cannot make the
  720p MP4 for AR. The studio rejects them before upload. If the browser cannot read the
  size, the server rejects them after upload with the same clear error message.
- Portrait 3:4 photo window only. No landscape targets.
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
photo/target/publish/disable flow, webhook signatures), the Postgres/Vercel path
with PGlite, QR decoding, and trackability. `bun run typecheck` and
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
