# Stillplay

Stillplay turns a photo card into a small AR screen. A creator uploads a
video (up to 3 minutes), chooses a still image or a video frame, and makes a
portrait or landscape card with a QR code. A viewer scans the QR, taps **Start
camera**, and points the phone at the photo. The video plays over the photo window and follows
the card as it moves.

Printing is optional for testing. The demo card PNG can be shown on a computer
screen and scanned from there. Paper gives the most reliable tracking.

Publishing is free for the studio owner in this version. You process each
customer's video in the studio and send back the QR and still images. Customers
pay you offline. When `PAYWALL_ENABLED=true`, publishing needs a one-time
payment of US$12 / ₱699, or an active account-wide prepaid publishing pass.
Editing, private previews, and the demo stay free. Existing projects that were
already published keep access.

## Current workflow

You are the only studio user in this version. Customers do not sign in and do
not use the studio.

1. A customer sends you a video.
2. You sign in to the studio, upload the video, choose a still image or video
   frame, set the photo window, and check trackability.
3. You publish the project and download the QR code and still image. You can
   also download the optional print files.
4. You send the QR and still images back to the customer.
5. The customer pays you offline.

The billing UI is hidden while this flow stays manual, so the studio does not
ask you to pay to publish. Billing code and routes remain in place, and billing
stays off unless `PAYWALL_ENABLED=true`. Customers do not have an in-app
checkout.

## What is in the app

- **Studio** at `/`: the owner, who is the only studio user, manages projects,
  uploads video, picks a frame or image (with suggested frames and scores beside
  the frame picker), crops a 3:4 or 4:3 photo window, checks trackability, tests
  the card with a private preview link, chooses a layout, publishes, and
  downloads print files. The billing UI is hidden by default. When
  `PAYWALL_ENABLED=true`, the owner pays once for that project or buys a prepaid
  publishing pass, and the Publish step stays locked until the payment or pass
  is confirmed.
- **Public AR page** at `/e/{slug}`: no sign-in, hidden from search engines,
  camera starts on a tap, video pauses when the card is lost and resumes when it
  is found, replay at the end, muted start with a **Tap for sound** button, and a
  **Watch video** fallback.
- **Private preview** at `/e/preview/{token}`: opens the same AR page for the
  saved card of a project, even while it is a draft or disabled. The Publish and
  Test steps show the link. Anyone with the link can open it; it is hidden from
  search engines and never cached. It stops working while the saved photo window
  is missing. **Replace link** makes a new token and **Turn off** removes the
  link; both make the old link stop working at once. Draft cards and the files you
  download before publishing use the private preview link in their QR, so you can
  scan a draft card to test it on a phone. After you replace or turn off the link,
  old draft cards stop working; download or print them again. When a draft has no
  preview link, the QR download and card PNG are disabled until you create a link
  or publish. After you publish, the QR uses the final public link; download the
  print files again to get it.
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
- Cards print on plain white paper to keep ink use low. Add an optional thin,
  double, or dashed border in Ink, Forest, Clay, or Slate.
- Primary downloads: the front-facing QR code as a 300-DPI PNG (with DPI
  metadata) and the still image PNG (3:4 or 4:3), each with a preview. More
  options sit in an expandable section: a 300-DPI full card PNG, or front and
  back PNGs for the front-and-back layout.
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
  limited to one email. The owner is the only studio user. Only the Google
  account whose verified email matches `OWNER_EMAIL` (without case) can sign in.
  Better Auth uses its own small `pg` pool on `DATABASE_URL`; its tables come
  from `migrations/0001_better_auth.sql`. The studio keys projects on the Better
  Auth `user.id`, stored in `experiences.owner_sub`. Customers and viewers never
  sign in; customers send their videos to the owner outside the app.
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
  server; overlong assets are deleted. Deleting a project deletes its Mux asset
  or cancels its waiting upload first. If Mux cleanup fails, the project stays
  and the API returns an error so the owner can retry.
- **Paywall: Dodo Payments Checkout (off by default)**, with a one-time payment
  per project and an account-wide **prepaid publishing pass**. Dodo Payments is
  a merchant of record that accepts sellers in the Philippines. The billing UI
  is hidden in the studio while the manual owner workflow continues, and the
  server skips payment checks unless `PAYWALL_ENABLED=true`. Billing endpoints
  and webhook handling stay in place for when it is turned on. Editing, private
  previews, and viewing published links stay free.
  - `POST /api/experiences/:id/checkout` buys one project forever for
    US$12 / ₱699. It reuses a pending checkout until it expires, so two tabs
    cannot create two payable sessions. `POST /api/webhooks/dodo` verifies the Standard Webhooks HMAC
    (`webhook-id`, `webhook-timestamp`, `webhook-signature`) and unlocks only
    the project in `metadata.experience_id` after `payment.succeeded`. A full
    `refund.succeeded` or a lost dispute (`dispute.opened`,
    `dispute.accepted`, `dispute.expired`, `dispute.lost`) removes publishing
    access and takes a published project offline. A won or cancelled dispute
    restores access; a refund stays revoked. Partial refunds keep access.
  - Fixed prepaid pass packages: 1 month (30 days) for US$12 / ₱699, 3 months
    (90 days) for US$30 / ₱1,750, and 12 months (365 days) for US$96 / ₱5,599.
    `POST /api/billing/pass/checkout` takes a package key (`1m`, `3m`, or
    `12m`) and starts a one-time Dodo checkout with `metadata.owner_sub` and
    `metadata.pass_package`. Each package has its own one-time Dodo product:
    `DODO_PASS_1M_PRODUCT_ID`, `DODO_PASS_3M_PRODUCT_ID`, and
    `DODO_PASS_12M_PRODUCT_ID`. One pending pass checkout is reused per owner
    and package; a different package starts a new session. A paid pass unlocks
    all of the owner's projects while it is active, and purchases stack with
    no cap. See **Prepaid publishing pass** below for the ledger, expiry,
    refund, and dispute rules. A browser return never unlocks anything.
  - On a loopback local preview with no Dodo keys, a labelled test provider
    unlocks at once and charges nothing: project checkout pays the project, and
    pass checkout grants the selected package days.
  - When the paywall is on, a hosted deployment fails closed unless
    `DODO_API_KEY`, `DODO_PRODUCT_ID`, and `DODO_WEBHOOK_SECRET` are present.
    All three pass product ids are needed for pass checkout; without them, pass
    checkout refuses while the one-time project purchase still works. When the
    paywall is off, these Dodo settings are not needed and publishing is free.
    Existing databases gain the payment columns, `pass_credits`, `pass_removals`,
    and `pass_checkouts` tables on the next request. Rows already published
    before the paywall are marked paid once, and pass-published rows are excluded
    from that update.
- **QR, tracking file, and print files**: QR codes, 3:4 or 4:3 crops, 480 × 640 or
  640 × 480 grayscale luminance images, and print files are made in the browser
  with `qrcode` and Canvas. The server assembles the 8th Wall target JSON and
  serves the luminance image.
- **No reference site**: no name, URL, copy, asset, or visual style from the
  inspiration site is used.

## Prepaid publishing pass

Status: the billing UI (the one-time project paywall and pass controls) is hidden
in the studio while the current workflow stays manual, and billing is off by
default. The billing backend, ledger code, and tests stay in place. To enforce
payment in the studio, set `PAYWALL_ENABLED=true`. To also show the pass
controls, set `PASS_UI_ENABLED` to `true` in `src/client/main.tsx`.

### What the pass unlocks

A pass is account-wide and prepaid. While it is active, the owner can publish
any number of projects. Editing, private previews, and viewing published links
stay free. The existing one-time project purchase stays as a permanent unlock
for that project at US$12 / ₱699. A project bought one-time stays online when a
pass ends.

### Fixed time packages

Use fixed packages, not a pay-what-you-want amount. A custom amount needs a day
rate, a minimum, rounding rules, and refund math. Each package is one Dodo
one-time product with its own price in the Dodo dashboard.

| Package | Key | Time granted | Price | Dodo product env |
| --- | --- | --- | --- | --- |
| 1 month | `1m` | 30 days | US$12 / ₱699 | `DODO_PASS_1M_PRODUCT_ID` |
| 3 months | `3m` | 90 days | US$30 / ₱1,750 | `DODO_PASS_3M_PRODUCT_ID` |
| 12 months | `12m` | 365 days | US$96 / ₱5,599 | `DODO_PASS_12M_PRODUCT_ID` |

The one-time project purchase has its own Dodo product and uses the same
US$12 / ₱699 price as the 1-month package. The pass differs because it covers
every project and lasts 30 days.

When the pass UI is enabled, the studio shows each package's duration and price
before checkout. The server maps the chosen package key to its Dodo product id
and days. It never trusts a
client-sent amount or duration. The signed webhook must match that product id
and a total amount of at least the listed USD or PHP price.

### Extending, stacking, and expiry

The pass uses a small immutable ledger. A paid pass adds one credit row: payment
id, owner, package key, days, and confirmation time. No start time, end time,
or stored expiry is written. Access time is always computed from the owner's
rows.

Time is used from credits in purchase order:

- If the pass is active when payment is confirmed, the credit starts at the
  current expiry and adds its full days. Example: a 30-day package bought with
  10 days left gives 40 days from now.
- If the pass has already ended, the credit starts at the confirmation time:
  now plus its days. Time before payment does not count.
- Stacking has no cap. A replayed webhook never adds the same credit twice.
- Confirmation time is the time the signed Dodo webhook records the payment, not
  the time the owner opened checkout or returned to the site.

To compute expiry, walk the owner's credit rows by confirmation time, then
insertion order for ties. The first credit starts at its confirmation time. Each
later credit starts at the later of its confirmation time and the previous
credit's end, then ends after its remaining days. The final end is the pass
expiry. Remaining days are the credit's package days minus its removal rows.
Skip a credit with 0 remaining days.

The ledger is only extended, never rewritten. A refund or dispute adds a removal
row. It does not move stored windows or rewrite later credits. Expiry stays a
pure function of the rows, which makes time tests simple.

### When the pass ends

There is no grace period. Access is off when the current time reaches the
computed pass expiry.

What happens to pass-only published links:

- The public experience data and target image return 404 from the expiry time.
  Each request computes expiry from the ledger and compares it with the current
  time. It does not wait for a cron job or a provider webhook.
- The studio stops publishing and shows the pass as expired.
- Pass-only published projects are marked disabled and flagged as suspended by
  billing. This database change may happen on the next request that sees the
  expiry; the public link already returns 404 from the time check.
- A project bought one-time is permanent. It stays published and is never marked
  suspended or taken offline by pass expiry.
- A project the owner disabled herself stays disabled and is not flagged.

When a later pass makes access active again, the server restores projects
flagged as suspended by billing. It does not restore owner-disabled projects and
does not touch permanent project purchases. If the owner buys a permanent unlock
for a project while the pass is inactive, that project becomes paid, not
pass-only, and can be published without a pass.

### Refunds and disputes

Each credit has its own unused time. Unused days are computed from the ledger at
the event time. For a credit with an effective start and end: all remaining days
are unused before it starts, `end - event time` days are unused while it runs,
and 0 days are unused after it ends.

A refund applies to one payment only:

- Any refund on a pass payment, partial or full, adds one removal row for that
  credit's unused days. Used days are not taken back from other credits.
- Example: a 30-day credit starts at day 0, a second 30-day credit is added at
  day 10, and the first is refunded at day 15. The first credit has 15 unused
  days, so one removal row removes those 15 days. Its credit row still says 30
  days and day 0; the second credit row still says 30 days and day 10.
  Recomputing the ledger gives 15 days for the first credit, then 30 days for
  the second, so expiry moves from day 60 to day 45. If no later credit has time
  left, expiry is the refund time and the pass ends at once.
- A refund of a fully used credit removes 0 days and does not change expiry.
  Record the refund anyway so a later won dispute on that payment cannot
  restore days.
- Repeated refund webhooks do not subtract time twice. After the first refund,
  that credit has no unused days.
- A refund after a won dispute also removes unused days from the restored credit
  for that same payment.

Disputes use the same removal rows:

- Opening or losing a dispute adds one removal row for that credit's unused
  days, once per dispute id. If both events arrive, only the first changes the
  ledger.
- Winning the dispute adds a new credit row for the days removed by that
  dispute at the win time. If the pass is still active, the restored credit
  starts at the current expiry. If it has ended, it starts at the win time. A
  refunded payment gets no restore.
- Repeated dispute webhooks change nothing.

### Dodo one-time payment flow

1. The owner picks a package in the Publish step and clicks the pass button.
2. The server checks the owner and package, then takes or reuses one pending
   pass checkout for that owner. A second tab uses the same checkout link.
3. The server creates a Dodo Checkout Session with the package product id and
   server-set metadata: the owner id and package key. The return URL returns to
   the studio with a pass marker.
4. The browser return never grants time. The studio polls the session until the
   signed webhook records the grant.
5. Dodo sends `payment.succeeded` to `POST /api/webhooks/dodo`. The server checks
   the Standard Webhooks HMAC, reads the owner and package from metadata, checks
   the product and amount, and grants the package days once per payment id. A
   replayed webhook changes nothing.
6. Refunds and disputes follow the ledger rules above. Repeated webhook events
   do not subtract or restore time twice.
7. On a loopback preview without Dodo keys, the labelled test provider grants a
   pass at once and charges nothing.

The pass uses only this one-time payment path. It does not need subscription
products, renewal events, a cancellation portal, or the subscription event
handlers.

## Playback cache and video downloads

- **Local playback cache (application-managed):** the AR page and the studio preview use a browser cache (`src/browser/video-cache.ts`) built on the Cache API and IndexedDB. The video streams from Mux as before. When playback starts, the full 720p MP4 is saved in the background once per page, if storage room and connection allow (skipped on data saver or slow 2G). On later visits the video plays from the local copy, so repeat playback does not use Mux delivery. The cache key is the video URL; the index also records the AR target key (`target.name` + `target.updated`) the video was cached for. The cache holds at most 4 videos or 300 MB and drops the least recently used first. The browser may evict it at any time; playback falls back to Mux when the cache is missing or fails. The studio also stores Mux frame thumbnails in a separate Cache API bucket (`stillplay-thumbnails-v1`, up to 64 images), so a repeat load of a cached project makes no request to Mux for the preview video or the frame images. When the cached video is present but a thumbnail is not in the cache, the studio takes the frame from the local video and does not ask Mux for the image. **Use this frame** also takes the frame from the local video when the video is cached, so the server does not fetch the 1600px frame from Mux. The AR page loads only video metadata from Mux until playback starts, so it does not download the full file before the viewer taps play. The Downloads step lists the videos cached in the current browser, with title, size, and last use, and has **Clear cached videos** to remove all cached videos and thumbnails for this browser origin. **Download all files (ZIP)** packs the QR code, still image, and card PNGs (front and back for split layouts) into one file to send to a customer. The project sidebar has a search box and shows how many stored videos are in Mux and on R2.
- **User-owned download (permanent):** the studio Downloads step has **Download video (MP4)**. It fetches the Mux 720p static MP4 and saves it as a normal file (`<name>.mp4`). The file is independent of the app: it plays offline in common video players after the project is deleted, the link is disabled, or the pass ends. The original uploaded file is not kept by the current pipeline, so 720p MP4 is the download version. Downloading uses one Mux delivery of the file.
- **Own video storage (optional, R2):** when the five `R2_*` settings are set (see `.env.example`), the server copies each ready 720p MP4 from Mux to a Cloudflare R2 bucket in the background, after a Mux webhook or status check finds the video ready, or when a ready project is opened in the studio. The request returns at once with the Mux URL, so the studio never waits for the copy. The copy streams from Mux to R2 and is never held whole in memory. A claim in the database stops two requests from copying the same video at the same time. Public and studio playback switch to the R2 URL only after the copy succeeds. If the R2 URL cannot load in the AR view, the browser tries the Mux URL from `fallbackMp4Url` in the public JSON. A failed copy keeps the Mux URL and is tried again on the next status check or studio open. A new upload or the demo clip removes the old R2 object. The R2 bucket must be public (r2.dev or a custom domain) and must allow `GET` and `HEAD` from the app origin (CORS), because the AR page uses CORS mode and the browser fills the local playback cache from the URL. The published JSON and preview JSON keep a 30-second public cache header, so a viewer may still get the Mux URL for up to 30 seconds after the copy. When the settings are missing, nothing changes and playback stays on Mux.
- **Limits:** the cache needs a secure context (HTTPS or localhost) and does not exist in private browsing windows that block storage. It caches only cross-origin videos (the Mux URL or the R2 public URL); the demo clip uses the HTTP cache. Public experience JSON and the target image are not cached offline, so opening a link still needs a connection and revoked or disabled links stay unavailable. A download in progress needs a connection; the saved file does not.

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

In local preview, the app uses the request origin (`http://127.0.0.1:5173`) for
links, image paths, and write checks, even when `APP_ORIGIN` is set in
`.env.local`. Hosted targets still use `APP_ORIGIN`.

In local preview, the Publish step is unlocked and the paywall is hidden by
default. When `PAYWALL_ENABLED=true`, it shows **Pay once (test mode)**. When the
pass UI is also enabled, it shows the three pass package buttons. This test
provider runs only on a loopback host with no Dodo keys. It grants 30, 90, or
365 days for the chosen pass package, or unlocks one project at once, and
charges nothing.

### Test the paywall

Run the focused automated tests:

```sh
bun run test:billing
```

They use a test payment provider and signed synthetic Dodo webhooks. They
check the locked publish route, owner-only and same-origin checkout, Dodo
checkout request shape, pending session reuse, valid and forged signatures,
pass package grants, stacking, expiry, refund and dispute rules, restore of a
won dispute, replay safety, project purchase refunds, and grandfathering of
published rows.

To test with real Dodo Payments test mode, set `PAYWALL_ENABLED=true`:

1. Create a Dodo Payments account at https://app.dodopayments.com/signup.
   Every account includes test mode at once, with no business verification.
2. In **Test mode**, create four one-time products and copy their `pdt_...`
   ids: the project fee (US$12 or ₱699) and the three pass packages (30 days for
   US$12 or ₱699, 90 days for US$30 or ₱1,750, and 365 days for US$96 or
   ₱5,599).
   Under **Developer → API Keys**, create a test API key (`dodo_test_...`).
3. Set `PAYWALL_ENABLED=true`, `DODO_API_KEY`, `DODO_PRODUCT_ID`,
   `DODO_PASS_1M_PRODUCT_ID`, `DODO_PASS_3M_PRODUCT_ID`,
   `DODO_PASS_12M_PRODUCT_ID`, and `DODO_WEBHOOK_SECRET` on the deployed test
   site, or write them to the
   untracked `.dev.vars` file for local preview. The webhook secret comes from
   the next step.
4. Under **Developer → Webhooks**, add `https://<your-domain>/api/webhooks/dodo`
   and select `payment.succeeded`, `refund.succeeded`, `dispute.opened`,
   `dispute.accepted`, `dispute.expired`, `dispute.lost`, `dispute.won`, and
   `dispute.cancelled`. Copy its signing secret (`whsec_...`) to
   `DODO_WEBHOOK_SECRET`. For local testing, the Dodo CLI can forward test
   webhooks with `dodo wh listen`.
5. Open a project's Publish step. Click **Pay once for this project** and pay
   with a Dodo test card from https://docs.dodopayments.com/miscellaneous/testing-process.
   Check that Dodo returns you to the studio, the project shows **Publishing
   unlocked**, and **Publish** works. Check the webhook log for a 200 response.
   Reload to confirm the unlock stays. Cancel a checkout once and confirm the
   project stays locked. Refund a test payment in the Dodo dashboard and
   confirm the project locks again and a published project goes offline.
6. On another project, click a pass package button and complete test checkout.
   Check that the studio shows the pass as active with its end date, and that
   another project can publish. Buy a second package and confirm the end date
   extends. Confirm a project bought one-time stays online when a pass ends.
   Refund or dispute a pass test payment in the Dodo dashboard and confirm only
   its unused days are removed; confirm expiry takes pass-published projects
   offline while one-time projects stay online.

### Environment variables for Vercel

Set these in **Vercel → Project → Settings → Environment Variables**. A local
copy of the names is in `.env.example`.

| Variable | Needed for | Notes |
| --- | --- | --- |
| `DATABASE_URL` | Studio and public pages | Pooled Postgres connection string (for example from Vercel Marketplace → Neon). The `experiences` and `files` tables are created automatically. Better Auth uses a `pg` pool (max 2) on this URL. |
| `DATABASE_URL_UNPOOLED` | Schema setup and owner move | Direct Postgres connection string. Use only to apply `migrations/0001_better_auth.sql` and to run `scripts/move-owner.mjs`. |
| `APP_ORIGIN` | Sign-in, QR links, and tracking files | The single source for every public URL the app emits, for example `https://stillplay.example`. Local preview uses the request origin instead. Never a preview URL for final cards. |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Studio sign-in | Google OAuth Web client. Add `<APP_ORIGIN>/api/auth/callback/google` as an authorized redirect URI and the origin as an authorized JavaScript origin. |
| `BETTER_AUTH_SECRET` | Studio sign-in | Random secret of at least 32 bytes (for example `openssl rand -base64 32`). Changing it signs the owner out. Server-only: no `VITE_` prefix. |
| `OWNER_EMAIL` | Studio sign-in | The one Google email allowed to sign in. Compared without case. Server-only: no `VITE_` prefix. |
| `MUX_TOKEN_ID`, `MUX_TOKEN_SECRET` | Real video upload | Without them the studio still works with **Use demo clip**. |
| `MUX_WEBHOOK_SECRET` | Mux webhook | Set the Mux webhook URL to `https://<your-domain>/api/webhooks/mux`. |
| `PAYWALL_ENABLED` | Optional paywall switch | Off by default. When unset or not `true`, the studio hides the paywall and the owner can publish without payment. Set to `true` to enforce the project purchase and pass. |
| `DODO_API_KEY` | Paywall checkout (when paywall is on) | Dodo Payments API key: `dodo_test_...` for test mode or `dodo_live_...` for real payments. Server-only. |
| `DODO_PRODUCT_ID` | One-time project purchase (when paywall is on) | One-time product id (`pdt_...`) for the US$12 / ₱699 publishing fee. Test and live mode each have their own product ids. |
| `DODO_PASS_1M_PRODUCT_ID`, `DODO_PASS_3M_PRODUCT_ID`, `DODO_PASS_12M_PRODUCT_ID` | Prepaid pass checkout (when paywall is on) | One-time product ids (`pdt_...`) for the 30-day, 90-day, and 365-day pass packages. Optional: all three are needed for pass checkout; without them, pass checkout refuses and the one-time project purchase still works. |
| `DODO_WEBHOOK_SECRET` | Paywall unlock (when paywall is on) | Signing secret (`whsec_...`) for the webhook URL `<APP_ORIGIN>/api/webhooks/dodo`. With `PAYWALL_ENABLED=true`, `DODO_API_KEY`, `DODO_PRODUCT_ID`, and `DODO_WEBHOOK_SECRET` are needed for checkout; without them checkout refuses and unpaid projects cannot publish. |
| `DODO_API_BASE_URL` | Optional | Overrides the Dodo Payments API host. Not needed: `dodo_test_...` keys use the test host and `dodo_live_...` keys use the live host. |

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
5. Only if `PAYWALL_ENABLED=true`, create a Dodo Payments account, a one-time
   product for the US$12 / ₱699 project fee, and the three prepaid pass one-time
   products. Add a webhook for
   `https://<your-domain>/api/webhooks/dodo` with the events
   `payment.succeeded`, `refund.succeeded`, `dispute.opened`,
   `dispute.accepted`, `dispute.expired`, `dispute.lost`, `dispute.won`, and
   `dispute.cancelled`, then set `DODO_API_KEY`, `DODO_PRODUCT_ID`,
   `DODO_PASS_1M_PRODUCT_ID`, `DODO_PASS_3M_PRODUCT_ID`,
   `DODO_PASS_12M_PRODUCT_ID`, and `DODO_WEBHOOK_SECRET`. Test mode and live
   mode have separate keys, products, and webhook secrets. Start with test
   mode.
6. Add the Mux variables and set the Mux webhook URL to
   `https://<your-domain>/api/webhooks/mux`.
7. Deploy. Open the studio and sign in once with Google as the owner. This
   creates the Better Auth user row and its id.
8. Move the existing project rows from the old sign-in id to the new user id
   (see below). Then check that the studio lists the projects and that the
   session shows the database and storage as ready. The new code ignores
   `FREEBUFF_CLIENT_ID`; remove it from Vercel if an old deployment still sets
   it. Make the final QR codes only after the final domain is set in
   `APP_ORIGIN`.

Without `DATABASE_URL`, the studio reports that setup is incomplete. Without Mux
keys, the demo clip, studio, and AR demo still work. Mux's free plan stores up
to 10 videos; it is paid after that. Without the Dodo Payments settings, drafts,
photo setup, and private previews still work on a hosted origin, but publishing
stays locked.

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
- `src/client/print.ts` — Canvas card rendering and PNG exports.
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
- `src/worker/billing.ts` — Dodo Payments checkout creation, Standard Webhooks
  signature verification, event mapping, and the loopback test provider.
- `src/worker/pass.ts` — prepaid pass ledger writes, refunds, disputes, and state.
- `src/shared/pass.ts` — pass package prices and pure ledger expiry math.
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
  on PGlite, including payment columns and grandfathered published rows.
- `tests/billing.test.ts` — paywall rules, pass packages, stacking, expiry,
  refunds, disputes, replay safety, Dodo checkout shape, signed and forged
  webhooks, and schema migration.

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
Vercel path, QR decoding, trackability, and the paywall (checkout, signed webhooks, and
forged or replayed events). `bun run test:billing` runs only the paywall tests.
`bun run typecheck` and `bun run build` check the client, worker/API code, and
AR bundle.

To test the AR view from a screen:

1. Open the studio on a computer and click **Download demo card**. Open
   `demo-card.png` at full size on the screen. Do not print it.
2. On a real iPhone and Android phone, open `https://<your-domain>/e/demo`.
3. Tap **Start camera** and point the phone at the photo on the computer screen.
   (Scanning the QR from the screen with the phone camera opens the same page.)
4. Check that the browser-made tracking file loads, the video lines up with the
   photo window, loss and resume work, autoplay starts muted, sound turns on
   with a tap, and the **Watch video** fallback works.
5. If the screen has glare or the tracking is weak, download the demo card PNG,
   print it at 100%, and repeat. Then test a real Mux upload and your own card.

Use the final domain for the QR. Code checks cannot confirm tracking on a real
phone; check it on both iOS and Android.
