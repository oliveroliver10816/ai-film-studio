# ai-film-bridge

Control + analytics channel between this server and the Blackwell PC. Cloudflare Worker + D1 on the
Osanix account. No inbound ports on the PC: the agent makes outbound HTTPS calls only.

- Dashboard / API: `https://ai-film-bridge.fleet-fefsba.workers.dev`
- Tokens: `/root/.config/ai-film-bridge.json` (`admin_token` never leaves this box; `agent_token`
  goes into the installer command Bob pastes)
- D1: `ai_film_bridge` / `cee4debf-3432-4662-845a-71c830667e85`

## Install on the PC (Administrator PowerShell, once)

```powershell
$env:AFS_TOKEN='<agent token>'
iwr -useb https://raw.githubusercontent.com/oliveroliver10816/ai-film-studio/main/bridge/agent/install.ps1 | iex
```

Installs to `C:\ai-film-bridge`, registers the `AIFilmBridge` scheduled task (restarts at every
logon), and starts the agent immediately. Re-running it keeps the same `agent_id`, so history stays
on one machine row.

## Deploy / operate

```bash
cd /root/workspace/ai-film-studio/bridge
export CLOUDFLARE_EMAIL=$(python3 -c "import json;print(json.load(open('/root/.config/cloudflare/osanix-fleetview.json'))['email'])")
export CLOUDFLARE_API_KEY=$(python3 -c "import json;print(json.load(open('/root/.config/cloudflare/osanix-fleetview.json'))['api_key'])")
npx wrangler deploy --config ./wrangler.json          # ⚠ --config is mandatory, see below
```

Run a command on the PC:

```bash
AD=$(python3 -c "import json;print(json.load(open('/root/.config/ai-film-bridge.json'))['admin_token'])")
U=https://ai-film-bridge.fleet-fefsba.workers.dev
curl -s -X POST -H "x-admin-token: $AD" -H 'content-type: application/json' \
  -d '{"label":"gpu","command":"nvidia-smi"}' $U/api/enqueue
curl -s -H "x-admin-token: $AD" "$U/api/jobs?limit=5"
curl -s -H "x-admin-token: $AD" "$U/api/job/1"
```

## Endpoints

| Method | Path | Token | Purpose |
|---|---|---|---|
| POST | `/api/register` | agent | announce hostname/OS |
| GET  | `/api/poll?agent=` | agent | claim the next queued job |
| POST | `/api/result` | agent | return exit code + output |
| POST | `/api/stats` | agent | GPU/CPU/RAM/disk heartbeat |
| POST | `/api/render` | agent or admin | one row per generated clip |
| POST | `/api/enqueue` | admin | queue a command |
| POST | `/api/requeue` | admin | reset stuck `running` jobs (`{"id":N}` or all) |
| GET  | `/api/agents` `/api/jobs` `/api/job/:id` `/api/stats/latest` `/api/renders` `/api/ledger` | admin | read |
| POST | `/api/ledger` | admin | record a claim (`{"rows":[…]}` accepted) |
| GET  | `/` | admin (in-page) | dashboard |

## Traps found while building this — do not undo

- ⚠ **Deploy only with `--config ./wrangler.json`.** The parent `/root/workspace/wrangler.jsonc`
  hijacks the deploy otherwise.
- ⚠ **`workers.dev` throttles rapid calls from this datacenter IP** with a plain-text
  `error code: 1042` body and a misleading status. Rapid-fire curl checks return nonsense codes
  (404 where the worker demonstrably returns 403). Space API checks ~6 s apart, and never diagnose
  the worker from a burst.
- ⚠ **A newly deployed route takes a few seconds to propagate** — `/api/requeue` 404'd immediately
  after deploy and worked on retry. Retry once before debugging.
- ⚠ **`$env:TEMP` is not guaranteed** in every context the Task Scheduler can start the agent in.
  A null TEMP silently broke every job in testing; the agent now uses `C:\ai-film-bridge\work`.
- ⚠ **`Start-Process -WindowStyle` is Windows-only.** The agent uses `-NoNewWindow`, which works on
  both, so the Linux test copy exercises the real code path unmodified.
- ⚠ **`if/else` cannot sit inside a PowerShell 5.1 hashtable literal.** Compute first, assign after.
- ⚠ **One failed `Get-CimInstance` used to skip registration entirely** — every stat source is now
  guarded on its own so a broken WMI never costs us the GPU numbers.
- ⚠ **A job that dies without posting a result would sit on `running` forever** and the dashboard
  would lie about what the machine is doing. Two guards: the agent always posts a result, and the
  worker requeues anything past `timeout_s + 120` on the next poll.
- ⚠ **`Start-Process -PassThru` loses the exit code.** Windows PowerShell disposes the process
  handle on exit, so `$p.ExitCode` throws *"Process was not started by this object"* and every
  successful job came back with no exit code — reported as `failed` despite complete output.
  **Touch `$p.Handle` right after starting** to cache it. (`WaitForExit()` untimed after the timed
  overload is also required, but on its own it does not fix this.)
- ⚠ **`raw.githubusercontent.com` serves a stale cached file for minutes after a push.** A `?cb=`
  query does not bust it. **Pin the commit SHA in the URL** when pushing an agent update.
- Output is capped at 180,000 characters per stream and the footer **states** what was dropped —
  never a silent slice.

## Tested (2026-07-31, against the live worker)

Ran the real `agent.ps1` on this box under `pwsh` (only `$Root` and the executable path swapped;
diffed to prove nothing else changed):

- round trip, exit 0, output returned
- non-zero exit preserved (exit 3) with stderr captured separately
- 2,388,894 chars of stdout → stored 180,092 with an explicit cap footer
- 15 s timeout → process killed, `exit -9`, marked in stderr
- orphaned `running` jobs recovered via `/api/requeue`
- token separation: agent token gets 403 on every admin endpoint, admin token gets 403 on
  `/api/poll`, no token gets 403
- dashboard: 0 console errors, no horizontal overflow at 1440 and 390

## The upload link (added 2026-08-01)

Bob generates images on a different machine from the Blackwell, so files needed a route in.
`uploader/uploader.py` runs on the PC and writes into `D:\aifilm\inbox\{cast,keyframes,voice}`;
a Cloudflare quick tunnel exposes it; the worker's `/inbox?k=<upload_token>` redirects to whatever
hostname the tunnel currently has. Scheduled task `AIFilmInbox` brings both back at logon.

- ⚠ **R2 is not enabled on this Cloudflare account** (`code: 10042`) — that is why storage sits on
  the machine itself rather than in a bucket. The result is better: no size cap, no copy in between.
- ⚠ **Quick-tunnel hostnames are random and change on every restart.** Never hand out the
  `trycloudflare.com` URL directly; hand out `/inbox?k=…`, which follows it.
- ⚠ **Raw `PUT` beats multipart here** — `cgi` was removed in Python 3.13, and the filename in the
  URL plus the File object as the body needs no parser at all.
- ⚠ Write to `.part` and rename on completion, or a dropped connection leaves a truncated file that
  looks finished.
- ⚠ **PowerShell backtick line-continuations do not survive an unquoted bash heredoc** — they came
  through empty and `cloudflared` launched with no arguments at all, so no tunnel was created while
  the job still reported success. Use splatting (`@args`) for multi-line `Start-Process` calls.

## Live view (added 2026-08-01)

The dashboard's top panel shows what the machine is doing **right now**, refreshed every 2 s.
Agent 1.0.7 posts to `/api/live` every ~4 s *while a job runs* — the wait loop was cut from 30 s
slices to 4 s for this.

A job describes itself by writing `D:\aifilm\logs\current.json`:

```json
{ "task": "download", "item": "qwen_image_edit_2511_bf16.safetensors",
  "source": "huggingface.co/Comfy-Org/Qwen-Image-Edit_ComfyUI",
  "dest": "D:\\aifilm\\comfy\\ComfyUI\\models\\diffusion_models\\qwen...safetensors",
  "total_bytes": 40854781952 }
```

Everything else is measured by the agent: bytes written so far (it stats `dest`), transfer rate
(delta between samples), the last 24 lines of the job's output, and a GPU snapshot. The panel then
shows verb + item, source, destination, a progress bar, MB/s and ETA.

⚠ **Any long-running job should write `current.json`** or the panel can only show the label,
elapsed time, GPU and output tail. The agent deletes the file when the job ends.

⚠ **`Promise.all` on the dashboard turned one throttled call into a total failure**, which is what
made Refresh look broken — it fired correctly every time but a single `1042` blanked the result.
Now `Promise.allSettled`, each panel updates independently, and the header states how many calls
were throttled. The button also disables itself and says *refreshing…* so it visibly does something.

⚠ **`if/else` inside a PS 5.1 hashtable literal parses fine under pwsh 7**, so the Linux parse check
does NOT catch it. It was reintroduced while writing the live payload and caught by eye. Resolve
values into variables first, always.

## Text safety — moving prompts to the machine (settled 2026-08-01)

Three separate hazards, found in order, each masking the next. All three are now handled.

1. ⚠ **Windows PowerShell 5.1 reads a `.ps1` with no BOM as ANSI.** A UTF-8 job script full of
   typographic punctuation arrived corrupted and failed to parse. Agent ≥1.0.8 writes job scripts
   as **UTF-8 with BOM**.
2. ⚠ **PS 5.1 writes redirected stdout in the console/OEM codepage** and best-fit maps what it
   cannot encode — an em-dash came back as `-`, curly quotes as straight, an arrow as nothing.
   Agent ≥1.0.9 prepends
   `$OutputEncoding = [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false`
   to every job. Verified round-trip: `— “ ” → ° é ⭐ 원수` all survive.
3. ⭐⭐ **PowerShell's parser treats `‘ ’ “ ”` as STRING DELIMITERS.** This is not an encoding
   problem — the bytes arrive perfectly — the parser simply ends the string early. Our shot
   prompts and voice-delivery notes are full of curly quotes, so **prompt text must never be
   embedded in a PowerShell string literal**, not even a here-string.

⭐ **THE RULE: any arbitrary text (prompts, workflow JSON, scripts) travels base64-encoded and is
decoded on the machine.** Parser-proof for any content:

```powershell
$txt = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('<base64>'))
[IO.File]::WriteAllText($path, $txt, (New-Object Text.UTF8Encoding($false)))
```

Verified end to end with a real prompt containing `— “ ” ‘ ’ ° →`: 156 characters in, 156 out,
SHA-256 identical. Do not go back to inline string literals for prompt text.

## Dashboard rebuild (2026-08-04, build 2026-08-04.3)

Bob's list, and what each fix actually was:
- ⚠️ **"Nothing changed"** — the HTML response carried **no `cache-control`**, so the browser kept
  serving a cached build after every deploy. Two rounds of changes looked like they never shipped.
  Now `no-store, no-cache, must-revalidate` + a visible `build` stamp next to the clock, so we can
  always tell which build is loaded.
- **Working progress bar.** Two sources, and the panel says which one it is using:
  1. **Live** — `driver.py` now opens ComfyUI's websocket and reports real sampler steps
     (`step 7 of 20`), stage, the exact model filename and an ETA, POSTing to `/api/progress`
     (agent token) every ~4 s. New `render_progress` table, created lazily.
  2. **Estimated** — any other running job gets a bar from the **median of the last 7 long jobs
     measured on this box**, falling back to the job's timeout.
  ⚠️ The first version of that query filtered `command LIKE '%driver.py%'` and **crashed the worker
  with a 1101** — our render commands embed multi-KB base64 payloads and the scan blew the limit.
  Never LIKE-scan `command`; key off `timeout_s`/duration instead.
- **"ELAPSED XXXs RUNNING --" is gone.** The panel is now a grid: stage · sampler step · time spent ·
  time remaining · finishing-at clock · output spec · video model · text encoder.
- **Theme.** Light by default, dark on a toggle (`data-theme` on `<html>`, persisted). Every hardcoded
  colour moved to a variable so both modes are real, not an inverted filter.
- **Full-bleed width**, rounded surfaces, shadows, chips.
- **Model named properly** — a hero panel above the fold with all four checkpoint filenames, runtime,
  card, output spec and sampler settings.
- **Claim ledger** moved into a `<details>` drawer with a one-line explanation of what it is for.
- **Command-sending REMOVED** — textarea, quick buttons, `send()` and `qk()` all deleted. The bridge
  is now read-only from the browser; work is queued from the server side only.
- `/api/cancel` added (admin) so queued jobs can be pulled without waiting them out.

## GALLERY (added 2026-08-07)

Bob: *"All videos that get generated must be shown in a gallery here in bridge, and I must be able to
play them from the BEAST machine ... Make sure the speed isn't compromised. I don't want to put these
videos anywhere else!!"*

**`/gallery`** — grid of every mp4 in `D:\aifilm\out\videos` on the Beast, newest library number
first, with a native browser player (play/pause/scrub/volume/fullscreen) and a download button.
Reached from the **Gallery** button on the bridge header, which hands the admin key over in the URL
fragment so it never lands in a server log.

**Why it is fast.** The Beast has no inbound port, only a Cloudflare quick tunnel. Proxying every
play through a home uplink would be exactly the speed problem to avoid, so `/v/<name>.mp4` is
**edge-cached**: the first play pulls the file from the Beast once, every play after that is served
from Cloudflare's cache in the viewer's own region. Measured on a 15.5 MB clip: **cold 2.0 s, warm
0.4 s — 5.6x.** Range requests return 206 so the scrub bar works.

⚠ **R2 is NOT enabled on this account** (`10042 Please enable R2 through the Cloudflare Dashboard`)
and enabling it needs a dashboard click. R2 would be the textbook store and is a drop-in replacement
for the origin fetch here, but this design needs nothing enabled.

⚠ **Do NOT buffer the file to slice ranges.** The library files are **27-41 MB** (the processing job
upscales to 1080x1920 CRF 18), not the 5-6 MB of the raw masters. `arrayBuffer()` plus a clone for
the cache write lands near the 128 MB Worker memory ceiling. It streams, and the Cache API serves
the 206s.

### Three bugs found while building it, all caught by testing rather than reading
1. `adminOK(req, env, url)` takes **three** args; calling it with two threw on every request and the
   route fell through to the catch-all 404 — which reads exactly like "route not deployed".
2. `uploader.py` authenticates on **`?t=`**, not `?token=`. Sending the wrong parameter name came
   back `403 bad token`, which reads exactly like a token mismatch and sent me looking at secrets.
3. The first version did `if (r.ok) items = await r.json()` with no else, so an upstream 403 returned
   an **empty gallery and no error** — identical on screen to "no videos yet". Never swallow the
   upstream failure; same class as the ComfyUI SSL swallow in `driver.py`.

Also fixed after the first verify pass: the download header was only applied on a cache MISS (a cache
hit returned early and behaved like play), and the sort was alphabetical, which put `WINDOW` above
`WELDER` instead of newest-first — it now sorts on the four-digit library number.

## IMAGES PAGE (added 2026-08-08)

Bob: *"I want you to put the image on the Bridge too. And they should be on another page like
/images and gallery on /gallery ... so that I can collect them from a different pc if needed."*

**`/images`** — square grid of every still in `D:\aifilm\out\stills`, newest first, click for a
full-size lightbox, per-image download, and a **Download all** button. Reached from the **Images**
button on the bridge header, or from the Videos page and back. Same edge-cache design as `/v/`:
`/i/<name>.jpg` pulls from the Beast once and is served from Cloudflare thereafter — measured
**0.5 s cold, 0.06 s warm**.

⚠ **Download all is SEQUENTIAL with a 700 ms gap.** A browser silently drops a burst of simultaneous
downloads, so firing 50 at once quietly loses most of them; the button walks them one at a time and
reports progress.

### ⚠⚠ THE UPLOADER'S LISTING CAPS AT 200 FILES SORTED BY SIZE
`uploader.py`'s `/api/outputs` does `items.sort(key=-bytes)` then `items[:200]`. Once the library
reached 92 videos, the older project folders pushed **14 of 31 stills below the cutoff** and the page
showed 17 — which is indistinguishable from "only 17 exist". A capped listing that silently drops
rows is worse than an error.

**Fix:** a manifest at `stills/_index.json`, rewritten after every still is extracted, is now the
authority; the capped listing is only a fallback, and `/api/images` reports which one it used in a
`source` field. The same cap will eventually bite the VIDEO gallery too — 92 videos are safely at the
top of a size-sorted list today, but that is luck, not design.

## THUMBNAILS ARE NOW AUTOMATIC
The v16 batch shipped with no posters because the backfill had already run. Every batch's processing
job now generates its own thumbnails for anything missing, so a new batch can never again arrive
without them. Verified: **92 videos, 92 thumbnails.**

## ⭐ SESSION LOGIN — replaces the `#k=TOKEN` scheme (2026-08-08)

Bob: *"I should be able to open the bridge properly without the token. Make the logins more secure
and more better!! ... I'm trying to open /gallery, but it says: Add your admin key to the address as
#k=YOUR_TOKEN. Well, I don't think this is the right way to do it, or no?"*

He is right, and the old scheme was worse than it looked. A token in the URL fragment is readable by
any script on the page, survives in browser history and in anything that logs a URL, and had to be
pasted by hand on every device.

**`/login`** takes the key once over HTTPS and issues a signed session cookie:
- **HttpOnly** — page JavaScript cannot read or leak it
- **Secure + SameSite=Strict** — never over http, never on a cross-site request
- **the expiry is inside the HMAC**, so editing the cookie to extend it invalidates the signature
- HMAC-SHA256 keyed with the admin secret — unforgeable without it; 14-day life
- a **constant-time** password compare plus a deliberate ~1.2 s delay on a wrong key, so an online
  guessing attack is impractical with no state to keep
- `/logout` clears it; the header/`?k=` paths still work so curl and the queue scripts are unaffected

`/gallery` and `/images` now **302 to `/login?next=…`** instead of printing an instruction, and the
media routes authenticate from the cookie — which is why `<img src>` and `<video src>` no longer
carry a token at all. **Verified: wrong key 401 after 1.3 s, correct key sets a Secure+HttpOnly
cookie, and a 15 MB video streams with no token anywhere in the URL.**

## AUTOMATIC THUMBNAILS
Every batch's processing job already makes its own posters. Anything that arrives another way is now
caught too: **`/api/gallery` compares the video list against the thumbnail manifest and enqueues a
sweep when something is missing** — idempotent, and only when one is not already pending, so
refreshing cannot flood the queue. The sweep also rewrites both manifests.

## GALLERY: SELECT AND DOWNLOAD
Checkbox on every card, **Select all** / **Clear selection**, and **Download N selected**.
⚠ Downloads are **sequential with a 1.5 s gap** — a browser silently drops a burst of simultaneous
downloads, and these files are 30-40 MB each.

## /images FIT
The square frame used `object-fit: cover`, which fills the box by cutting the overflow off — so a
1:1 image was being cropped by its own 1:1 frame whenever the grid cell was not exactly square. Now
`contain`, so the whole picture always shows.

## ⚠ WRANGLER DEPLOYS TAKE ~5-10 s TO PROPAGATE
Three separate times a route tested 404 immediately after `wrangler deploy` and 200 a few seconds
later. **Wait before testing, or a working route looks broken and sends you debugging the wrong
thing.**

## ⚠⚠ THE SIZE-SORTED LISTING WAS BIASED AGAINST 1:1 (2026-08-08)

Bob: *"the images in /images show only 9:16 and I told you that we only need 1:1. what's happening?"*

Measured: **13 of 13 images being served were 9:16 and ZERO were 1:1**, while 18 square stills sat on
disk. Two causes compounding, and the second is the one that matters:

1. They were leftovers from before the 1:1 switch, and
2. ⭐ **the uploader's 200-item listing sorts by SIZE, so it is systematically biased against square
   images.** A 1080x1920 still is ~1.8x the bytes of a 1080x1080 one, so **every square image loses
   that cut to a portrait one**. The 1:1 files that had already rendered were being hidden by the
   very cap the manifest was written to fix — and the manifest job was queued BEHIND the batch, so
   it had not run yet.

**A capped listing does not fail randomly. It fails in whatever direction the sort key points**, and
here the sort key was correlated with exactly the property being filtered on. That is why the
symptom read as "the pipeline is still making 9:16" when it was not.

Fixed three ways so it cannot recur:
- the 13 non-square stills were **deleted by reading each JPEG's own SOF header**, not by filename —
  filenames could not be trusted, because the 1:1 rerun overwrites the same names the 9:16 run used
- the manifest is now written and `/api/images` reports `source: manifest`
- ⭐ **the still-extraction step now asserts the shape and refuses to write a non-square file**, so a
  stray 9:16 can never reach the folder again whatever a recipe says

**Verified after: 18 of 18 served images are 1:1, zero non-square.**

## ⚠️ THE VIEWS WERE A FLEX HACK, NOT A DESIGN — REBUILT 2026-08-08

Bob: *"the VIEW feature ... is just so fucking shit ... I told you specifically that you need to use
the setup like we have in Windows, but look at what you did instead?"* And: *"The image names in
/images webpage are not visible and hide behind the card."*

Both complaints were the same root cause. I bolted the views on by overriding a few flex properties
on the existing card instead of designing three layouts. The card's bottom bar then held **four**
items in one flex row — name, size, download link, timestamp — and in a 240px column the name is the
only one that can shrink, so it collapsed to nothing. **The name disappearing was not a z-index or
overflow bug; it was four things fighting for one row.**

**Rebuilt as three real layouts**, each with its own grid, driven by a `body.v-*` class:

| view | layout |
|---|---|
| **Large icons** | tile grid, poster on top, **name on its own full-width line**, meta beneath it |
| **List** | compact multi-column rows, 30px icon + name only — Explorer's List, not a stack of cards |
| **Details** | a real table: sticky header row and aligned columns — **Name · Date modified · Type · Size** — using `display:contents` so one card element lays out as table cells |

Also fixed while in there:
- **playback is a modal now**, not an inline element swap — an inline swap only made sense in the
  icon grid and broke the layout in the other two views
- selection checkboxes appear on hover (and stay while anything is selected) rather than sitting on
  the poster permanently
- one shared CSS/JS body for both pages, generated from one source, so they cannot drift apart —
  drift is what produced the duplicate-`when` SyntaxError that blanked the gallery
- `title` on every card, so the full name is available even when the column truncates it

**Verified after deploy:** 92 videos and 38 images all timestamped, a 15 MB download in 0.4 s, and a
12-card preview grid in **291 KB / 0.8 s**.
