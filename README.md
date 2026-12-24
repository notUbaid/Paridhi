# Paridhi (परिधि)

**Remote protection for vacant land in India owned by people living abroad.**

Paridhi combines a solar 4G camera on the plot, a monthly visit by a local field inspector, regular checks of the state
land record, and a retained local advocate. The owner sees all of it in one dashboard.

> **Status: pilot-ready software.** The website, dashboard, API, Postgres storage, owner sign-in, signed evidence records,
> AI camera screening backend (per-device auth, R2/MinIO presigned uploads, Postgres job queue, outbox notifications,
> 5-stage Python CV/ONNX/VLM screener, owner incident UI, staff triage/fleet/mask consoles) and automated tests are real
> code. Live vendor keys, Mumbai cloud deployment, physical camera hardware, land-record portals and court filings await
> pilot rollout. See [what is real and what is simulated](#what-is-real-and-what-is-simulated).

The site has these parts:

| Path | What it is |
| :--- | :--- |
| `/` | The public website: what Paridhi does, pricing, questions, and a "book a free plot check" form. |
| `/demo` | The dashboard on three sample plots, open to everyone. Changes are kept in memory. |
| `/verify` | Standalone client-side SHA-256 + Ed25519 evidence & dossier verifier (WebCrypto). |
| `/share/:token` | Expiring, revocable read-only signed dossier view for external advocates. |
| `/app` | Owner accounts: sign in or sign up, see your plots, add a plot. Needs a database. |
| `/staff` | The staff console. Linked from nowhere, and shows "Page not found" to anyone who is not signed in as staff. |
| A private address | The [admin panel](#admin-panel): edits the website and everything behind it. Only the owner of the site knows its address. |

![The Paridhi website](assets/screenshots/website.png)

![Dashboard overview](assets/screenshots/dashboard-overview.png)

![Admin panel](assets/screenshots/admin-panel.png)

## The problem

Vacant plots usually have no mains power, no internet and no compound wall, so ordinary home cameras don't work
there. Encroachment tends to start small: dumped bricks or gravel, a boundary peg moved a foot, a tin shed. Fraud can
also start on paper, with a mutation application at the revenue office. Owners living abroad often hear about it late,
and land disputes in Indian civil courts can take many years to resolve.

## How it works

| Layer | What happens |
| :--- | :--- |
| **Solar 4G camera** | An off-the-shelf solar 4G camera on a 4.5 m pole uploads scheduled snapshots and motion clips. A weekly comparison flags new material, vehicles or structures. See [docs/HARDWARE_EDGE_SPEC.md](docs/HARDWARE_EDGE_SPEC.md). |
| **Field inspection** | A local inspector visits monthly, checks every corner peg and talks to neighbours. Photo GPS positions are checked against the surveyed pegs (within 50 m). Owners can request an extra visit. |
| **Land record watch** | Staff check the state portal (Bhu Bharati in Telangana, Bhoomi and E-Swathu in Karnataka, Jamabandi in Punjab) for mutation applications the owner did not start. See [docs/REGISTRY_RADAR_SPEC.md](docs/REGISTRY_RADAR_SPEC.md). |
| **Advocate and caveat** | A retained advocate can lodge a caveat under Section 148A CPC in the civil court and file objections to a mutation with the revenue office. A caveat lasts 90 days and must be renewed. |

Proposed pricing is ₹4,999 a month per plot. The unit economics and what they leave out are in
[docs/FOUNDER_INVESTOR_MEMO.md](docs/FOUNDER_INVESTOR_MEMO.md).

## What is real and what is simulated

| Area | In this repository |
| :--- | :--- |
| Dashboard | Real. Every status, badge and checklist is computed from the data; nothing is hard-coded as "clear". |
| API | Real Express API with input validation, JSON errors and tests. |
| Data | Real when `DATABASE_URL` is set: Postgres (Supabase), with every query scoped to the signed-in owner and evidence stored append-only. The demo at `/demo` always uses three sample plots held in memory, separate from the database. |
| Sign-in | Real when a database is set: Supabase Auth with email and password, an emailed sign-in link, or Google once it is switched on in Supabase. Owners can create an account and then add their plot; staff set up monitoring after a survey. |
| Plot requests | Real. The website form and an owner's "Add a plot" save a request to the `plot_requests` table. Without `DATABASE_URL`, website requests are still saved through the Supabase Data API, which may only add requests, never read them. Ops see them under **Requests** in the staff console. |
| Admin panel | Real. One private login edits the website's text, prices and sections, and manages plots, requests, cameras, alerts, team and messages. Without a database it works on the sample plots, for practice. See [Admin panel](#admin-panel). |
| IP cameras | Real. A camera is connected by its address (ONVIF, a picture URL, or RTSP), checked every 10 minutes while the server runs, and raises an alert when it goes silent. Tested against simulated cameras; not yet against physical ones. |
| Staff console | Real. Ops staff add plots and assign people; inspectors record visits with geotagged photos; ops record land record checks and flag applications; advocates confirm caveat lodgings and resolve flags. See [Staff console](#staff-console). |
| Land record checks | Recorded by staff after checking the portal by hand; there is no portal integration. In the demo, "Check now" on the owner view simulates one. Checks never clear an existing flag. |
| Camera | **Software complete; hardware & cloud keys pending pilot.** Per-device auth (`/api/devices/*`), R2/MinIO presigned ingest + magic-byte checks, Postgres `FOR UPDATE SKIP LOCKED` job queue, 5-stage Python screener (`workers/screener/` — DPDP blackout masking, liveness, dual-timescale CV gate, ONNX detector, VLM contact sheet & failover), HTTP/FTPS relay (`workers/ingest-relay/`), RTSP sampler (`workers/stream-sampler/`), transactional outbox notifications, owner diff/incident UI, and staff triage/fleet/zone-mask/health consoles are implemented and tested. `services/device-simulator/device_simulator.py` simulates devices; live vendor keys, Mumbai cloud deployment, and physical solar cameras remain for pilot rollout. |
| Evidence integrity | Real. Incidents and dossiers are hashed (SHA-256) and signed (Ed25519) by the server, and can be verified with the public key. See [docs/BSA2023_EVIDENCE_SPEC.md](docs/BSA2023_EVIDENCE_SPEC.md). |

The plan for closing these gaps is in [docs/ROADMAP.md](docs/ROADMAP.md).

## Running it locally

Requires Node.js 22 or later.

```bash
npm install
npm test          # API, database, sign-in, domain and evidence tests
npm run build     # build the web app into web/dist
npm start         # API and web app on http://localhost:4000
```

With no `.env`, the website and the demo work, and plot requests are only logged. For development with hot reload, run these in two terminals and open
http://localhost:3000:

```bash
npm run dev:api
npm run dev:web
```

### Using the database and sign-in

1. Create a Supabase project and apply `supabase/migrations/` (Supabase CLI: `supabase db push`, or paste the SQL
   into the SQL editor).
2. In Supabase Authentication, turn off **Allow new users to sign up**, set the **Site URL** to where the app runs
   (and add `http://localhost:4000` to the redirect URLs for local use), and add each owner under **Users**.
3. Copy `.env.example` to `.env` and fill in `DATABASE_URL` (the transaction pooler string from **Connect**),
   `SUPABASE_URL` and `SUPABASE_PUBLISHABLE_KEY`.
4. Optionally load the sample plots for an owner to try it out:

   ```bash
   npm run db:seed -- --email owner@example.com
   ```

5. Make yourself the first ops staff member (after that, ops can manage the team in the console):

   ```bash
   npm run staff:add -- --email you@example.com --role ops --name "Your Name"
   ```

6. `npm run build && npm start`, open http://localhost:4000 and sign in.

The server refuses to start with a database but no sign-in settings, so real data is never served openly.

### Configuration

Copy `.env.example` to `.env` (gitignored) or set these in your hosting provider.

| Variable | Purpose |
| :--- | :--- |
| `DATABASE_URL` | Postgres connection string. Set it to turn on owner accounts and the staff console. Without it, only the website and the demo run. |
| `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY` | Supabase project URL and publishable key, used for sign-in and, without a database, to save website plot requests. Required with `DATABASE_URL`. Both are public values. |
| `PARIDHI_ADMIN_DOOR`, `PARIDHI_ADMIN_SESSION_SECRET` | The admin panel's private address and the key that signs its sign-ins. Made by `npm run admin:setup`. The panel is off without them. |
| `PARIDHI_CAMERA_KEY` | Encrypts the logins of cameras connected by IP address. Made by `npm run admin:setup`. Changing it makes saved logins unreadable. |
| `FFMPEG_PATH` | Optional path to ffmpeg, to take pictures from cameras that only offer RTSP video. |
| `PARIDHI_CONTACT_WHATSAPP` | Optional WhatsApp number with its country code. Shows a "Message us on WhatsApp" button on the website. The admin panel can change it. |
| `PARIDHI_CONTACT_EMAIL` | Optional contact email shown on the website. The admin panel can change it. |
| `PARIDHI_APP_URL` | Where the site runs. Used in messages and, when set for the build, in link previews. |
| `PARIDHI_DEMO` | Set to `off` to remove the sample-plot demo. |
| `SUPABASE_JWT_SECRET` | Only for projects still on the legacy shared JWT secret. New projects use the public key set instead. |
| `DATABASE_CA_CERT` | Optional CA certificate (PEM) so the database certificate is verified. |
| `PARIDHI_DEVICE_TOKEN` | Shared secret cameras send as `Authorization: Bearer …`. Device ingest is disabled without it. |
| `PARIDHI_SIGNING_KEY` | Ed25519 private key for signing evidence. Generate one with `npm run keygen`. Without it the server makes a throwaway key, and signatures stop verifying after a restart. |
| `PORT` | Port for `npm start`. Defaults to 4000. |

### Admin panel

```bash
npm run admin:setup   # once: makes the private address and keys, and prints the address
npm run build && npm start
```

Open the address it prints and choose a username and password. The first login can only be created in a browser on the
computer that runs the server. To set up a hosted site, put the same `PARIDHI_ADMIN_*` and `PARIDHI_CAMERA_KEY` values
in the host's settings, then create the login once from your own computer with the same `DATABASE_URL`.

| Screen | What it changes |
| :--- | :--- |
| Website | All text, the price, the states, contact details, and which sections, bookings and demo links are shown, with a live preview. The last 20 versions can be put back. |
| Plots | Every detail of a plot, who looks after it, visits, land record, caveat, documents, access and share links, notifications and timeline. Plots can be archived, and deleted if they hold no evidence. |
| Requests | Plot check bookings: status, notes, and turning one into a plot. |
| Cameras | Connecting by IP address, settings, areas to watch or black out, keys, pausing and retiring. |
| Alerts, Team, Messages | Camera alerts to review, staff and roles, and what was sent to owners. |
| Settings | The login, which services are connected, system health, and a log of every change. |

How it is protected:

- There is no link to it, and a wrong address gets the same "Page not found" as any other missing page.
  `/api/admin/*` answers 404 to everyone who is not signed in.
- The password is stored as a salted scrypt hash. Sign-ins are signed, HTTP-only cookies that last 8 hours, and wrong
  passwords are limited to five in 15 minutes from one address.
- Keep the address and login out of code, commits, issues and screenshots: this repository is public.
- Signed evidence cannot be edited or deleted from the panel.

Cameras connected by IP address: a server running on your own computer can reach cameras on its own network. A hosted
server can only reach public addresses, so a camera on a 4G SIM needs a public IP from the network provider. Camera
logins are encrypted and never shown again. On serverless hosts such as Vercel nothing runs between requests, so
cameras are only checked when someone presses **Check now**.

### Staff console

Staff sign in on the normal sign-in page at `/app` and are taken to `/staff`. Nothing links to it, search engines are
asked not to index it, and both the page and `/api/staff/*` answer "not found" to everyone who is not staff. What each
role can do:

| Role | Sees | Can |
| :--- | :--- | :--- |
| Ops | Every plot | Add plots for existing owner accounts, assign inspectors and advocates, record land record checks, flag and resolve mutation applications, record visits, confirm caveats, manage the team |
| Inspector | Plots assigned to them | Record visits: checklist, notes, and a photo of each corner peg. Photos are shrunk on the phone, stamped with its GPS position, hashed on arrival and checked against the surveyed peg (50 m). Each visit is saved as signed evidence. |
| Advocate | Plots assigned to them | Confirm a caveat was lodged (starts the 90-day period and closes the owner's renewal request), record the outcome of a flagged application |

Staff accounts are ordinary Supabase Auth users with a row in `staff_members`. The console needs a database; it is not
part of the demo.

Photos are stored in Postgres for the pilot (resized to about 250 KB each). Move them to object storage as volume
grows.

### Live video screening bench (no Docker required)

Test the full 5-stage screening pipeline (`Stage 0` liveness/occlusion → `DPDP` mask → `Stage 1` dual-timescale Lab chroma+edge CV → `Stage 2` ONNX detector → `Stage 3` Gemini `gemini-3.5-flash-lite` primary / Groq `qwen/qwen3.8-27b` fallback) with a 2-tier split (**Piece 1 Routine Logs** vs **Piece 2 Immediate Attention Alerts**) and **Piece 3 Property Health Report**:

```bash
python workers/screener/demo_bench.py --synthetic --serve --port 8765
# or screen your own CCTV video, webcam, or RTSP stream:
python workers/screener/demo_bench.py --source path/to/footage.mp4 --interval-sec 3
```

### Simulating a camera incident

```bash
export PARIDHI_DEVICE_TOKEN=pick-a-long-random-string
npm start
# in another terminal, with the same token exported:
python services/device-simulator/device_simulator.py --property prop-shamshabad-412
```

The plot turns to "Needs attention" and the incident appears in the activity log and the signed dossier.

## API

Owner routes need `Authorization: Bearer <Supabase access token>` and only return the signed-in owner's plots. Staff
routes only return the plots the staff member may see, and return 404 to anyone who is not staff. The same owner routes
are available without sign-in on the sample plots under `/api/demo` (for example `GET /api/demo/properties`).

| Method and path | Description |
| :--- | :--- |
| `GET /api/health` | Whether the demo and accounts are on, sign-in settings, contact details, device ingest, signing key id. |
| `POST /api/plot-requests` | Public: book a plot check. Body: `name`, `email`, `state`, `district`, optional `phone`, `country`, `village`, `surveyNumber`, `notes`. |
| `GET`, `POST /api/me/plot-requests` | Owner: their requests to add a plot. |
| `GET /api/properties` | The owner's plots. |
| `GET /api/properties/:id` | One plot. |
| `POST /api/properties/:id/inspection-requests` | Ask for an extra inspection. Body: `{ "notes": "…" }` (up to 500 characters). |
| `GET /api/me` | Who is signed in and their staff role, if any. |
| `GET /api/properties/:id/photos/:photoId` | An inspection photo, for the owner or staff who can see the plot. |
| `POST /api/properties/:id/caveat-renewals` | Ask the advocate to renew (or file) the caveat. |
| `POST /api/properties/:id/incidents` | Camera incident. Requires the device token. Body: `type`, `description`, optional `snapshotSha256`, `capturedAt`. |
| `GET /api/properties/:id/evidence` | Signed evidence records and their Merkle root. |
| `GET /api/properties/:id/dossier` | A signed snapshot of everything on file for the plot. |
| `GET /api/properties/:id/digest?cadence=daily\|weekly&ai=1` | Property Health Report separating routine logs from immediate alerts (optional Groq briefing). |
| `POST /api/properties/:id/digest/send` | Owner: enqueue an immediate Property Health Report email via the outbox. |
| `GET`, `POST`, `DELETE /api/properties/:id/members` | Primary owner: manage co-owner, family viewer, or POA delegates (read-only access). |
| `GET`, `POST`, `DELETE /api/properties/:id/shares` | Primary owner: create/revoke expiring read-only signed dossier share links (`GET /api/shares/:token`). |
| `GET /api/push/vapid-public-key` & `POST/DELETE /api/push/subscriptions` | RFC 8291/8292 Web Push VAPID browser subscriptions. |
| `GET /api/evidence/public-key` | Public key for verifying signatures. |
| `GET /api/staff/properties` | Plots the staff member can see, with owner email and assignments, plus the staff list. |
| `POST /api/staff/properties` | Ops: add a plot for an existing owner account (four corner pegs, land record, team). |
| `POST /api/staff/properties/:id/assignments` | Ops: set the inspector and advocate. |
| `POST /api/staff/properties/:id/photos?pegId=&lat=&lng=` | Ops, inspector: upload a JPEG/PNG/WebP (up to 3 MB) for a peg. |
| `POST /api/staff/properties/:id/inspection-visits` | Ops, inspector: record a visit with uploaded photo ids. |
| `POST /api/staff/properties/:id/registry-checks` | Ops: record a land record check. |
| `POST /api/staff/properties/:id/flagged-mutations` | Ops: flag a mutation application. |
| `POST /api/staff/properties/:id/flagged-mutations/:mutationId/resolve` | Ops, advocate: record the outcome. |
| `POST /api/staff/properties/:id/caveats` | Ops, advocate: confirm a caveat was lodged. |
| `GET`, `POST /api/staff/team`, `DELETE /api/staff/team/:userId` | Ops: list, add or remove staff (database mode only). |
| `GET /api/staff/plot-requests` | Ops: every plot request, newest first. |
| `GET /api/site` | Public: the website's text and settings, as saved in the admin panel. |
| `/api/admin/*` | The admin panel. Not found for everyone who is not signed in to it. |
| `POST /api/demo/properties/:id/registry-checks` | Demo only: simulated check from the owner view. |
| `POST /api/demo/properties/:id/simulate-alert` | Demo only. |
| `POST /api/demo/properties/:id/reset` | Demo only. |

## Deploying to Vercel

Import the repository with the project root as the root directory. `vercel.json` builds the web app into `web/dist`
and routes `/api/*` to the Express app through `api/index.ts`.

Set `DATABASE_URL`, `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `PARIDHI_SIGNING_KEY` and `PARIDHI_DEVICE_TOKEN` in the
Vercel project's environment variables. Use Supabase's transaction pooler connection string, which suits serverless
functions. Without `DATABASE_URL` the deployment serves the website and the demo only. Demo data lives in memory, so
each serverless instance has its own copy and demo changes may not stick between requests.

Link previews need the site's full address. Vercel provides it to the build; on another host, or for a custom domain, set
`PARIDHI_APP_URL` for the build. Also set the address as the **Site URL** in Supabase Authentication.

## Project layout

```
shared/               Types, camera contracts, JSON schema validator and domain rules
assets/logo/          The logo in every version, as SVG and PNG
services/             Express API, admin panel API, IP camera connections, camera store, R2 storage, notification outbox/adapters,
                      control workers, tests, seed/key scripts, device simulator
workers/screener/     5-stage Python screening worker (DPDP masking, liveness, CV gate, ONNX, VLM)
workers/ingest-relay/ HTTP/FTPS vendor camera relay adapter
workers/stream-sampler/ RTSP adaptive jittered frame sampler
web/                  React + Vite + Tailwind website, owner dashboard, staff console and admin panel
api/                  Vercel serverless entry
infra/                Dockerfiles for API, screening worker and ingest relay
supabase/migrations/  Database schema (core tables + camera screening, outbox & evidence chain)
docs/                 Hardware, registry, evidence, ADRs, runbook, roadmap and business notes
```

## Legal notes

Paridhi is not a law firm and the app is not legal advice. Points to confirm with a practising advocate before
launch:

- A caveat under Section 148A CPC is lodged in a civil court. The court must give the caveator notice before passing
  an order on an application, but it does not stop orders being made. It lapses after 90 days, and notice of it must be
  served on the person expected to apply.
- Objections to a mutation before the Tahsildar fall under each state's land records law, not the CPC.
- Signed records show data has not changed since it was signed. In court, electronic records need a certificate under
  Section 63 of the Bharatiya Sakshya Adhiniyam, 2023, signed by the responsible person, and admissibility is for the
  court.
- Camera footage covering neighbouring land or roads involves personal data, so it needs a policy under the Digital
  Personal Data Protection Act, 2023.
- The wording of the warning sign on site should be approved by the local advocate.

## More screenshots

| Editing the website in the admin panel | Signed dossier |
| :---: | :---: |
| ![The website editor](assets/screenshots/admin-website.png) | ![Signed property dossier](assets/screenshots/dossier.png) |

## License

[MIT](LICENSE)
