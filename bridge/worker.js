// ai-film-bridge — control + analytics channel between this server and the Blackwell PC.
//
// Two tokens, deliberately unequal:
//   AGENT_TOKEN — ships inside the installer on Bob's PC. Can register, poll, and post results.
//                 It CANNOT read another machine's job history or the ledger.
//   ADMIN_TOKEN — stays on this server. Enqueues work and reads everything.
//
// Output is never silently shortened: if a job's stdout is capped, `truncated` is set and the
// footer states the original byte count.

const MAX_OUT = 180_000; // chars kept per stream

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

const now = () => Math.floor(Date.now() / 1000);

function cap(s) {
  if (typeof s !== "string") return { text: "", cut: 0 };
  if (s.length <= MAX_OUT) return { text: s, cut: 0 };
  const kept = s.slice(0, MAX_OUT);
  return {
    text: kept + `\n\n[BRIDGE] output capped: kept ${MAX_OUT} of ${s.length} characters (${s.length - MAX_OUT} dropped from the tail).`,
    cut: s.length,
  };
}

function agentOK(req, env) {
  const t = req.headers.get("x-agent-token");
  return !!t && !!env.AGENT_TOKEN && t === env.AGENT_TOKEN;
}
function adminOK(req, env, url) {
  const t = req.headers.get("x-admin-token") || url.searchParams.get("k");
  return !!t && !!env.ADMIN_TOKEN && t === env.ADMIN_TOKEN;
}


// The thumbnail sweep, run on the render machine. Idempotent: it only touches videos with no
// poster, and it rewrites both manifests so the bridge never has to rely on the uploader's
// 200-item size-capped listing.
const THUMB_SWEEP = String.raw`
$fm='D:\aifilm\tools\ffmpeg\bin\ffmpeg.exe'; if (-not (Test-Path $fm)) { $fm='ffmpeg' }
$vid='D:\aifilm\out\videos'; $th='D:\aifilm\out\thumbs'; $st='D:\aifilm\out\stills'
New-Item -ItemType Directory -Path $th -Force | Out-Null
$made=0
Get-ChildItem $vid -Filter *.mp4 | ForEach-Object {
  $d = Join-Path $th ($_.BaseName + '.jpg')
  if (-not (Test-Path $d)) {
    & $fm -y -v error -ss 5 -i $_.FullName -frames:v 1 -vf "scale=540:-2" -q:v 4 $d
    if ($LASTEXITCODE -eq 0) { $made++ }
  }
}
$ti = Get-ChildItem $th -Filter *.jpg | ForEach-Object { @{ name = $_.Name; bytes = [int]$_.Length; mtime = [int][double]::Parse((Get-Date $_.LastWriteTimeUtc -UFormat %s)) } }
@{ thumbs = @($ti) } | ConvertTo-Json -Depth 4 -Compress | Set-Content -Encoding UTF8 "$th\_index.json"
if (Test-Path $st) {
  $si = Get-ChildItem $st -Filter *.jpg | ForEach-Object { @{ name = $_.Name; bytes = [int]$_.Length; mtime = [int][double]::Parse((Get-Date $_.LastWriteTimeUtc -UFormat %s)) } }
  @{ stills = @($si) } | ConvertTo-Json -Depth 4 -Compress | Set-Content -Encoding UTF8 "$st\_index.json"
}
"thumbs made=$made total=" + @($ti).Count
`;

/* SULPHUR library (Bob, 2026-10-08: every video shows on the bridge in its own folder;
   Sulphur gets its own folder + page). Beast Studio writes Sulphur clips to out\sulphur;
   this makes their posters in out\sulphurthumbs, exactly as the senior sweep does. */

/* ANIME library (Bob, 2026-09-29: "PUT ALL THESE FIGHT VIDEOS IN DIFFERENT FOLDER AND DIFFERENT PAGE
   ON BRIDGE BY NAME ANIME"). The fight clips are rendered by minimax-h3/fight/*_queue.py whose process
   job still lands them in out\senior as fight_<key>_1080.mp4. This job MOVES every fight_*.mp4 from
   senior into out\anime, makes the posters, and writes out\anime\_index.json — the listing /api/anime
   reads. The inbox's /api/outputs only walks four fixed folders, so the index file is how a new
   folder is listed without touching the uploader on the Beast. /api/anime re-queues this job itself
   (priority 1) whenever a fight_ clip is still sitting in senior. */

/* ═══════════════════════════════════════════════════════════════ STUDIO ═══
   Bob, 2026-09-22: "CREATE A PANEL/DASHBOARD SO THAT I CAN OPEN IT ON MY BEASTY
   AND USE IT TO PUSH VIDEOS GENERATION ... PROMPT INSERTION, VIDEO QUALITY
   SELECTION, DURATION OF VIDEO ... WE'RE MOVING THIS SETUP FROM CLAUDE-ONLY TO
   USER BASED TOO ... I MUST BE ABLE TO GO TO THAT URL, AND WRITE PROMPTS AND
   SEND FOR RENDER."

   Everything in this block is a PORT, not a new design. minimax-h3/stunt/
   stunt_queue.py is how a render is queued today, and this reproduces it
   statement for statement: the same ComfyUI API graph (14 nodes, same ids),
   the same base64-into-PowerShell hop, the same THREE jobs in the same order
   (render -> process -> cool), the same paths, the same timeouts (7200/1200/
   500), the same crop rule, the same loudnorm, and the same output name
   stunt_<key>_1080.mp4 in D:\aifilm\out\senior — which is why a clip queued
   from the panel appears on /senior beside the ones the script queued, with a
   poster, and needs no new library, no new stream route and no new sweep.

   ⚠ Windows paths are written with String.raw on purpose, and it bites in TWO
   different ways depending on the letter that follows the backslash. In an
   ordinary JS string an unrecognised escape silently DROPS the backslash, so
   "D:\aifilm\out\senior" becomes D:aifilmoutsenior and the job fails on a
   directory that does not exist; and where the letter happens to be b, f, t or
   v it becomes a control character instead, so "...\bin\ffmpeg.exe" carries a
   real U+0008. (The same mistake in the PYTHON queue script produced D: + BEL
   and broke the first senior-folder move job.) The self-check at the bottom of
   this block tests for both — the named-path list catches the first, the
   control-character test catches the second — and both were proved able to
   fire before this shipped.
   ⚠ The cool command contains a literal PowerShell "${t}". It is written as a
   plain single-quoted JS string, never a template literal, or JS would try to
   interpolate it. */

const STUDIO_HOST   = "BOBS";                         // beastguard.BEAST_HOST (Beast renamed from DESKTOP-SFLR7D9 on 2026-10-01)
const STUDIO_AGENT  = "desktop-sflr7d9-4b9f";         // stunt_queue.BEAST
const STUDIO_PROJ   = String.raw`D:\aifilm\projects\minimax-h3`;
const STUDIO_PYTHON = String.raw`D:\aifilm\comfy\python_embeded\python.exe`;
const STUDIO_FFMPEG = String.raw`D:\aifilm\tools\ffmpeg\bin\ffmpeg.exe`;
const STUDIO_RAWDIR = String.raw`D:\aifilm\out\video`;       // SaveVideo filename_prefix "video/"
const STUDIO_OUTDIR = String.raw`D:\aifilm\out\rtx6000\senior`;      // the senior library, PRO 6000 (8188)
const STUDIO_THDIR  = String.raw`D:\aifilm\out\rtx6000\seniorthumbs`;
const STUDIO_FPS = 24;

/* The three blocks an H3 prompt is written in (minimax-h3/stunt/prompts/*.txt).
   A prompt missing one still renders, so this WARNS and never blocks. */
const STUDIO_BLOCKS = ["integrated_multimodal_description", "overall_soundscape",
                       "non_diegetic_music"];
const STUDIO_TEMPLATE =
  "integrated_multimodal_description: \n\noverall_soundscape: \n\nnon_diegetic_music: N/A\n";

/* QUALITY as named presets, because "640x1152 at 14 steps" is not a choice
   anyone should have to make standing in front of an audience. */
const STUDIO_PRESETS = [
  { id: "draft",    label: "Draft",    width: 576, height: 1024, steps: 12,
    note: "roughest. for checking a scene reads at all" },
  { id: "standard", label: "Standard", width: 640, height: 1152, steps: 14,
    note: "the everyday setting", recommended: true },
  { id: "high",     label: "High",     width: 768, height: 1344, steps: 20,
    note: "the setting the delivered clips were rendered at" },
  { id: "max",      label: "Max",      width: 768, height: 1344, steps: 25,
    note: "slowest. more steps, same canvas" },
];

/* DURATION. Frames are what the model takes; seconds are what a person means.
   ⚠⚠ EVERY COUNT HERE SITS ON H3's FRAME GRID. The ComfyUI node declares
   `io.Int.Input("length", default=124, min=5, max=3600, step=17)`, i.e. 17k+5,
   and an off-grid value is NOT refused — it is silently snapped UP. 242 and
   480 were both off it ((242-5)/17 = 13.94, (480-5)/17 = 27.94), so the clip
   would not have been the length the panel promised or the length the ETA was
   computed from. 243 and 481 are the grid's own neighbours, and 481 is the
   count this rig has actually rendered at 20 s (minimax-h3 queue_v30.py).
   ⚠ 481 frames is still PAST the range MiniMax trained H3 on (about 124-362),
   so the 20s option carries a visible warning. */
const STUDIO_DURATIONS = [
  { id: "5",  seconds: 5,  frames: 124 },
  { id: "10", seconds: 10, frames: 243 },
  { id: "15", seconds: 15, frames: 362, recommended: true },
  { id: "20", seconds: 20, frames: 481,
    warn: "past the trained range (about 124-362 frames) - it may drift or repeat" },
];

/* ⭐ THE ETA CONSTANT, read off THIS bridge's own completed jobs (the `jobs`
   table, 2026-09-22), not timed by hand and not carried over from a note:
     640x1152 x 362f x 14 steps = 13.87 min  (median of 53 renders, 812-972 s) -> 3.71e-9
     640x1152 x 480f x 10 steps = 16.47 min  (median of 5 renders,  971-994 s) -> 4.65e-9
     768x1344 x 362f x 20 steps = 34.52 min  (job 5611, 2071 s)                -> 4.62e-9
   ⚠ They do NOT agree to within 8%. The constant climbs with pixel count —
   attention is quadratic in tokens — and 896x1600 x362f x20 (job 5614) measured
   64.30 min = 6.20e-9. One constant is still the right shape for a panel
   offering three canvases, but it is a +-14% instrument, and it is always
   spoken as "about". 4.2e-9 is the value that minimises the worst of the three
   (+13.1% / -9.8% / -9.1%); the old 4.28e-9-era 16.0 min figure for the first
   point was never a measurement of this machine and the self-check passed
   against it. */
const STUDIO_ETA_K = 4.2e-9;      // minutes per (w x h x frames x steps)
/* ⚠ BOTH OF THESE ARE MEASURED, and both used to be wrong in the direction
   that mattered: they are what answers "in how many minutes will my next
   prompt be ready". */
const STUDIO_PROCESS_MIN = 0.05;  // 3 s - median of 108 completed process jobs (2-4 s).
                                  // ffmpeg crop/scale to 1080x1920 + loudnorm + poster.
const STUDIO_COOL_MIN = 6.5;      // 393 s - median of 106 cool jobs (392-394 s). Straight
                                  // after a render it has never exited early, so the
                                  // 26 x 15 s loop's own cap IS the number, not a worst case.
/* A render queued by stunt_queue.py carries no row here, so its size is
   unknown. Its own defaults are 768x1344 x 362f x 20 steps — use exactly that
   rather than an invented number, and say so in the basis line. */
const STUDIO_OTHER_RENDER_MIN = STUDIO_ETA_K * 768 * 1344 * 362 * 20;

function studioRenderMin(w, h, frames, steps) {
  return STUDIO_ETA_K * w * h * frames * steps;
}
/* "about M minutes": under 10 minutes half-minutes matter, above it they do not. */
function studioRound(m) {
  if (!isFinite(m) || m <= 0) return 0;
  return m < 10 ? Math.max(1, Math.round(m * 2) / 2) : Math.round(m);
}

function studioSlug(s) {
  return String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "").replace(/-+$/, "").slice(0, 20);
}
/* ═══════════════ GPU LIBRARY LAYOUT (Bob, 2026-10-08 — final) ═══════════════
   D:\aifilm\out\rtx6000\{test,senior,anime,images,sulphur}  + <page>thumbs beside each
   D:\aifilm\out\rtx5090\{test,senior,anime,images,sulphur}  + <page>thumbs beside each
   Every library page lists BOTH GPU folders; each item carries gpu:"rtx6000"|"rtx5090".
   out\videos (the Videos page) is NOT part of this and is untouched.

   LIB_SWEEP is the one self-healing job for all of it (it replaced the four per-folder
   thumb sweeps and the anime sync). Queued by any /api/<library> read that sees a stray
   or a missing poster; pinned to the Beast; idempotent:
     1. SAFETY NET — any file in the OLD flat folders out\{test,senior,anime,stills,sulphur}
        is MOVED (never copied). GPU (fixed 2026-10-08 after it filed two Sulphur renders under
        RTX 6000): test/anime/stills -> rtx6000; sulphur -> rtx5090; sul_* anywhere -> rtx5090;
        names in D:\aifilm\logs\gpu5090_files.txt -> rtx5090; out\senior ONLY when Beast Studio's
        state (records[].file/.gpu) names the card (fight_* = fight_queue.py, 8188 -> rtx6000) —
        otherwise the file is LEFT, listed in out\_sweep_left.json and shown as GPU ? on its page.
        sul_* already filed under rtx6000\<page> is moved to rtx5090\<page>. stills -> images;
        fight_* found in senior -> anime (Bob's 2026-09-29 anime rule). Its poster moves with
        it from the old thumbs folder. A name already at the destination is never overwritten.
     2. fight_*.mp4 in rtx*\senior -> rtx*\anime (same rule for the new layout).
     3. posters for anything still without one (video: frame at 5 s, else frame 0, 540 wide;
        images: 420 wide preview).
   $DRY=$true prints the plan (counts per destination) and touches nothing. The first
   migration was run from this exact text with $DRY first.
   ⚠ PowerShell names are case-INSENSITIVE: $p and $P are one variable, so a loop
   foreach ($p in $P) destroys its own list (caught by the dry run, 2026-10-08). ⚠ No backtick and no dollar-brace
   anywhere in here: this is a JS template literal. */
const LIB_GPUS = ["rtx6000", "rtx5090"];
const LIB_SWEEP = String.raw`
$DRY=$false
$ErrorActionPreference='Continue'
$fm='D:\aifilm\tools\ffmpeg\bin\ffmpeg.exe'; if (-not (Test-Path $fm)) { $fm='ffmpeg' }
$O='D:\aifilm\out'
$GPULIST=@('rtx6000','rtx5090'); $PAGELIST=@('test','senior','anime','images','sulphur','robowars','heartwarming','maletest')
$pmap=@{ test='test'; senior='senior'; anime='anime'; stills='images'; sulphur='sulphur' }
$tmap=@{ test='testthumbs'; senior='seniorthumbs'; anime='animethumbs'; stills='sthumbs'; sulphur='sulphurthumbs' }
$set=@{}
$lst='D:\aifilm\logs\gpu5090_files.txt'
if (Test-Path $lst) { Get-Content $lst | ForEach-Object { $k=$_.Trim().ToLower(); if ($k) { $set[$k]=1 } } }
foreach ($g in $GPULIST) { foreach ($p in $PAGELIST) { foreach ($d in @((Join-Path $O ($g + '\' + $p)), (Join-Path $O ($g + '\' + $p + 'thumbs')))) {
  if (-not $DRY) { New-Item -ItemType Directory -Force -Path $d | Out-Null } } } }
$studio=@{}
foreach ($sf in @('D:\aifilm\out\beast-studio-state.json') + @(Get-ChildItem 'D:\aifilm\tools\beast-studio' -Filter '*state*.json' -EA SilentlyContinue | ForEach-Object { $_.FullName })) {
  if (-not (Test-Path -LiteralPath $sf)) { continue }
  try {
    $sj = [IO.File]::ReadAllText($sf) | ConvertFrom-Json
    foreach ($pr in $sj.records.PSObject.Properties) { $rv = $pr.Value
      if ($rv.file -and ('6000','5090' -contains [string]$rv.gpu)) { $studio[([string]$rv.file).ToLower()] = 'rtx' + [string]$rv.gpu } }
  } catch { 'STATE unreadable ' + $sf }
}
'STATE records with gpu: ' + $studio.Count
$left=@()
$cnt=@{}; $moved=0; $tmoved=0; $skip=0; $made=0
function Bump($k) { if ($script:cnt.ContainsKey($k)) { $script:cnt[$k]++ } else { $script:cnt[$k]=1 } }
function MoveOne($src, $dst) {
  if (Test-Path -LiteralPath $dst) { return $false }
  if ($script:DRY) { return $true }
  try { Move-Item -LiteralPath $src -Destination $dst -ErrorAction Stop; return $true } catch { return $false }
}
function Relocate($f, $fromThumbDir, $gpu, $page, $isStill) {
  $dst = Join-Path $script:O ($gpu + '\' + $page + '\' + $f.Name)
  if (MoveOne $f.FullName $dst) {
    $script:moved++; Bump ($gpu + '\' + $page)
    $tn = $null
    if ($f.Extension -eq '.mp4') { $tn = $f.BaseName + '.jpg' } elseif ($isStill) { $tn = $f.Name }
    if ($tn) {
      $ts = Join-Path $fromThumbDir $tn
      if (Test-Path -LiteralPath $ts) {
        if (MoveOne $ts (Join-Path $script:O ($gpu + '\' + $page + 'thumbs\' + $tn))) { $script:tmoved++ }
      }
    }
  } else { $script:skip++; 'SKIP ' + $f.FullName + ' -> ' + $dst }
}
foreach ($old in @('test','senior','anime','stills','sulphur')) {
  $src = Join-Path $O $old
  if (-not (Test-Path $src)) { continue }
  foreach ($f in @(Get-ChildItem -LiteralPath $src -File -EA SilentlyContinue | Where-Object { $_.Name -ne '_index.json' })) {
    $page = $pmap[$old]
    if ($old -eq 'senior' -and $f.Name -like 'fight_*') { $page = 'anime' }
    # GPU, most certain source last so it wins: folder default < Studio state < sul_ < the 5090 list.
    # out\senior is written by Beast Studio on EITHER card: no default, never guessed.
    $gpu = $null
    if ($old -eq 'sulphur') { $gpu = 'rtx5090' } elseif ($old -ne 'senior') { $gpu = 'rtx6000' }
    if ($old -eq 'senior' -and $f.Name -like 'fight_*') { $gpu = 'rtx6000' }   # fight_queue.py renders on 8188 only
    if ($studio.ContainsKey($f.Name.ToLower())) { $gpu = $studio[$f.Name.ToLower()] }
    if ($f.Name -like 'sul_*') { $gpu = 'rtx5090' }                             # Sulphur runs ONLY on the 5090
    if ($set.ContainsKey(($old + '\' + $f.Name).ToLower())) { $gpu = 'rtx5090' }
    if (-not $gpu) { $left += ($old + '/' + $f.Name); 'LEAVE ' + $f.FullName + ' (GPU unknown)'; continue }
    Relocate $f (Join-Path $O $tmap[$old]) $gpu $page ($old -eq 'stills')
  }
}
foreach ($p in $PAGELIST) {
  foreach ($f in @(Get-ChildItem -LiteralPath (Join-Path $O ('rtx6000\' + $p)) -File -Filter 'sul_*' -EA SilentlyContinue)) {
    Relocate $f (Join-Path $O ('rtx6000\' + $p + 'thumbs')) 'rtx5090' $p ($p -eq 'images')
  }
}
foreach ($g in $GPULIST) {
  $s = Join-Path $O ($g + '\senior')
  if (-not (Test-Path $s)) { continue }
  foreach ($f in @(Get-ChildItem -LiteralPath $s -File -Filter 'fight_*.mp4' -EA SilentlyContinue)) {
    Relocate $f (Join-Path $O ($g + '\seniorthumbs')) $g 'anime' $false
  }
}
if (-not $DRY) {
  foreach ($g in $GPULIST) { foreach ($p in $PAGELIST) {
    $v = Join-Path $O ($g + '\' + $p); $th = Join-Path $O ($g + '\' + $p + 'thumbs')
    if ($p -eq 'images') {
      Get-ChildItem -LiteralPath $v -File -Filter *.jpg -EA SilentlyContinue | ForEach-Object {
        $d = Join-Path $th $_.Name
        if (-not (Test-Path -LiteralPath $d)) { & $fm -y -v error -i $_.FullName -vf "scale=420:-2" -q:v 4 $d; if (Test-Path -LiteralPath $d) { $made++ } }
      }
    } else {
      Get-ChildItem -LiteralPath $v -File -Filter *.mp4 -EA SilentlyContinue | ForEach-Object {
        $d = Join-Path $th ($_.BaseName + '.jpg')
        if (-not (Test-Path -LiteralPath $d)) {
          & $fm -y -v error -ss 5 -i $_.FullName -frames:v 1 -vf "scale=540:-2" -q:v 4 $d
          if (-not (Test-Path -LiteralPath $d)) { & $fm -y -v error -i $_.FullName -frames:v 1 -vf "scale=540:-2" -q:v 4 $d }
          if (Test-Path -LiteralPath $d) { $made++ }
        }
      }
    }
  } }
}
if (-not $DRY) { [IO.File]::WriteAllText('D:\aifilm\out\_sweep_left.json', (@{ left = @($left) } | ConvertTo-Json -Compress), (New-Object Text.UTF8Encoding($false))) }
'UNKNOWN_GPU_LEFT ' + $left.Count
$left | ForEach-Object { 'UNKNOWN ' + $_ }
$mode = 'MOVE'; if ($DRY) { $mode = 'DRY' }
'MODE ' + $mode + ' moved=' + $moved + ' thumbs_moved=' + $tmoved + ' skipped=' + $skip + ' posters_made=' + $made
$cnt.GetEnumerator() | Sort-Object Name | ForEach-Object { 'DEST ' + $_.Name + ' ' + $_.Value }
foreach ($old in @('test','senior','anime','stills','sulphur')) {
  'LEFT ' + $old + ' ' + @(Get-ChildItem -LiteralPath (Join-Path $O $old) -File -EA SilentlyContinue | Where-Object { $_.Name -ne '_index.json' }).Count
}
foreach ($g in $GPULIST) { foreach ($p in $PAGELIST) {
  'NOW ' + $g + '\' + $p + ' ' + @(Get-ChildItem -LiteralPath (Join-Path $O ($g + '\' + $p)) -File -EA SilentlyContinue).Count + ' thumbs ' + @(Get-ChildItem -LiteralPath (Join-Path $O ($g + '\' + $p + 'thumbs')) -File -EA SilentlyContinue).Count
} }
`;
if (/\$\{/.test(LIB_SWEEP)) throw new Error("LIB_SWEEP: a dollar-brace was interpolated by JS");
if (!/^\s*\$DRY=\$false$/m.test(LIB_SWEEP)) throw new Error("LIB_SWEEP: the $DRY switch line moved");

/* The libraries the GPU layout serves. dir = the page folder under rtxNNNN\;
   ext = what the page lists; v/t = stream + poster prefixes (unchanged from the
   per-folder days, so old links still resolve); poster: "self" = the file is its
   own preview (test images). */
const LIBS = {
  test:       { dir: "test", old: "test", oldt: "testthumbs",    ext: /\.mp4$/i, key: "videos", kind: "test",      v: "/tv/", t: "/tt/" },
  senior:     { dir: "senior", old: "senior", oldt: "seniorthumbs",  ext: /\.mp4$/i, key: "videos", kind: "senior",    v: "/sv/", t: "/st/" },
  anime:      { dir: "anime", old: "anime", oldt: "animethumbs",   ext: /\.mp4$/i, key: "videos", kind: "anime",     v: "/av/", t: "/at/" },
  sulphur:    { dir: "sulphur", old: "sulphur", oldt: "sulphurthumbs", ext: /\.mp4$/i, key: "videos", kind: "sulphur",   v: "/xv/", t: "/xt/" },
  // Bob 2026-10-14: "a SEPARATE folder on BRIDGE and BEAST named ROBOWARS ... NOT IN TEST ANYMORE"
  robowars:   { dir: "robowars", old: "robowars", oldt: "robowarsthumbs", ext: /\.mp4$/i, key: "videos", kind: "robowars", v: "/rv/", t: "/rt/" },
  // Bob 2026-11-03: own menu item for the heartwarming reels, older same-niche clips moved here from test
  heartwarming: { dir: "heartwarming", old: "heartwarming", oldt: "heartwarmingthumbs", ext: /\.mp4$/i, key: "videos", kind: "heartwarming", v: "/hv/", t: "/ht/" },
  // Bob 2026-11-27: the male construction / home-DIY persona reels get their own folder + menu item beside Test
  maletest:   { dir: "maletest", old: "maletest", oldt: "maletestthumbs", ext: /\.mp4$/i, key: "videos", kind: "maletest", v: "/mv/", t: "/mt/" },
  images:     { dir: "images", old: "stills", oldt: "sthumbs",  ext: /\.jpg$/i, key: "images", kind: "image",     v: "/i/",  t: "/is/" },
  testimages: { dir: "test", old: "test", oldt: "",    ext: /\.(jpe?g|png|webp)$/i, key: "images", kind: "testimage", v: "/ti/", t: null },
};
/* prefix -> {lib, thumb} for the stream/poster routes */
const LIB_ROUTES = {};
for (const [id, l] of Object.entries(LIBS)) {
  if (!LIB_ROUTES[l.v]) LIB_ROUTES[l.v] = { lib: id, thumb: false };
  if (l.t) LIB_ROUTES[l.t] = { lib: id, thumb: true };
}
const LIB_OLD_RE = /^(test|senior|anime|stills|sulphur)\/[^/]+$/i;

/* The key becomes part of a filename that /sv/ and /st/ validate with
   ^[A-Za-z0-9._-]+$, so it is built from a slug plus a time+random stamp and
   then checked rather than trusted. */
function studioKey(label) {
  const slug = studioSlug(label);
  const stamp = Date.now().toString(36).slice(-5) +
                ("00" + Math.floor(Math.random() * 46656).toString(36)).slice(-3);
  const key = (slug ? slug + "-" : "") + stamp;
  if (!/^[A-Za-z0-9._-]{1,40}$/.test(key)) throw new Error("studioKey: unsafe key " + key);
  return key;
}

function studioB64(s) {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

/* beastguard.guard() — the bridge does not route, two agents poll the same
   queue, so every command gates on the hostname as its FIRST statement and
   exits 0 with a marker on the wrong machine. */
function studioGuard(cmd) {
  return "if ($env:COMPUTERNAME -ne '" + STUDIO_HOST + "') { 'WRONG_HOST ' + $env:COMPUTERNAME; exit 0 }\n" + cmd;
}

/* The ComfyUI API-format graph. Node ids and wiring are copied from
   stunt_queue.py; only prompt/width/height/length/steps/seed vary. */
function studioWorkflow(o) {
  return {
    "1": { class_type: "UNETLoader", inputs: { unet_name: "minimax_h3_fl2va_pruned_int8_convrot.safetensors", weight_dtype: "default" } },
    "2": { class_type: "CLIPLoader", inputs: { clip_name: "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors", type: "minimax", device: "default" } },
    "3": { class_type: "VAELoader", inputs: { vae_name: "minimax_h3_video_vae_fp16.safetensors" } },
    "4": { class_type: "VAELoader", inputs: { vae_name: "minimax_h3_audio_vae_fp32.safetensors" } },
    "5": { class_type: "MiniMaxH3ImageToVideo", inputs: { clip: ["2", 0], vae: ["3", 0], prompt: o.prompt, width: o.width, height: o.height, length: o.frames } },
    "6": { class_type: "BasicGuider", inputs: { model: ["1", 0], conditioning: ["5", 0] } },
    "7": { class_type: "KSamplerSelect", inputs: { sampler_name: "res_multistep" } },
    "8": { class_type: "BasicScheduler", inputs: { model: ["1", 0], scheduler: "simple", steps: o.steps, denoise: 1.0 } },
    "9": { class_type: "RandomNoise", inputs: { noise_seed: o.seed } },
    "10": { class_type: "SamplerCustomAdvanced", inputs: { noise: ["9", 0], guider: ["6", 0], sampler: ["7", 0], sigmas: ["8", 0], latent_image: ["5", 1] } },
    "11": { class_type: "VAEDecode", inputs: { samples: ["10", 0], vae: ["3", 0] } },
    "12": { class_type: "VAEDecodeAudio", inputs: { samples: ["10", 0], vae: ["4", 0] } },
    "13": { class_type: "CreateVideo", inputs: { images: ["11", 0], audio: ["12", 0], fps: STUDIO_FPS } },
    "14": { class_type: "SaveVideo", inputs: { video: ["13", 0], filename_prefix: "video/" + o.name, format: "auto", codec: "auto" } },
  };
}

/* ⭐ The workflow is serialised the way PYTHON serialises it, not the way JS
   would, because the file this produces is read on the far side by
   driver.py's plain open() — which on Windows decodes in the machine's ANSI
   code page, not UTF-8. python json.dumps() defaults to ensure_ascii=True, so
   every prompt it has ever written was pure ASCII and the question never came
   up; a raw UTF-8 em-dash or degree sign typed into the panel WOULD have come
   up. So: escape every character above 0x7E as \uXXXX exactly as Python does,
   and restore the one float Python prints as "1.0" and JSON.stringify prints
   as "1". The result is byte-identical to stunt_queue.py's own file. */
function studioAscii(s) {
  return s.replace(/[\u007F-\uFFFF]/g, function (c) {
    return "\\u" + ("0000" + c.charCodeAt(0).toString(16)).slice(-4);
  });
}
function studioWorkflowText(o) {
  let txt = JSON.stringify(studioWorkflow(o), null, 1);
  const flat = '"denoise": 1\n';
  if (txt.indexOf(flat) < 0) throw new Error("studioWorkflowText: denoise line not found");
  txt = txt.split(flat).join('"denoise": 1.0\n');
  return studioAscii(txt);
}

/* stunt_queue.py's cool job, character for character. Single-quoted JS string:
   "${t}" here is PowerShell, not an interpolation. */
const STUDIO_COOL_PS =
  'for ($i=0; $i -lt 26; $i++) { $t=[int](nvidia-smi --query-gpu=temperature.gpu --format=csv,noheader); ' +
  'if ($t -lt 45) { "gpu ${t}C"; break }; Start-Sleep -Seconds 15 }';

/* The three commands, built exactly as stunt_queue.py builds them. */
function studioCommands(o) {
  const name = "stunt_" + o.key;
  const file = name + "_1080.mp4";
  const wf = STUDIO_PROJ + "\\wf_" + name + ".json";
  const jpg = name + "_1080.jpg";
  const b64 = studioB64(studioWorkflowText({
    prompt: o.prompt, width: o.width, height: o.height, frames: o.frames,
    steps: o.steps, seed: o.seed, name: name }));
  /* crop only on the 768-wide canvas (12 px of side padding); every other
     canvas goes straight to 1080x1920 with lanczos. */
  const vf = (o.width === 768 && o.height === 1344)
    ? "crop=756:1344:6:0,scale=1080:1920:flags=lanczos"
    : "scale=1080:1920:flags=lanczos";
  const render =
    "$b='" + b64 + "'\n" +
    "$w=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b))\n" +
    "[IO.File]::WriteAllText('" + wf + "', $w, (New-Object Text.UTF8Encoding($false)))\n" +
    "try { $null = Invoke-WebRequest -Uri 'http://127.0.0.1:8188/system_stats' -TimeoutSec 8 -UseBasicParsing } " +
    "catch { 'COMFY DOWN - refusing to render'; exit 3 }\n" +
    "& '" + STUDIO_PYTHON + "' '" + STUDIO_PROJ + "\\driver.py' '" + wf + "' '" + name + "'\n" +
    "if ($LASTEXITCODE -ne 0) { 'DRIVER FAILED exit=' + $LASTEXITCODE; exit $LASTEXITCODE }\n";
  const process =
    "$fm='" + STUDIO_FFMPEG + "'\n" +
    "$src=(Get-ChildItem '" + STUDIO_RAWDIR + "' -Filter '" + name + "_*.mp4' -EA SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1).FullName\n" +
    "if (-not $src) { 'MISSING " + name + "'; exit 1 }\n'SRC ' + $src\n" +
    "$dst='" + STUDIO_OUTDIR + "\\" + file + "'\n" +
    "& $fm -y -v error -i $src -vf \"" + vf + "\" -af \"loudnorm=I=-14:TP=-1.5\" -ar 48000 -c:v libx264 -crf 18 -preset fast -c:a aac -b:a 192k $dst\n" +
    "if ($LASTEXITCODE -ne 0) { 'PROCESS FAILED'; exit 1 }\n'DST ' + (Get-Item $dst).Length\n" +
    "$th='" + STUDIO_THDIR + "'\n" +
    "$jp=Join-Path $th '" + jpg + "'\n" +
    "& $fm -y -v error -ss 5 -i $dst -frames:v 1 -vf 'scale=540:-2' -q:v 4 $jp\n" +
    /* ⚠ the ONE addition to the ported command, and it is needed: the panel
       offers a 5 s clip and -ss 5 lands on or past its last frame, which would
       leave a finished clip with no poster on the results wall. The fallback
       is the same two-step SENIOR_THUMB_SWEEP already uses in this file. */
    "if (-not (Test-Path $jp)) { & $fm -y -v error -i $dst -frames:v 1 -vf 'scale=540:-2' -q:v 4 $jp }\n" +
    "$ti = Get-ChildItem $th -Filter *.jpg | ForEach-Object { @{ name = $_.Name; bytes = [int]$_.Length; mtime = [int][double]::Parse((Get-Date $_.LastWriteTimeUtc -UFormat %s)) } }\n" +
    "@{ thumbs = @($ti) } | ConvertTo-Json -Depth 4 -Compress | Set-Content -Encoding UTF8 \"$th\\_index.json\"\n" +
    "'PROCESSED " + file + "'\n";
  return {
    name: name, file: file, poster: jpg,
    render:  { label: "stunt-render-"  + o.key, command: studioGuard(render),  timeout_s: 7200 },
    process: { label: "stunt-process-" + o.key, command: studioGuard(process), timeout_s: 1200 },
    cool:    { label: "stunt-cool-"    + o.key, command: studioGuard(STUDIO_COOL_PS), timeout_s: 500 },
  };
}

/* ══════════════════════════════════ GPU LOAD / RELEASE (2026-09-23) ═══
   Bob: "put the h3 back on gpu and also make a toggle on/off button so I can
   free the GPU from H3 and Put it back there."

   ComfyUI runs with --highvram --vram-headroom 2, so once a render has gone
   through, the H3 weights stay resident — about 40-45 GB of the card's 96. That
   is exactly what makes the next render fast, and exactly what is in the way
   when the machine is wanted for anything else. Three things can be done about
   it, and all three are SHELL JOBS for the agent, because the Worker cannot
   reach 127.0.0.1:8188 from Cloudflare — the same route /api/studio/render
   already takes:

     release  POST /free {"unload_models":true,"free_memory":true} — ComfyUI's
              own endpoint for dropping models and handing the VRAM back.
     load     there is NO preload endpoint. The weights load on the way into the
              next render, so "load" is ONE TINY RENDER, labelled as a warm-up
              so it is obvious in the queue and on the results wall.
     restart  stop ComfyUI and start it again on ITS OWN command line, read off
              the running process rather than typed in here, so a flag somebody
              added on the machine is not silently dropped on the way through.
              The line below is only the fallback, for when nothing is running.

   ⚠⚠ THE STATE IS DERIVED FROM THE CARD, NEVER STORED. A "loaded" flag in D1
   is wrong the first time anything happens outside this panel — a render queued
   by stunt_queue.py, a crash, someone restarting ComfyUI by hand, a reboot. The
   honest reading is the VRAM the agent already reports on every heartbeat:
   resident weights measure 40-45 GB and an unloaded card measures under 2, so
   the line is drawn at 8 GB with a wide margin on both sides and the panel says
   which number it used. */
/* This machine has more than one card. The GPU readout must always be the RENDER
   card, never whatever nvidia-smi happens to list first — a second GPU (a 5090) was
   added and the panel silently began reporting IT. Matched by NAME so a change in
   index cannot move it, with the biggest-memory card as the fallback. */
const STUDIO_GPU_MATCH = "pro 6000";
const STUDIO_VRAM_LOADED_MB = 8000;
const STUDIO_COMFY_URL = "http://127.0.0.1:8188";
/* FALLBACK ONLY — the restart job prefers the live process's own CommandLine. */
const STUDIO_COMFY_CMD =
  String.raw`"D:\aifilm\comfy\python_embeded\python.exe" -s D:\aifilm\comfy\ComfyUI\main.py --listen 127.0.0.1 --port 8188 --highvram --vram-headroom 2 --output-directory D:\aifilm\out`;

/* ⭐ The warm-up is not a fourth set of numbers: it IS the Draft preset at the
   5-second length, read off the same two tables the panel offers, so it cannot
   drift from them and cannot land off H3's frame grid. The self-check below
   asserts it still comes out 576x1024 x 124f x 12 steps. */
const STUDIO_WARM = (function () {
  const p = STUDIO_PRESETS.find((x) => x.id === "draft");
  const d = STUDIO_DURATIONS.find((x) => x.seconds === 5);
  if (!p || !d) throw new Error("STUDIO GPU: the warm-up needs the draft preset and the 5 s length");
  return {
    label: "GPU warm-up", preset: p.id, width: p.width, height: p.height,
    steps: p.steps, frames: d.frames, seconds: d.seconds,
    prompt: "integrated_multimodal_description: A plain grey card stands upright against a " +
            "plain grey wall in flat, even light. Nothing moves.\n\n" +
            "overall_soundscape: Quiet room tone.\n\nnon_diegetic_music: N/A\n",
  };
})();

/* Both spoken as "about", both deliberately generous rather than optimistic.
   free: the POST returns at once, then 4 s to settle and the agent's own ~4 s
   poll granularity on either side. restart: kill, start, then wait for
   /system_stats to answer — the job itself allows 90 s for that. */
const STUDIO_FREE_MIN = 0.5;
const STUDIO_RESTART_MIN = 2;

/* ComfyUI's own free endpoint. The COMFY DOWN marker is the same wording the
   render command uses, on purpose: it is what the comfy_ok reading looks for. */
const STUDIO_FREE_PS =
  "$b='{\"unload_models\":true,\"free_memory\":true}'\n" +
  "try { $r = Invoke-WebRequest -UseBasicParsing -Uri '" + STUDIO_COMFY_URL + "/free' " +
  "-Method POST -ContentType 'application/json' -Body $b -TimeoutSec 30 } " +
  "catch { 'COMFY DOWN - nothing to free'; exit 3 }\n" +
  "'FREE http ' + $r.StatusCode\n" +
  "Start-Sleep -Seconds 4\n" +
  "$m = [int](nvidia-smi --query-gpu=memory.used --format=csv,noheader,nounits)\n" +
  "'VRAM ' + $m + ' MiB in use'\n";

/* ⚠ The command line is CAPTURED BEFORE THE KILL and replayed verbatim. Typing
   the flags in here instead would quietly drop anything that was added on the
   machine — and --highvram is the flag this whole control exists because of.
   ⚠ Start-Process with -WindowStyle (and no redirection) goes through
   ShellExecute, so the new ComfyUI does NOT inherit this job's stdout handle;
   an inherited handle keeps the job's .out file locked after the job exits,
   which is the trap agent.ps1's Read-TextShared already carries a scar from. */
const STUDIO_RESTART_PS =
  "$known = '" + STUDIO_COMFY_CMD + "'\n" +
  "$p = Get-CimInstance Win32_Process -Filter \"Name = 'python.exe'\" -EA SilentlyContinue | " +
  "Where-Object { $_.CommandLine -and $_.CommandLine -like '*ComfyUI*main.py*' } | " +
  "Select-Object -First 1\n" +
  "$cmd = $known\n" +
  /* ⚠ THE else IS ON THE SAME LINE AS THE CLOSING BRACE, and it has to be:
     PowerShell parses a newline before "else" as the end of the statement and
     then fails on "Unexpected token 'else'". The whole job would have died on
     line 3, on the machine, with nothing here able to see it — there is no
     PowerShell on this box to parse-check against. The self-check below refuses
     any generated command with else / elseif / catch at the start of a line. */
  "if ($p) { $cmd = $p.CommandLine; 'FOUND pid=' + $p.ProcessId; 'CMD ' + $cmd } " +
  "else { 'NOT RUNNING - starting it on the known command line' }\n" +
  "if ($p) {\n" +
  "  Stop-Process -Id $p.ProcessId -Force -EA SilentlyContinue\n" +
  "  for ($i = 0; $i -lt 20; $i++) { if (-not (Get-Process -Id $p.ProcessId -EA SilentlyContinue)) { break }; Start-Sleep -Seconds 1 }\n" +
  "  'STOPPED'\n" +
  "}\n" +
  "$exe = $cmd; $rest = ''\n" +
  "if ($cmd.StartsWith('\"')) { $q = $cmd.IndexOf('\"', 1); $exe = $cmd.Substring(1, $q - 1); $rest = $cmd.Substring($q + 1).Trim() } " +
  "elseif ($cmd.IndexOf(' ') -gt 0) { $ix = $cmd.IndexOf(' '); $exe = $cmd.Substring(0, $ix); $rest = $cmd.Substring($ix + 1).Trim() }\n" +
  "if (-not (Test-Path $exe)) { 'BAD EXE ' + $exe; exit 5 }\n" +
  "$wd = $null\n" +
  "try { $wd = Split-Path (Split-Path $exe -Parent) -Parent } catch { }\n" +
  "$sp = @{ FilePath = $exe; WindowStyle = 'Minimized' }\n" +
  "if ($rest) { $sp['ArgumentList'] = $rest }\n" +
  "if ($wd -and (Test-Path $wd)) { $sp['WorkingDirectory'] = $wd }\n" +
  "Start-Process @sp\n" +
  "'STARTED ' + $exe\n" +
  "$ok = $false\n" +
  "for ($i = 0; $i -lt 30; $i++) { Start-Sleep -Seconds 3; " +
  "try { $null = Invoke-WebRequest -UseBasicParsing -Uri '" + STUDIO_COMFY_URL + "/system_stats' -TimeoutSec 5; $ok = $true; break } catch { } }\n" +
  "if (-not $ok) { 'COMFY DOWN - it did not answer within 90 seconds of the restart'; exit 4 }\n" +
  "'COMFY UP'\n";

/* The two labels are what the comfy_ok reading and the panel look for, so they
   are written once and used everywhere. */
const STUDIO_GPU_JOBS = {
  release: { label: "studio-gpu-release", command: STUDIO_FREE_PS, timeout_s: 120, min: STUDIO_FREE_MIN },
  restart: { label: "studio-gpu-restart", command: STUDIO_RESTART_PS, timeout_s: 300, min: STUDIO_RESTART_MIN },
};

/* Module-load self-check. It has caught a real class of bug before: a Windows
   path written in a plain string arrives as "D:" + BEL and the job fails on a
   directory that does not exist. Proved able to fail by writing STUDIO_OUTDIR
   without String.raw — the control-character test fires. */
(function studioSelfCheck() {
  const c = studioCommands({ key: "selftest", prompt: "integrated_multimodal_description: x",
    width: 768, height: 1344, frames: 362, steps: 20, seed: 1 });
  const all = c.render.command + "\n" + c.process.command + "\n" + c.cool.command;
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(all)) {
    throw new Error("STUDIO: control character in the PowerShell payload (a path written without String.raw?)");
  }
  const need = [
    "D:\\aifilm\\out\\rtx6000\\senior\\stunt_selftest_1080.mp4",
    "D:\\aifilm\\out\\video",
    "D:\\aifilm\\projects\\minimax-h3\\driver.py",
    "D:\\aifilm\\comfy\\python_embeded\\python.exe",
    "D:\\aifilm\\tools\\ffmpeg\\bin\\ffmpeg.exe",
    "crop=756:1344:6:0,scale=1080:1920:flags=lanczos",
    "loudnorm=I=-14:TP=-1.5",
    "http://127.0.0.1:8188/system_stats",
  ];
  for (const n of need) {
    if (all.indexOf(n) < 0) throw new Error("STUDIO: the ported command lost " + n);
  }
  for (const j of [c.render, c.process, c.cool]) {
    if (j.command.indexOf("if ($env:COMPUTERNAME -ne '" + STUDIO_HOST + "')") !== 0) {
      throw new Error("STUDIO: " + j.label + " does not start with the host guard");
    }
  }
  if (c.cool.command.indexOf('"gpu ${t}C"') < 0) throw new Error("STUDIO: the cool command lost its PowerShell ${t}");
  /* the graph must survive the base64 round trip intact */
  const m = /^\$b='([A-Za-z0-9+/=]+)'/.exec(c.render.command.split("\n")[1] || "");
  if (!m) throw new Error("STUDIO: the base64 workflow line is not where it is expected");
  const wfText = new TextDecoder().decode(Uint8Array.from(atob(m[1]), (ch) => ch.charCodeAt(0)));
  if (wfText.indexOf('"denoise": 1.0') < 0) throw new Error("STUDIO: denoise must serialise as 1.0, as python writes it");
  if (/[^\x09\x0A\x0D\x20-\x7E]/.test(wfText)) throw new Error("STUDIO: the workflow file must be pure ASCII (driver.py opens it in the ANSI code page)");
  const back = JSON.parse(wfText);
  if (Object.keys(back).length !== 14) throw new Error("STUDIO: the graph must have 14 nodes, got " + Object.keys(back).length);
  if (back["5"].inputs.length !== 362 || back["8"].inputs.steps !== 20 ||
      back["9"].inputs.noise_seed !== 1 || back["13"].inputs.fps !== 24 ||
      back["14"].inputs.filename_prefix !== "video/stunt_selftest") {
    throw new Error("STUDIO: the graph did not survive the base64 round trip");
  }
  /* The calibration the ETA constant claims - these three are medians off this
     bridge's own completed jobs, so a check against them is a real check. 15%
     is the band a single constant genuinely has across these canvases (the
     spread in the measured per-point constants is 3.71e-9 to 4.65e-9); it is
     not slack, and the gate fails if the constant drifts out of it. */
  const chk = [[640, 1152, 362, 14, 13.87], [768, 1344, 362, 20, 34.52], [640, 1152, 480, 10, 16.47]];
  for (const r of chk) {
    const got = studioRenderMin(r[0], r[1], r[2], r[3]);
    if (Math.abs(got - r[4]) / r[4] > 0.15) {
      throw new Error("STUDIO: ETA constant is more than 15% off a measured render: " +
                      r.join("x") + " predicted " + got.toFixed(1));
    }
  }
  /* H3's node steps length by 17 from 5. An off-grid value is not rejected, it
     is silently snapped UP - so the clip would not be the length we promised
     and the ETA would have been computed from a frame count that never ran. */
  for (const d of STUDIO_DURATIONS) {
    if ((d.frames - 5) % 17 !== 0) {
      throw new Error("STUDIO: " + d.frames + " frames is off H3's 17k+5 grid");
    }
  }
  const uni = studioWorkflowText({ prompt: "caf\u00e9 \u2014 93\u00b0C", width: 640, height: 1152,
    frames: 362, steps: 14, seed: 7, name: "stunt_u" });
  if (uni.indexOf("caf\\u00e9 \\u2014 93\\u00b0C") < 0) {
    throw new Error("STUDIO: a non-ASCII prompt must be escaped as python escapes it");
  }
  if (JSON.parse(uni)["5"].inputs.prompt !== "caf\u00e9 \u2014 93\u00b0C") {
    throw new Error("STUDIO: the escaped prompt does not read back as itself");
  }
  if (STUDIO_PRESETS.filter((x) => x.recommended).length !== 1 ||
      STUDIO_DURATIONS.filter((x) => x.recommended).length !== 1) {
    throw new Error("STUDIO: exactly one preset and one duration must be the recommended one");
  }
})();

/* Module-load self-check for the three GPU commands. Same job as the one
   above and the same two failure modes: a Windows path written without
   String.raw arrives as "D:" + a control character, and a command that lost a
   flag is a command that starts ComfyUI in a different configuration from the
   one this panel is built around. Each line below has been proved able to fail
   by breaking the thing it names. */
(function studioGpuSelfCheck() {
  const all = STUDIO_FREE_PS + "\n" + STUDIO_RESTART_PS;
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(all)) {
    throw new Error("STUDIO GPU: control character in a PowerShell payload (a path without String.raw?)");
  }
  for (const n of ['{"unload_models":true,"free_memory":true}',
                   "http://127.0.0.1:8188/free",
                   "http://127.0.0.1:8188/system_stats",
                   "D:\\aifilm\\comfy\\python_embeded\\python.exe",
                   "D:\\aifilm\\comfy\\ComfyUI\\main.py",
                   "--highvram", "--vram-headroom 2", "--port 8188",
                   "D:\\aifilm\\out"]) {
    if (all.indexOf(n) < 0) throw new Error("STUDIO GPU: the command lost " + n);
  }
  /* ⚠⚠ NO GENERATED COMMAND MAY START A LINE WITH else / elseif / catch.
     PowerShell ends the statement at the newline and then refuses the keyword,
     killing the whole job at parse time — and there is no PowerShell on this
     box to catch it, so this line is the only thing standing between that
     mistake and the render machine. It fired on the first draft of the restart
     command. Applied to every command this file builds, not just the new two. */
  const built = [STUDIO_FREE_PS, STUDIO_RESTART_PS, STUDIO_COOL_PS,
                 studioCommands({ key: "pscheck", prompt: "x", width: 640, height: 1152,
                   frames: 362, steps: 14, seed: 1 }).render.command,
                 studioCommands({ key: "pscheck", prompt: "x", width: 640, height: 1152,
                   frames: 362, steps: 14, seed: 1 }).process.command];
  for (const c of built) {
    const m = /\n[ \t]*(else|elseif|catch)\b/.exec(c);
    if (m) throw new Error("STUDIO GPU: PowerShell will not parse a line starting with '" +
                           m[1] + "' — put it on the same line as the closing brace");
  }
  /* the restart must read the live command line, not just replay the constant */
  if (STUDIO_RESTART_PS.indexOf("$p.CommandLine") < 0) {
    throw new Error("STUDIO GPU: restart must take the command line off the running process");
  }
  /* and it must capture it BEFORE the kill, or there is nothing left to read */
  if (STUDIO_RESTART_PS.indexOf("$cmd = $p.CommandLine") >
      STUDIO_RESTART_PS.indexOf("Stop-Process")) {
    throw new Error("STUDIO GPU: the command line is read after the process is killed");
  }
  /* the warm-up: the same grids every other clip has to sit on */
  if (STUDIO_WARM.width !== 576 || STUDIO_WARM.height !== 1024 ||
      STUDIO_WARM.steps !== 12 || STUDIO_WARM.frames !== 124) {
    throw new Error("STUDIO GPU: the warm-up is no longer 576x1024 x124f x12 steps — it is " +
      STUDIO_WARM.width + "x" + STUDIO_WARM.height + " x" + STUDIO_WARM.frames + "f x" +
      STUDIO_WARM.steps);
  }
  if ((STUDIO_WARM.frames - 5) % 17 !== 0) {
    throw new Error("STUDIO GPU: the warm-up frame count is off H3's 17k+5 grid");
  }
  if (STUDIO_WARM.width % 32 || STUDIO_WARM.height % 32) {
    throw new Error("STUDIO GPU: the warm-up canvas is off the 32 grid");
  }
  for (const b of STUDIO_BLOCKS) {
    if (STUDIO_WARM.prompt.indexOf(b) < 0) {
      throw new Error("STUDIO GPU: the warm-up prompt is missing the " + b + " block");
    }
  }
  /* it has to build a real render through the SAME porter as everything else */
  const w = studioCommands({ key: "warmselftest", prompt: STUDIO_WARM.prompt,
    width: STUDIO_WARM.width, height: STUDIO_WARM.height, frames: STUDIO_WARM.frames,
    steps: STUDIO_WARM.steps, seed: 1 });
  if (w.file !== "stunt_warmselftest_1080.mp4") {
    throw new Error("STUDIO GPU: the warm-up does not land in the senior library");
  }
  /* ⚠ the threshold separates ~40-45 GB resident from under ~2 GB unloaded. It
     is a wide margin on purpose; a value near either reading would flicker. */
  if (STUDIO_VRAM_LOADED_MB < 4000 || STUDIO_VRAM_LOADED_MB > 20000) {
    throw new Error("STUDIO GPU: the VRAM threshold must sit clear of both readings");
  }
  for (const k of ["release", "restart"]) {
    const j = STUDIO_GPU_JOBS[k];
    if (!j || !j.label || !j.command || !j.timeout_s) throw new Error("STUDIO GPU: job " + k + " is incomplete");
    if (j.label.indexOf("studio-gpu-") !== 0) {
      throw new Error("STUDIO GPU: " + k + " must be labelled studio-gpu-* — the comfy reading looks for it");
    }
    if (studioGuard(j.command).indexOf("if ($env:COMPUTERNAME -ne '" + STUDIO_HOST + "')") !== 0) {
      throw new Error("STUDIO GPU: " + j.label + " does not start with the host guard");
    }
  }
})();

/* jobs.priority — the poll query is strict FIFO, and "run this one next" needs
   one column to express itself. Added guarded and idempotent because the table
   is already live in production; "duplicate column name" from the second call
   onward IS the success case and is the only error swallowed. */
let STUDIO_PRIORITY_READY = false;
async function ensureJobPriority(env) {
  if (STUDIO_PRIORITY_READY) return;
  try { await env.DB.prepare(`ALTER TABLE jobs ADD COLUMN priority INTEGER DEFAULT 0`).run(); }
  catch (e) { if (!/duplicate column/i.test(String(e))) throw e; }
  STUDIO_PRIORITY_READY = true;
}

let STUDIO_TABLE_READY = false;
async function ensureStudio(env) {
  if (!STUDIO_TABLE_READY) {
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS studio_renders (
         key TEXT PRIMARY KEY, created_at INTEGER, label TEXT, prompt TEXT, preset TEXT,
         seconds INTEGER, frames INTEGER, width INTEGER, height INTEGER, steps INTEGER,
         seed INTEGER, file TEXT, poster TEXT,
         render_id INTEGER, process_id INTEGER, cool_id INTEGER, est_render_min REAL)`
    ).run();
    STUDIO_TABLE_READY = true;
  }
  await ensureJobPriority(env);
}

/* How long a queued job will take, in minutes. A studio render is computed
   from its own canvas; everything else is named rather than guessed at. */
function studioJobMinutes(job, byJob) {
  const s = byJob[job.id];
  if (s) {
    if (s.render_id === job.id) return s.est_render_min || studioRenderMin(s.width, s.height, s.frames, s.steps);
    if (s.process_id === job.id) return STUDIO_PROCESS_MIN;
    return STUDIO_COOL_MIN;
  }
  const L = String(job.label || "");
  if (/-cool-/.test(L)) return STUDIO_COOL_MIN;
  if (/-process-/.test(L)) return STUDIO_PROCESS_MIN;
  /* the GPU controls, so the queue walk and the answer /api/studio/gpu gives
     quote the same number for the same job */
  if (L === STUDIO_GPU_JOBS.release.label) return STUDIO_FREE_MIN;
  if (L === STUDIO_GPU_JOBS.restart.label) return STUDIO_RESTART_MIN;
  if (/thumbs/.test(L)) return 1;
  if (/-render-/.test(L) || (job.timeout_s || 0) >= 1800) return STUDIO_OTHER_RENDER_MIN;
  return 1;
}

/* ⚠ IS THIS JOB THE THING HOLDING THE MODEL ON THE CARD? The rule is
   byte-for-byte studioJobMinutes's own classification above, deliberately, so
   "how long will this take" and "may I free the GPU" can never disagree about
   what counts as a render. An ffmpeg pass and a GPU cooldown are NOT renders —
   neither touches the weights — and blocking on them would refuse the control
   for the six and a half minutes after every clip. */
function studioIsRenderJob(job, byJob) {
  if (!job) return false;
  const s = byJob ? byJob[job.id] : null;
  if (s) return s.render_id === job.id;
  const L = String(job.label || "");
  if (/-cool-/.test(L) || /-process-/.test(L) || /thumbs/.test(L)) return false;
  if (L === STUDIO_GPU_JOBS.release.label || L === STUDIO_GPU_JOBS.restart.label) return false;
  return /-render-/.test(L) || (job.timeout_s || 0) >= 1800;
}

/* The ONE place that answers "is a render in flight". Both the state endpoint
   (which decides whether the button is alive) and /api/studio/gpu (which
   decides whether the press is honoured) call this, so the button cannot say
   yes while the press says no. */
function studioRunningRender(plan) {
  const all = plan.runningAll || (plan.running ? [plan.running] : []);
  for (const j of all) {
    if (studioIsRenderJob(j, plan.byJob)) return j;
  }
  return null;
}

/* the one way a duration is spoken on this side, matching the page's inAbout() */
function studioAbout(m) {
  const v = studioRound(m);
  return v < 1 ? "in under a minute" : ("in about " + v + (v === 1 ? " minute" : " minutes"));
}

/* ⭐ ONE walk of the queue answers every question the panel asks: is the
   machine busy, what is it on, how long is that going to be, who is behind it,
   and when can each of them be watched. Doing it once server-side is what
   keeps the page's four numbers from disagreeing with each other. */
async function studioPlan(env) {
  await ensureStudio(env);
  const t = now();

  /* ⚠ EVERY READ IS PINNED TO STUDIO_AGENT, because every job this panel
     queues is. beastguard.py's header is explicit that two agents poll this one
     queue - the Beast and NISHA, a laptop on a different workstream - which is
     why every command carries a hostname gate. Taking "the latest agent" or
     "the latest live row" instead would put NISHA's temperature in the floating
     GPU box, NISHA's name on "the machine" and NISHA's last_seen on the online
     light, while the work went to the Beast. The queued-jobs rule is byte-for-
     byte the poll query's own (agent_id IS NULL OR agent_id=?1), so the panel
     counts exactly the work this machine will actually be handed. */
  const agent = await env.DB.prepare(
    `SELECT id,hostname,last_seen FROM agents WHERE id=?1`).bind(STUDIO_AGENT).first();
  const liveRow = await env.DB.prepare(
    `SELECT agent_id,ts,job_id,label,elapsed_s,gpu_json FROM live WHERE agent_id=?1`
  ).bind(STUDIO_AGENT).first();
  /* ⚠ LIMIT 5, and `running` is still the NEWEST of them — byte-identical to
     the LIMIT 1 this was, because the ordering has not changed. The other rows
     exist for one question only, asked before the GPU is freed: is ANY of the
     work in flight a render? The agent runs one job at a time, but an orphaned
     'running' row outlives a crashed one (/api/requeue exists for exactly
     that), and taking only the newest would let such a row hide a real render
     behind it. The cost of being wrong there is a 35-minute render thrown
     away, so the gpu control reads all of them. */
  const runq = await env.DB.prepare(
    `SELECT id,label,started_at,timeout_s FROM jobs
      WHERE status='running' AND agent_id=?1 ORDER BY id DESC LIMIT 5`).bind(STUDIO_AGENT).all();
  const runningAll = runq.results || [];
  const running = runningAll[0] || null;
  const qs = await env.DB.prepare(
    `SELECT id,label,timeout_s,priority,created_at FROM jobs
      WHERE status='queued' AND (agent_id IS NULL OR agent_id=?1)
      ORDER BY priority DESC, id LIMIT 300`).bind(STUDIO_AGENT).all();
  /* ⚠ NAMED COLUMNS, never SELECT *. `prompt` on this table is up to 40,000
     characters and the render endpoint explicitly allows that; this query runs
     on every 5-second poll of every open panel. Nothing below reads it, and
     past D1's 1 MB query-response ceiling the query throws - which takes
     /api/studio/state AND /api/studio/render down together, i.e. the whole
     panel including the send button. This file already carries a scar from
     reading a big column on this table. */
  const srs = await env.DB.prepare(
    `SELECT key,label,preset,seconds,frames,width,height,steps,file,
            render_id,process_id,cool_id,est_render_min
       FROM studio_renders ORDER BY created_at DESC LIMIT 200`).all();

  const byJob = {}, byKey = {};
  for (const s of (srs.results || [])) {
    byKey[s.key] = s;
    byJob[s.render_id] = s; byJob[s.process_id] = s; byJob[s.cool_id] = s;
  }

  /* what is left of the job on the machine right now */
  let progress = null;
  try {
    const pr = await env.DB.prepare(
      `SELECT ts,payload FROM render_progress WHERE agent_id=?1`).bind(STUDIO_AGENT).first();
    if (pr && (t - pr.ts) < 45) progress = JSON.parse(pr.payload || "{}");
  } catch (e) { /* the table is created on first use by /api/progress */ }

  /* ⭐ comfy_ok WITHOUT POLLING ANYTHING. The Worker cannot reach
     127.0.0.1:8188, so the only honest reading is what the machine reported
     the last time it actually touched ComfyUI: every render command and the
     release command print 'COMFY DOWN' and exit 3 when the port does not
     answer, and the restart command prints it and exits 4 when ComfyUI does
     not come back. So this is a LAST-KNOWN reading and it is always returned
     with its age — a stale yes is not a yes.
     ⚠ Bounded on purpose, three ways, because this runs on every 5-second poll
     of every open panel: the last 60 job ids only (a rowid range, not a scan of
     a 5,000-row table), one row out, and instr() over the FIRST 4,000
     CHARACTERS of stdout rather than the column itself — stdout on this table
     has been as large as 2.4 MB and this file already carries a scar from
     dragging a big column through a poll. */
  let comfy = { ok: null, age_s: null, from: null };
  try {
    const cw = await env.DB.prepare(
      `SELECT id,label,exit_code,finished_at,
              CASE WHEN instr(substr(COALESCE(stdout,''),1,4000),'COMFY DOWN')>0 THEN 1 ELSE 0 END AS down
         FROM jobs
        WHERE id > (SELECT MAX(id) FROM jobs) - 60
          AND agent_id=?1 AND status IN ('done','failed')
          AND (label LIKE 'stunt-render-%' OR label LIKE 'studio-gpu-%')
        ORDER BY id DESC LIMIT 1`).bind(STUDIO_AGENT).first();
    if (cw) {
      /* a job that failed for some OTHER reason says nothing about ComfyUI, so
         it reads null rather than false */
      comfy = { ok: cw.down ? false : (cw.exit_code === 0 ? true : null),
                age_s: cw.finished_at ? t - cw.finished_at : null,
                from: cw.label || null };
    }
  } catch (e) { /* no reading rather than a broken panel */ }

  let headMin = 0, current = null;
  if (running) {
    const elapsedMin = running.started_at ? (t - running.started_at) / 60 : 0;
    const s = byJob[running.id] || null;
    const whole = studioJobMinutes(running, byJob);
    let left = Math.max(0, whole - elapsedMin);
    let pct = whole > 0 ? Math.min(99, (elapsedMin / whole) * 100) : null;
    let basis = "measured render speed on this machine";
    if (progress && typeof progress.eta_s === "number" && progress.item &&
        (!s || progress.item === s.file.replace(/_1080\.mp4$/, ""))) {
      left = progress.eta_s / 60;
      if (typeof progress.percent === "number") pct = progress.percent;
      basis = "the renderer's own step counter";
    }
    headMin = left;
    /* everything else of this clip that still has to happen before it can be watched */
    if (s && running.id === s.render_id) headMin = left;
    current = {
      id: running.id, label: running.label,
      key: s ? s.key : null, clip: s ? (s.label || s.key) : null,
      phase: s ? (running.id === s.render_id ? "render"
                 : running.id === s.process_id ? "process" : "cool") : "other",
      elapsed_s: running.started_at ? t - running.started_at : null,
      percent: pct === null ? null : Math.round(pct * 10) / 10,
      eta_min: studioRound(left), eta_basis: basis,
      step: progress ? (progress.step || null) : null,
      max_step: progress ? (progress.max_step || null) : null,
      stage: progress ? (progress.phase || null) : null,
    };
  }

  /* the walk. `acc` is minutes from now until the machine reaches this job. */
  let acc = headMin;
  const jobPlan = {}, order = [];
  for (const j of (qs.results || [])) {
    const dur = studioJobMinutes(j, byJob);
    jobPlan[j.id] = { start: acc, end: acc + dur, dur: dur };
    order.push(j);
    acc += dur;
  }

  /* one row per CLIP (and per unrelated piece of work), not per job — the
     process and cool jobs belong to their render and are folded into its
     "ready to watch" figure rather than listed as three things to wait for. */
  const queue = [];
  let pos = 0;
  for (const j of order) {
    const s = byJob[j.id];
    if (s && j.id !== s.render_id) continue;          // folded into its render
    pos += 1;
    const plan = jobPlan[j.id];
    let ready = plan.end + (s ? 0 : 0);
    if (s) {
      const pp = jobPlan[s.process_id];
      ready = pp ? pp.end : plan.end + STUDIO_PROCESS_MIN;
    }
    queue.push({
      position: pos, id: j.id, key: s ? s.key : null,
      name: s ? (s.label || s.key) : (j.label || ("job " + j.id)),
      studio: !!s, priority: j.priority || 0,
      seconds: s ? s.seconds : null, preset: s ? s.preset : null,
      width: s ? s.width : null, height: s ? s.height : null, steps: s ? s.steps : null,
      start_min: studioRound(plan.start), render_min: studioRound(plan.dur),
      ready_min: studioRound(ready),
    });
  }

  const gpuFrom = (js, ts) => {
    try {
      const all = JSON.parse(js || "[]");
      if (!Array.isArray(all) || !all.length) return null;
      let g = all.find((x) => x && String(x.name || "").toLowerCase().includes(STUDIO_GPU_MATCH));
      const matched = !!g;
      if (!g && all.length > 1) {
        // no name match: the render card is the one with the most memory
        g = all.reduce((a, b) => ((Number(b.mem_total_mb) || 0) > (Number(a.mem_total_mb) || 0) ? b : a));
      }
      if (!g) g = all[0];
      return { name: g.name || "", util: g.util, temp_c: g.temp_c, power_w: g.power_w,
               mem_used_mb: g.mem_used_mb, mem_total_mb: g.mem_total_mb,
               matched, gpu_count: all.length, age_s: t - ts };
    } catch (e) { return null; }
  };
  /* the live table is written every 4 s while a job runs; stats every ~60 s.
     Take the fresher of the two and ALWAYS carry its age, so the page can say
     "no reading" instead of showing a number from an hour ago as if it were now. */
  let gpu = liveRow ? gpuFrom(liveRow.gpu_json, liveRow.ts) : null;
  if (!gpu || gpu.age_s > 90) {
    const st = await env.DB.prepare(
      `SELECT ts,gpu_json FROM stats WHERE agent_id=?1 ORDER BY id DESC LIMIT 1`).bind(STUDIO_AGENT).first();
    const g2 = st ? gpuFrom(st.gpu_json, st.ts) : null;
    if (g2 && (!gpu || g2.age_s < gpu.age_s)) gpu = g2;
  }

  const lastSeen = agent ? t - agent.last_seen : null;
  const liveAge = liveRow ? t - liveRow.ts : null;
  const online = (lastSeen !== null && lastSeen <= 90) || (liveAge !== null && liveAge <= 30);

  return { t, agent, online, lastSeen, running, runningAll, current, queue, jobPlan, order,
           byKey, byJob, gpu, comfy, headMin, acc };
}

/* ⭐ The gpu block the panel reads. The H3 answer is derived ON TOP of the raw
   reading, never instead of it — the megabytes and the age stay visible, so
   "loaded" can always be checked against the number it came from. Null, not
   false, when the card has not reported a figure: not knowing and knowing it is
   empty are different states and the control behaves differently in each. */
function studioGpuBlock(plan) {
  if (!plan.gpu) return null;
  const mem = plan.gpu.mem_used_mb;
  const rend = studioRunningRender(plan);
  const c = plan.current;
  return Object.assign({}, plan.gpu, {
    h3_loaded: (typeof mem === "number") ? (mem > STUDIO_VRAM_LOADED_MB) : null,
    h3_threshold_mb: STUDIO_VRAM_LOADED_MB,
    comfy_ok: plan.comfy ? plan.comfy.ok : null,
    comfy_as_of_s: plan.comfy ? plan.comfy.age_s : null,
    comfy_from: plan.comfy ? plan.comfy.from : null,
    /* the same refusal /api/studio/gpu enforces, sent ahead so the button can
       be dead rather than the press being rejected */
    can_release: !rend,
    release_block: rend
      ? (((c && c.id === rend.id && (c.clip || c.label)) || rend.label || "A clip") +
         " is rendering" +
         (c && c.id === rend.id && c.eta_min != null ? " — " + c.eta_min + " min left" : "") +
         ". Freeing the card would kill it.")
      : null,
  });
}

/* The warm-up render, queued through the SAME three-job shape as every other
   clip (render -> ffmpeg -> cooldown) so it lands in the senior library with a
   poster and appears on the results wall as itself.
   ⚠ This deliberately does not refactor /api/studio/render: that endpoint is
   the live send path and a second caller is not a reason to rewrite it. Every
   number here comes from the single STUDIO_WARM constant, which is itself read
   off the Draft preset and the 5-second length, so there is no second copy of
   any parameter — only of the two INSERTs. */
async function studioQueueWarm(env, prio) {
  const key = studioKey(STUDIO_WARM.label);
  const already = await env.DB.prepare(`SELECT key FROM studio_renders WHERE key=?1`).bind(key).first();
  if (already) return null;
  const seed = Math.floor(Math.random() * 100000);
  const cmds = studioCommands({ key, prompt: STUDIO_WARM.prompt, width: STUDIO_WARM.width,
    height: STUDIO_WARM.height, frames: STUDIO_WARM.frames, steps: STUDIO_WARM.steps, seed });
  const put = async (j) => {
    const r = await env.DB.prepare(
      `INSERT INTO jobs (agent_id,label,kind,command,status,created_at,timeout_s,priority)
       VALUES (?1,?2,'shell',?3,'queued',?4,?5,?6)`
    ).bind(STUDIO_AGENT, j.label, j.command, now(), j.timeout_s, prio).run();
    return r.meta.last_row_id;
  };
  /* sequential, for the same reason the send path is: the render must hold the
     lowest id of the three or the FIFO tie-break runs ffmpeg first */
  const renderId = await put(cmds.render);
  const processId = await put(cmds.process);
  const coolId = await put(cmds.cool);
  const estMin = studioRenderMin(STUDIO_WARM.width, STUDIO_WARM.height,
                                 STUDIO_WARM.frames, STUDIO_WARM.steps);
  await env.DB.prepare(
    `INSERT INTO studio_renders
       (key,created_at,label,prompt,preset,seconds,frames,width,height,steps,seed,file,poster,
        render_id,process_id,cool_id,est_render_min)
     VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17)`
  ).bind(key, now(), STUDIO_WARM.label, STUDIO_WARM.prompt, STUDIO_WARM.preset,
         STUDIO_WARM.seconds, STUDIO_WARM.frames, STUDIO_WARM.width, STUDIO_WARM.height,
         STUDIO_WARM.steps, seed, cmds.file, cmds.poster,
         renderId, processId, coolId, estMin).run();
  return { key, renderId, processId, coolId, seed, file: cmds.file, estMin };
}

// ── SESSION AUTH ────────────────────────────────────────────────────────────
// Bob, 2026-08-08: "I should be able to open the bridge properly without the token. Make the logins
// more secure and more better!! ... it says: Add your admin key to the address as #k=YOUR_TOKEN.
// Well, I don't think this is the right way to do it, or no?"
//
// He is right, and the old scheme was worse than it looked. A token in the URL fragment is readable
// by any script on the page, survives in browser history and in anything that logs a URL, and had to
// readable by any script on the page, survives in browser history and in anything that logs a
// URL, and had to be pasted by hand on every device. It is replaced by a signed session cookie:
//   * the secret is POSTed once over HTTPS and never appears in a URL again
//   * the cookie is HttpOnly, so page JavaScript cannot read or leak it
//   * Secure + SameSite=Strict, so it never travels over http and never rides a cross-site request
//   * it carries an expiry INSIDE the signature, so it cannot be extended by editing the cookie
//   * it is an HMAC over the expiry keyed with the admin secret — unforgeable without that secret
// The old ?k= / x-admin-token paths still work, so curl, the queue scripts and existing bookmarks
// keep functioning.
const SESSION_HOURS = 24 * 14;

function b64url(buf) {
  return btoa(String.fromCharCode(...new Uint8Array(buf)))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function signSession(exp, env) {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(env.ADMIN_TOKEN),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("afs-session|" + exp));
  return exp + "." + b64url(sig);
}

async function validSession(request, env) {
  const cookie = request.headers.get("cookie") || "";
  const m = /(?:^|;\s*)afs_session=([^;]+)/.exec(cookie);
  if (!m) return false;
  const raw = decodeURIComponent(m[1]);
  const dot = raw.indexOf(".");
  if (dot < 1) return false;
  const exp = raw.slice(0, dot);
  if (!/^\d+$/.test(exp) || Number(exp) < now()) return false;
  const expected = await signSession(exp, env);
  // constant-time-ish compare: same length, no early return on first difference
  if (expected.length !== raw.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ raw.charCodeAt(i);
  return diff === 0;
}

// Every protected route goes through this: a valid session cookie OR the legacy token.
async function authed(request, env, url) {
  return (await validSession(request, env)) || adminOK(request, env, url);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const p = url.pathname;

    // favicon — public, cached a day; every page links /favicon.svg (FAVICON_LINKS)
    if (p === "/favicon.svg") return new Response(FAVICON_SVG, { headers: { "content-type": "image/svg+xml", "cache-control": "public, max-age=86400" } });
    if (p === "/favicon.ico" || p === "/apple-touch-icon.png" || p === "/apple-touch-icon-precomposed.png") {
      const ico = p === "/favicon.ico";
      const bin = Uint8Array.from(atob(ico ? FAVICON_ICO_B64 : APPLE_ICON_B64), function (ch) { return ch.charCodeAt(0); });
      return new Response(bin, { headers: { "content-type": ico ? "image/x-icon" : "image/png", "cache-control": "public, max-age=86400" } });
    }

    if (request.method === "OPTIONS") {
      return new Response(null, {
        headers: {
          "access-control-allow-origin": "*",
          "access-control-allow-headers": "content-type,x-agent-token,x-admin-token",
          "access-control-allow-methods": "GET,POST,OPTIONS",
        },
      });
    }

    // ---------------------------------------------------------------- agent side
    if (p === "/api/register" && request.method === "POST") {
      if (!agentOK(request, env)) return json({ error: "bad agent token" }, 403);
      const b = await request.json();
      if (!b.agent_id) return json({ error: "agent_id required" }, 400);
      const t = now();
      await env.DB.prepare(
        `INSERT INTO agents (id,hostname,os,agent_version,first_seen,last_seen)
         VALUES (?1,?2,?3,?4,?5,?5)
         ON CONFLICT(id) DO UPDATE SET hostname=?2, os=?3, agent_version=?4, last_seen=?5`
      ).bind(b.agent_id, b.hostname || "", b.os || "", b.agent_version || "", t).run();
      return json({ ok: true, server_time: t });
    }

    if (p === "/api/poll" && request.method === "GET") {
      if (!agentOK(request, env)) return json({ error: "bad agent token" }, 403);
      const id = url.searchParams.get("agent");
      if (!id) return json({ error: "agent required" }, 400);
      await env.DB.prepare(`UPDATE agents SET last_seen=?1 WHERE id=?2`).bind(now(), id).run();
      // Self-heal: if the PC rebooted or the agent died mid-job, the row would sit on 'running'
      // forever and the dashboard would misreport what the machine is doing. The agent kills its
      // own work at timeout_s, so anything past timeout_s + 120 is genuinely orphaned.
      await env.DB.prepare(
        `UPDATE jobs SET status='queued', started_at=NULL
          WHERE status='running' AND started_at IS NOT NULL
            AND started_at < ?1 - (COALESCE(timeout_s,900) + 120)`
      ).bind(now()).run();
      /* ⭐ priority, added for the Studio panel's "run this next". The order is
         priority first and THEN id, so a queue with nothing bumped behaves
         exactly as it always did. The column is added guarded and idempotently;
         if it is somehow absent the query falls back to the original FIFO one
         rather than costing the agent its work. Nothing else about poll moves. */
      try { await ensureJobPriority(env); } catch (e) { /* the fallback below covers it */ }
      let job = null;
      try {
        job = await env.DB.prepare(
          `SELECT id,label,kind,command,timeout_s FROM jobs
            WHERE status='queued' AND (agent_id IS NULL OR agent_id=?1)
            ORDER BY priority DESC, id LIMIT 1`
        ).bind(id).first();
      } catch (e) {
        job = await env.DB.prepare(
          `SELECT id,label,kind,command,timeout_s FROM jobs
            WHERE status='queued' AND (agent_id IS NULL OR agent_id=?1)
            ORDER BY id LIMIT 1`
        ).bind(id).first();
      }
      if (!job) return json({ job: null });
      await env.DB.prepare(
        `UPDATE jobs SET status='running', started_at=?1, agent_id=?2 WHERE id=?3 AND status='queued'`
      ).bind(now(), id, job.id).run();
      return json({ job });
    }

    if (p === "/api/result" && request.method === "POST") {
      if (!agentOK(request, env)) return json({ error: "bad agent token" }, 403);
      const b = await request.json();
      const o = cap(b.stdout), e = cap(b.stderr);
      await env.DB.prepare(
        `UPDATE jobs SET status=?1, finished_at=?2, exit_code=?3, stdout=?4, stderr=?5, truncated=?6 WHERE id=?7`
      ).bind(
        b.exit_code === 0 ? "done" : "failed",
        now(), b.exit_code ?? -1, o.text, e.text, (o.cut || e.cut) ? 1 : 0, b.job_id
      ).run();
      return json({ ok: true });
    }

    if (p === "/api/stats" && request.method === "POST") {
      if (!agentOK(request, env)) return json({ error: "bad agent token" }, 403);
      const b = await request.json();
      const t = now();
      await env.DB.prepare(
        `INSERT INTO stats (agent_id,ts,gpu_json,cpu_pct,ram_used_mb,ram_total_mb,disk_json)
         VALUES (?1,?2,?3,?4,?5,?6,?7)`
      ).bind(
        b.agent_id, t, JSON.stringify(b.gpu || []), b.cpu_pct ?? null,
        b.ram_used_mb ?? null, b.ram_total_mb ?? null, JSON.stringify(b.disk || [])
      ).run();
      await env.DB.prepare(`UPDATE agents SET last_seen=?1 WHERE id=?2`).bind(t, b.agent_id).run();
      if (b.inbox_url) {
        await env.DB.prepare(`UPDATE agents SET inbox_url=?1 WHERE id=?2`)
          .bind(b.inbox_url, b.agent_id).run();
      }
      if (b.specs) {
        await env.DB.prepare(`UPDATE agents SET specs_json=?1 WHERE id=?2`)
          .bind(JSON.stringify(b.specs), b.agent_id).run();
      }
      return json({ ok: true });
    }

    // Rich per-render progress, posted by the ComfyUI driver itself (not the agent) so it can
    // carry real sampler steps, the exact model filename and an ETA. Own table, created lazily.
    if (p === "/api/progress" && request.method === "POST") {
      if (!agentOK(request, env)) return json({ error: "bad agent token" }, 403);
      const b = await request.json();
      await env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS render_progress (agent_id TEXT PRIMARY KEY, ts INTEGER, payload TEXT)`
      ).run();
      await env.DB.prepare(
        `INSERT INTO render_progress (agent_id,ts,payload) VALUES (?1,?2,?3)
         ON CONFLICT(agent_id) DO UPDATE SET ts=?2, payload=?3`
      ).bind(b.agent_id || "unknown", now(), JSON.stringify(b.payload || {})).run();
      return json({ ok: true });
    }

    if (p === "/api/live" && request.method === "POST") {
      if (!agentOK(request, env)) return json({ error: "bad agent token" }, 403);
      const b = await request.json();
      const t = cap(b.tail || "");
      await env.DB.prepare(
        `INSERT INTO live (agent_id,ts,job_id,label,elapsed_s,task,item,source,dest,done_bytes,total_bytes,rate_bps,gpu_json,tail)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)
         ON CONFLICT(agent_id) DO UPDATE SET
           ts=?2, job_id=?3, label=?4, elapsed_s=?5, task=?6, item=?7, source=?8, dest=?9,
           done_bytes=?10, total_bytes=?11, rate_bps=?12, gpu_json=?13, tail=?14`
      ).bind(
        b.agent_id, now(), b.job_id ?? null, b.label || "", b.elapsed_s ?? null,
        b.task || "", b.item || "", b.source || "", b.dest || "",
        b.done_bytes ?? null, b.total_bytes ?? null, b.rate_bps ?? null,
        JSON.stringify(b.gpu || []), t.text
      ).run();
      // ⭐⭐⭐ THE BRAKE. Bob, 2026-08-16: "I JUST CAN'T BELIEVE THAT THIS IS A BURNING TRAIN WITH NO
      // BRAKES". He was right, and this response is where the brake had to go: the agent POSTs here
      // every 4 seconds for the whole life of a job, so it is the ONLY channel that reaches a job
      // that is already RUNNING. /api/poll never fires again once work has started, and the inbox
      // tunnel serves files only. If the row is no longer 'running', an operator cancelled it and
      // the agent must abort the work now.
      let cancel = false;
      if (b.job_id) {
        const row = await env.DB.prepare(`SELECT status FROM jobs WHERE id=?1`)
          .bind(b.job_id).first();
        cancel = !!row && row.status !== "running";
      }
      return json({ ok: true, cancel });
    }

    if (p === "/api/render" && request.method === "POST") {
      if (!agentOK(request, env) && !adminOK(request, env, url)) return json({ error: "forbidden" }, 403);
      const b = await request.json();
      const vs = b.video_seconds ?? (b.frames && b.fps ? b.frames / b.fps : null);
      await env.DB.prepare(
        `INSERT INTO renders (ts,shot,model,resolution,frames,fps,video_seconds,gpu_seconds,peak_vram_mb,gpu_name,kept,seed,notes)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)`
      ).bind(
        now(), b.shot || "", b.model || "", b.resolution || "", b.frames ?? null, b.fps ?? null,
        vs, b.gpu_seconds ?? null, b.peak_vram_mb ?? null, b.gpu_name || "",
        b.kept === undefined ? null : (b.kept ? 1 : 0), b.seed || "", b.notes || ""
      ).run();
      return json({ ok: true });
    }

    // ---------------------------------------------------------------- admin side
    if (p === "/api/enqueue" && request.method === "POST") {
      if (!adminOK(request, env, url)) return json({ error: "forbidden" }, 403);
      const b = await request.json();
      if (!b.command) return json({ error: "command required" }, 400);
      /* priority: the poll query orders by (priority DESC, id), so a maintenance job
         can be put ahead of a long render backlog without cancelling anyone's work.
         Absent or 0 keeps the historical strict-FIFO behaviour exactly. */
      await ensureJobPriority(env);
      const prio = Number.isFinite(Number(b.priority)) ? Math.trunc(Number(b.priority)) : 0;
      const r = await env.DB.prepare(
        `INSERT INTO jobs (agent_id,label,kind,command,status,created_at,timeout_s,priority)
         VALUES (?1,?2,?3,?4,'queued',?5,?6,?7)`
      ).bind(b.agent_id || null, b.label || "", b.kind || "shell", b.command, now(),
             b.timeout_s || 900, prio).run();
      // safety net (27 Nov): scripts that never ACK -> clear replies of a 100-job window, 300+ jobs back
      // (primary-key range = ~100 rows touched per enqueue, never a table scan)
      try { const nid = r.meta.last_row_id;
        await env.DB.prepare(`UPDATE jobs SET stdout=NULL, stderr=NULL WHERE id BETWEEN ?1 AND ?2
          AND status IN ('done','failed','cancelled','error','timeout') AND stdout IS NOT NULL`)
          .bind(nid - 400, nid - 300).run(); } catch (e) {}
      return json({ ok: true, id: r.meta.last_row_id, priority: prio });
    }

    // ⭐⭐⭐ THE KILLSWITCH (2026-09-05). Independent of the job agent on purpose.
    // POST /api/killswitch {"arm":true}  — admin, arms a kill; the rig's watchdog picks it up in ~3 s
    // POST /api/killswitch {"arm":false} — disarm
    // GET  /api/killswitch               — agent-token; what the watchdog polls
    // GET  /api/killswitch?ack=<ts>      — watchdog reports it acted, which disarms that arming
    if (p === "/api/killswitch") {
      const admin = adminOK(request, env, url);
      if (!admin && !agentOK(request, env)) return json({ error: "forbidden" }, 403);
      await env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS kill_state (k TEXT PRIMARY KEY, armed_at INTEGER, acked_at INTEGER, note TEXT)`
      ).run();
      if (request.method === "POST") {
        if (!admin) return json({ error: "forbidden" }, 403);
        const b = await request.json().catch(() => ({}));
        if (b.arm === false) {
          await env.DB.prepare(
            `INSERT INTO kill_state (k,armed_at,acked_at,note) VALUES ('kill',0,?1,'disarmed')
             ON CONFLICT(k) DO UPDATE SET armed_at=0, acked_at=?1, note='disarmed'`
          ).bind(now()).run();
          return json({ ok: true, armed: false });
        }
        await env.DB.prepare(
          `INSERT INTO kill_state (k,armed_at,acked_at,note) VALUES ('kill',?1,0,?2)
           ON CONFLICT(k) DO UPDATE SET armed_at=?1, acked_at=0, note=?2`
        ).bind(now(), (b.note || "operator stop").slice(0, 200)).run();
        return json({ ok: true, armed: true, armed_at: now() });
      }
      const row = await env.DB.prepare(`SELECT * FROM kill_state WHERE k='kill'`).first();
      const ack = url.searchParams.get("ack");
      if (ack && row && String(row.armed_at) === String(ack)) {
        await env.DB.prepare(`UPDATE kill_state SET acked_at=?1 WHERE k='kill'`).bind(now()).run();
        return json({ ok: true, acked: true });
      }
      const armed = !!row && row.armed_at > 0 && (row.acked_at || 0) < row.armed_at;
      return json({ ok: true, kill: armed, armed_at: row ? row.armed_at : 0, note: row ? row.note : "" });
    }

    if (p === "/api/cancel" && request.method === "POST") {
      if (!adminOK(request, env, url)) return json({ error: "forbidden" }, 403);
      const b = await request.json().catch(() => ({}));
      const ids = b.ids || (b.id ? [b.id] : []);
      if (!ids.length) return json({ error: "id or ids required" }, 400);
      let n = 0;
      for (const id of ids) {
        // ⚠ WAS `AND status='queued'`, which is why a live render could not be stopped: the row was
        // 'running', the UPDATE matched nothing, and the endpoint still answered 200 {cancelled:0}.
        // A cancel that silently refuses the only case you urgently need is worse than no cancel.
        // 'running' is now included; the agent picks the flag up off /api/live within ~4 s and kills
        // the process. Finished rows are still left alone — cancelling history would be a lie.
        const r = await env.DB.prepare(
          `UPDATE jobs SET status='cancelled' WHERE id=?1 AND status IN ('queued','running')`
        ).bind(id).run();
        n += r.meta.changes;
      }
      return json({ ok: true, cancelled: n });
    }

    if (p === "/api/requeue" && request.method === "POST") {
      if (!adminOK(request, env, url)) return json({ error: "forbidden" }, 403);
      const b = await request.json().catch(() => ({}));
      const r = b.id
        ? await env.DB.prepare(`UPDATE jobs SET status='queued', started_at=NULL WHERE id=?1 AND status='running'`).bind(b.id).run()
        : await env.DB.prepare(`UPDATE jobs SET status='queued', started_at=NULL WHERE status='running'`).run();
      return json({ ok: true, requeued: r.meta.changes });
    }

    /* ─────────────────────────────────────────────────── STUDIO (the panel)
       Four endpoints, all behind authed() — a session cookie OR ?k=, the same
       rule every page route already follows. They are the whole contract
       between /studio and the machine: send one, read the state, push one to
       the front, take one out. */

    if (p === "/api/studio/render" && request.method === "POST") {
      if (!(await authed(request, env, url))) return json({ error: "forbidden" }, 403);
      const b = await request.json().catch(() => ({}));
      const prompt = String(b.prompt == null ? "" : b.prompt).trim();
      if (!prompt) return json({ error: "Write a prompt first." }, 400);
      if (prompt.length > 40000) return json({ error: "That prompt is too long (40,000 characters max)." }, 400);

      /* WARN, never block. A prompt without the three blocks still renders —
         it just renders worse — and refusing it in front of an audience would
         be the wrong call. */
      const warnings = [];
      for (const blk of STUDIO_BLOCKS) {
        if (prompt.indexOf(blk) < 0) warnings.push("no " + blk + ": block");
      }

      const preset = STUDIO_PRESETS.find((x) => x.id === b.preset) ||
                     STUDIO_PRESETS.find((x) => x.recommended);
      const dur = STUDIO_DURATIONS.find((x) => x.seconds === Number(b.seconds)) ||
                  STUDIO_DURATIONS.find((x) => x.recommended);
      /* the canvas the model works on is a multiple of 32 - the node steps
         32..16384 by 32 and SNAPS an off-grid value instead of refusing it, so
         round here or the clip is not the size the panel says it is, stores in
         studio_renders, computes an ETA from and prints on the tile. All four
         presets are already multiples of 32; only this override path could be
         off it. */
      const dim = (v, dflt, lo, hi) => {
        const n = Number(v);
        if (!isFinite(n) || n <= 0) return dflt;
        return Math.min(hi, Math.max(lo, Math.round(n / 32) * 32));
      };
      const width = dim(b.width, preset.width, 256, 1536);
      const height = dim(b.height, preset.height, 256, 1792);
      const stepsN = Number(b.steps);
      const steps = isFinite(stepsN) && stepsN > 0 ? Math.min(60, Math.max(1, Math.round(stepsN))) : preset.steps;
      const frames = dur.frames;
      const seedN = Number(b.seed);
      const seed = (String(b.seed == null ? "" : b.seed).trim() !== "" && isFinite(seedN))
        ? Math.abs(Math.round(seedN)) % 1000000
        : Math.floor(Math.random() * 100000);
      const label = String(b.label == null ? "" : b.label)
        .replace(/[^A-Za-z0-9 ._-]/g, "").trim().slice(0, 48);

      await ensureStudio(env);
      const key = studioKey(label);
      const already = await env.DB.prepare(`SELECT key FROM studio_renders WHERE key=?1`).bind(key).first();
      if (already) return json({ error: "clip key collision, press send again" }, 409);
      const cmds = studioCommands({ key, prompt, width, height, frames, steps, seed });

      /* "IF I NEED TO FORCE THIS PROMPT FOR RENDERING JUST AFTER THE CURRENT
         EXECUTION" — the same mechanism as /api/studio/bump, applied at the
         moment it is sent. All three sibling jobs share the number so the
         render, its ffmpeg pass and its cooldown stay together and in order. */
      let prio = 0;
      if (b.priority) {
        const mx = await env.DB.prepare(`SELECT MAX(priority) AS m FROM jobs WHERE status='queued'`).first();
        prio = ((mx && mx.m) ? mx.m : 0) + 1;
      }
      /* kind stays 'shell', which is what /api/enqueue gives stunt_queue.py's
         jobs — the agent treats every job the same and studio_renders is what
         tells these three apart. */
      const put = async (j) => {
        const r = await env.DB.prepare(
          `INSERT INTO jobs (agent_id,label,kind,command,status,created_at,timeout_s,priority)
           VALUES (?1,?2,'shell',?3,'queued',?4,?5,?6)`
        ).bind(STUDIO_AGENT, j.label, j.command, now(), j.timeout_s, prio).run();
        return r.meta.last_row_id;
      };
      /* sequential on purpose: render must hold the lowest id of the three, or
         the FIFO tie-break inside one priority would run ffmpeg first */
      const renderId = await put(cmds.render);
      const processId = await put(cmds.process);
      const coolId = await put(cmds.cool);

      const estMin = studioRenderMin(width, height, frames, steps);
      await env.DB.prepare(
        `INSERT INTO studio_renders
           (key,created_at,label,prompt,preset,seconds,frames,width,height,steps,seed,file,poster,
            render_id,process_id,cool_id,est_render_min)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17)`
      ).bind(key, now(), label || key, prompt, preset.id, dur.seconds, frames, width, height,
             steps, seed, cmds.file, cmds.poster, renderId, processId, coolId, estMin).run();

      const plan = await studioPlan(env);
      const mine = plan.queue.find((q) => q.id === renderId) || null;
      return json({
        ok: true, key, name: cmds.name, file: cmds.file, label: label || key,
        render_id: renderId, process_id: processId, cool_id: coolId,
        position: mine ? mine.position : 1,
        eta_render_min: mine ? mine.start_min + mine.render_min : studioRound(estMin),
        eta_ready_min: mine ? mine.ready_min : studioRound(estMin + STUDIO_PROCESS_MIN),
        width, height, frames, steps, seed, seconds: dur.seconds, preset: preset.id,
        online: plan.online, warnings,
      });
    }

    /* ⭐ ONE call answers the whole screen. Four separate polls would let the
       queue position, the countdown and the "what is it doing now" line
       disagree with each other on the same tick, which is exactly the kind of
       thing an audience notices. */
    if (p === "/api/studio/state") {
      if (!(await authed(request, env, url))) return json({ error: "forbidden" }, 403);
      const plan = await studioPlan(env);
      const rs = await env.DB.prepare(
        `SELECT s.key,s.created_at,s.label,s.preset,s.seconds,s.frames,s.width,s.height,s.steps,
                s.seed,s.file,s.poster,s.render_id,s.process_id,
                jr.status AS r_status, jr.exit_code AS r_exit,
                jp.status AS p_status, jp.finished_at AS p_finished
           FROM studio_renders s
           LEFT JOIN jobs jr ON jr.id = s.render_id
           LEFT JOIN jobs jp ON jp.id = s.process_id
          ORDER BY s.created_at DESC LIMIT 40`).all();
      const results = [];
      for (const r of (rs.results || [])) {
        let state = "unknown";
        if (r.r_status === "queued") state = "queued";
        else if (r.r_status === "running") state = "rendering";
        else if (r.r_status === "failed") state = "failed";
        else if (r.r_status === "cancelled") state = "cancelled";
        else if (r.r_status === "done") {
          state = r.p_status === "done" ? "ready"
                : r.p_status === "failed" ? "failed"
                : r.p_status === "cancelled" ? "cancelled" : "finishing";
        }
        if (state === "queued" || state === "rendering") continue;   // those are the queue's job
        results.push({
          key: r.key, label: r.label || r.key, state,
          file: r.file, seconds: r.seconds, preset: r.preset, seed: r.seed,
          size: r.width + "x" + r.height, steps: r.steps, frames: r.frames,
          created_at: r.created_at, finished_at: r.p_finished || null,
          stream: state === "ready" ? "/sv/" + r.file : null,
          poster: state === "ready" ? "/st/" + r.poster : null,
        });
        if (results.length >= 12) break;
      }
      const waiting = plan.queue.filter((q) => q.studio).length;
      return json({
        server_time: plan.t,
        online: plan.online,
        last_seen_s: plan.lastSeen,
        host: plan.agent ? (plan.agent.hostname || plan.agent.id) : null,
        busy: !!plan.running,
        current: plan.current,
        queue: plan.queue,
        counts: { in_queue: plan.queue.length, clips_waiting: waiting,
                  jobs_queued: plan.order.length, running: plan.running ? 1 : 0 },
        free_in_min: studioRound(plan.acc),
        /* the same raw reading as before, with the H3 question answered on top
           of it — h3_loaded, the threshold it was derived from, and the last
           time the machine actually touched ComfyUI */
        gpu: studioGpuBlock(plan),
        results,
        eta_note: "about — from this machine's own measured render speed",
      });
    }

    /* "IF I NEED TO FORCE THIS PROMPT FOR RENDERING JUST AFTER THE CURRENT
       EXECUTION." The poll query orders by priority DESC then id, so one
       number higher than anything else queued puts a clip next in line
       without disturbing the order of everything behind it. */
    if (p === "/api/studio/bump" && request.method === "POST") {
      if (!(await authed(request, env, url))) return json({ error: "forbidden" }, 403);
      const b = await request.json().catch(() => ({}));
      const id = parseInt(b.id, 10);
      if (!id) return json({ error: "id required" }, 400);
      await ensureStudio(env);
      const s = await env.DB.prepare(
        `SELECT render_id,process_id,cool_id FROM studio_renders
          WHERE render_id=?1 OR process_id=?1 OR cool_id=?1`).bind(id).first();
      const ids = s ? [s.render_id, s.process_id, s.cool_id] : [id];
      const mx = await env.DB.prepare(`SELECT MAX(priority) AS m FROM jobs WHERE status='queued'`).first();
      const nextP = ((mx && mx.m) ? mx.m : 0) + 1;
      /* ⚠ THE CLIP ON THE MACHINE MUST NOT BE OVERTAKEN BY ITS OWN TAIL. Its
         render is already paid for, and its ffmpeg pass and its GPU cooldown
         are still sitting in the queue at the old priority. Leaving them behind
         a fresh 35-minute render means a FINISHED clip is unwatchable for half
         an hour - and the panel cannot even show it waiting, because studioPlan
         folds a process job into its render and that render is no longer
         queued - and it skips the 45 C cooldown that has to run before the next
         render starts, so the bumped clip renders on a hot card. One step above
         the bumped clip, so the bump still does what it says. */
      const run = await env.DB.prepare(
        `SELECT id FROM jobs WHERE status='running' AND agent_id=?1
          ORDER BY id DESC LIMIT 1`).bind(STUDIO_AGENT).first();
      if (run && ids.indexOf(run.id) < 0) {
        const rs = await env.DB.prepare(
          `SELECT render_id,process_id,cool_id FROM studio_renders
            WHERE render_id=?1 OR process_id=?1 OR cool_id=?1`).bind(run.id).first();
        if (rs) {
          for (const sib of [rs.render_id, rs.process_id, rs.cool_id]) {
            await env.DB.prepare(
              `UPDATE jobs SET priority=?1 WHERE id=?2 AND status='queued'`
            ).bind(nextP + 1, sib).run();
          }
        }
      }
      let moved = 0;
      for (const jid of ids) {
        const r = await env.DB.prepare(
          `UPDATE jobs SET priority=?1 WHERE id=?2 AND status='queued'`).bind(nextP, jid).run();
        moved += r.meta.changes;
      }
      const plan = await studioPlan(env);
      const mine = plan.queue.find((q) => q.id === (s ? s.render_id : id)) || null;
      return json({ ok: true, moved, priority: nextP,
                    position: mine ? mine.position : null,
                    ready_min: mine ? mine.ready_min : null,
                    note: moved ? null : "nothing to move — it is already running or finished" });
    }

    if (p === "/api/studio/cancel" && request.method === "POST") {
      if (!(await authed(request, env, url))) return json({ error: "forbidden" }, 403);
      const b = await request.json().catch(() => ({}));
      const id = parseInt(b.id, 10);
      if (!id) return json({ error: "id required" }, 400);
      await ensureStudio(env);
      const s = await env.DB.prepare(
        `SELECT render_id,process_id,cool_id FROM studio_renders
          WHERE render_id=?1 OR process_id=?1 OR cool_id=?1`).bind(id).first();
      const ids = s ? [s.render_id, s.process_id, s.cool_id] : [id];
      /* 'running' is included for the same reason /api/cancel includes it: the
         agent reads the flag off its /api/live reply within ~4 s and stops the
         work. Finished rows are left alone — cancelling history would be a lie. */
      let n = 0;
      for (const jid of ids) {
        const r = await env.DB.prepare(
          `UPDATE jobs SET status='cancelled' WHERE id=?1 AND status IN ('queued','running')`
        ).bind(jid).run();
        n += r.meta.changes;
      }
      return json({ ok: true, cancelled: n, key: s ? s.key : null });
    }

    /* ⭐ THE GPU CONTROL. Bob, 2026-09-23: "put the h3 back on gpu and also make
       a toggle on/off button so I can free the GPU from H3 and Put it back
       there." Three actions, one shape: each is a shell job for the agent,
       because nothing here can reach 127.0.0.1:8188 — the same route every
       render already takes. Nothing about the CURRENT state is written down;
       the panel derives that from the VRAM the machine reports. */
    if (p === "/api/studio/gpu" && request.method === "POST") {
      if (!(await authed(request, env, url))) return json({ error: "forbidden" }, 403);
      const b = await request.json().catch(() => ({}));
      const action = String(b.action == null ? "" : b.action).trim();
      if (["release", "load", "restart"].indexOf(action) < 0) {
        return json({ error: "action must be release, load or restart" }, 400);
      }
      await ensureStudio(env);
      const plan = await studioPlan(env);

      /* ⚠⚠ THE ONE REFUSAL, AND IT IS THE POINT OF THIS BLOCK. /free unloads the
         models out from under a sampler that is mid-graph, and a restart kills
         ComfyUI outright; either one during a render throws away however many
         minutes it has already spent — up to 35 of them. The test is
         studioIsRenderJob, the same classification the ETA walk uses, so the
         panel cannot say "rendering" while this says "nothing is rendering".
         An ffmpeg pass, a cooldown and the GPU jobs themselves are not renders
         and are not blocked: none of them touches the weights. */
      const rend = action === "load" ? null : studioRunningRender(plan);
      if (rend) {
        const c = plan.current;
        const mine = c && c.id === rend.id;
        const what = (mine && (c.clip || c.label)) || rend.label || "A clip";
        return json({
          error: what + " is rendering right now" +
                 (mine && c.eta_min != null ? " (about " + c.eta_min + " min left)" : "") + ". " +
                 (action === "release" ? "Freeing the card" : "Restarting ComfyUI") +
                 " would kill it. Wait for it to finish, or take it out of the queue first.",
          busy: true, running_id: rend.id, running_label: rend.label,
        }, 409);
      }

      if (action === "load") {
        /* ⚠ NORMAL priority, deliberately. There is no preload endpoint: the
           weights load on the way into the next render, so a render already in
           the queue does this job for free. Jumping a warm-up in front of real
           work would buy nothing and would surprise whoever queued it. If
           anything is ahead, the answer says so instead of hiding it. */
        const w = await studioQueueWarm(env, 0);
        if (!w) return json({ error: "clip key collision, press it again" }, 409);
        const after = await studioPlan(env);
        const mine = after.queue.find((q) => q.id === w.renderId) || null;
        const startMin = mine ? mine.start_min : studioRound(after.headMin);
        const ahead = mine ? mine.position - 1 : 0;
        return json({
          ok: true, action, key: w.key, label: STUDIO_WARM.label,
          job_id: w.renderId, render_id: w.renderId, process_id: w.processId, cool_id: w.coolId,
          position: mine ? mine.position : 1,
          starts_in_min: startMin,
          /* the weights go on the card as the warm-up STARTS, not when it ends —
             that is the whole question being answered, so it is the number
             given, and the clip's own finish is reported separately */
          eta_min: studioRound(startMin + 1),
          ready_min: mine ? mine.ready_min : studioRound(w.estMin + STUDIO_PROCESS_MIN),
          seed: w.seed, file: w.file, online: after.online,
          said: "Warm-up render queued" + (mine && mine.position > 1 ? " at number " + mine.position : "") +
                ". H3 is back on the card " + studioAbout(startMin + 1) +
                ", as the warm-up starts." +
                (ahead > 0 ? " " + ahead + " job" + (ahead === 1 ? " is" : "s are") +
                             " ahead of it, and would have loaded H3 anyway." : "") +
                (after.online ? "" : " The render machine is not reporting in — it runs when it is back."),
        });
      }

      /* release and restart both run NEXT: one number above everything queued,
         exactly as /api/studio/bump does.
         ⚠ This DOES step in front of an in-flight clip's own ffmpeg pass and
         cooldown, which the bump path goes out of its way not to do — and it is
         safe here for the reason that rule exists: what bump strands a finished
         clip behind is a 35-minute render. These two take seconds. Neither
         touches the file ffmpeg is about to write, and freeing the card before
         a cooldown does not make the card hotter. */
      const mx = await env.DB.prepare(`SELECT MAX(priority) AS m FROM jobs WHERE status='queued'`).first();
      const topP = ((mx && mx.m) ? mx.m : 0) + 1;
      const job = STUDIO_GPU_JOBS[action];
      const ins = await env.DB.prepare(
        `INSERT INTO jobs (agent_id,label,kind,command,status,created_at,timeout_s,priority)
         VALUES (?1,?2,'shell',?3,'queued',?4,?5,?6)`
      ).bind(STUDIO_AGENT, job.label, studioGuard(job.command), now(), job.timeout_s, topP).run();
      const busyWith = plan.running ? (plan.current && (plan.current.clip || plan.current.label)) || plan.running.label : null;
      return json({
        ok: true, action, job_id: ins.meta.last_row_id, label: job.label, priority: topP,
        starts_in_min: studioRound(plan.headMin),
        eta_min: studioRound(plan.headMin + job.min),
        online: plan.online,
        said: (action === "release" ? "Queued to run next. The card is free " : "Queued to run next. ComfyUI is back ") +
              studioAbout(plan.headMin + job.min) + "." +
              (busyWith ? " " + busyWith + " has to finish first." : "") +
              (plan.online ? "" : " The render machine is not reporting in — it runs when it is back."),
      });
    }

    if (p === "/api/agents") {
      if (!adminOK(request, env, url)) return json({ error: "forbidden" }, 403);
      const { results } = await env.DB.prepare(`SELECT * FROM agents ORDER BY last_seen DESC`).all();
      return json({ agents: results, server_time: now() });
    }

    if (p === "/api/jobs") {
      if (!adminOK(request, env, url)) return json({ error: "forbidden" }, 403);
      const lim = Math.min(parseInt(url.searchParams.get("limit") || "40", 10), 200);
      const { results } = await env.DB.prepare(
        `SELECT id,agent_id,label,kind,status,created_at,started_at,finished_at,exit_code,truncated,
                substr(command,1,400) AS command FROM jobs ORDER BY id DESC LIMIT ?1`
      ).bind(lim).all();
      return json({ jobs: results });
    }

    // ACK (Bob 27 Nov): the driver has read the reply -> drop the bulky text, keep the small job row.
    // D1 hit the 500 MB free cap on 27 Nov because every reply was kept forever.
    if (/^\/api\/job\/\d+\/ack$/.test(p) && request.method === "POST") {
      if (!adminOK(request, env, url)) return json({ error: "forbidden" }, 403);
      const id = parseInt(p.split("/")[3], 10);
      const r = await env.DB.prepare(
        `UPDATE jobs SET stdout=NULL, stderr=NULL, command=substr(command,1,400)
         WHERE id=?1 AND status IN ('done','failed','cancelled','error','timeout')`).bind(id).run();
      return json({ ok: true, id, cleared: r.meta.changes || 0 });
    }

    if (p.startsWith("/api/job/")) {
      if (!adminOK(request, env, url)) return json({ error: "forbidden" }, 403);
      const id = parseInt(p.split("/").pop(), 10);
      const job = await env.DB.prepare(`SELECT * FROM jobs WHERE id=?1`).bind(id).first();
      return job ? json({ job }) : json({ error: "not found" }, 404);
    }

    if (p === "/api/stats/latest") {
      if (!adminOK(request, env, url)) return json({ error: "forbidden" }, 403);
      const { results } = await env.DB.prepare(
        `SELECT * FROM stats ORDER BY id DESC LIMIT ?1`
      ).bind(Math.min(parseInt(url.searchParams.get("limit") || "60", 10), 500)).all();
      return json({ stats: results });
    }

    if (p === "/api/renders") {
      if (!adminOK(request, env, url)) return json({ error: "forbidden" }, 403);
      const { results } = await env.DB.prepare(`SELECT * FROM renders ORDER BY id DESC LIMIT 300`).all();
      const agg = await env.DB.prepare(
        `SELECT model,
                COUNT(*) AS clips,
                SUM(video_seconds) AS vid_s,
                SUM(gpu_seconds) AS gpu_s,
                MAX(peak_vram_mb) AS peak_vram,
                SUM(CASE WHEN kept=1 THEN 1 ELSE 0 END) AS kept,
                SUM(CASE WHEN kept IS NOT NULL THEN 1 ELSE 0 END) AS judged
           FROM renders GROUP BY model ORDER BY clips DESC`
      ).all();
      return json({ renders: results, by_model: agg.results });
    }

    if (p === "/api/live") {
      if (!adminOK(request, env, url)) return json({ error: "forbidden" }, 403);
      const t = now();
      let row = await env.DB.prepare(`SELECT * FROM live ORDER BY ts DESC LIMIT 1`).first();
      const a = await env.DB.prepare(`SELECT id,hostname,last_seen FROM agents ORDER BY last_seen DESC LIMIT 1`).first();
      const job = await env.DB.prepare(
        `SELECT id,label,command,started_at,timeout_s FROM jobs WHERE status='running' ORDER BY id DESC LIMIT 1`
      ).first();

      // The agent's own 4-second stream is the good source. But an older agent — or one busy
      // inside a long job it cannot be updated during — leaves that table stale while the machine
      // is plainly working. Rather than show "idle" over a running job, derive what we can from
      // the 60-second heartbeats that ARE arriving. Marked as derived so nobody mistakes the
      // granularity for the real stream.
      const stale = !row || !row.job_id || (t - row.ts) > 25;
      if (stale && job) {
        const st = await env.DB.prepare(
          `SELECT ts, gpu_json, disk_json FROM stats ORDER BY ts DESC LIMIT 2`
        ).all();
        const at0 = await env.DB.prepare(
          `SELECT disk_json FROM stats WHERE ts <= ?1 ORDER BY ts DESC LIMIT 1`
        ).bind(job.started_at + 5).first();
        const freeOf = (js) => {
          try { const d = JSON.parse(js || "[]").find(x => x.drive === "D"); return d ? d.free_gb : null; }
          catch (e) { return null; }
        };
        const nowFree = st.results[0] ? freeOf(st.results[0].disk_json) : null;
        const prevFree = st.results[1] ? freeOf(st.results[1].disk_json) : null;
        const startFree = at0 ? freeOf(at0.disk_json) : null;
        const GB = 1073741824;
        let done = null, rate = null;
        if (nowFree != null && startFree != null) done = Math.round((startFree - nowFree) * GB);
        if (nowFree != null && prevFree != null && st.results[1]) {
          const dt = st.results[0].ts - st.results[1].ts;
          if (dt > 0) rate = ((prevFree - nowFree) * GB) / dt;
        }
        row = {
          agent_id: a ? a.id : "",
          ts: st.results[0] ? st.results[0].ts : t,
          job_id: job.id,
          label: job.label,
          elapsed_s: t - job.started_at,
          task: /download/i.test(job.label) ? "download" : (/render|bench/i.test(job.label) ? "render" : "shell"),
          item: job.label,
          source: "",
          dest: "",
          done_bytes: done && done > 0 ? done : null,
          total_bytes: null,
          rate_bps: rate && rate > 0 ? rate : null,
          gpu_json: st.results[0] ? st.results[0].gpu_json : "[]",
          tail: "",
          derived: 1,
        };
      }
      // Driver-reported render progress, if it is fresh. Stale rows are dropped rather than
      // shown, so the bar never lies about a finished job.
      let prog = null;
      try {
        const pr = await env.DB.prepare(
          `SELECT ts,payload FROM render_progress ORDER BY ts DESC LIMIT 1`
        ).first();
        if (pr && (t - pr.ts) < 45) prog = { ...JSON.parse(pr.payload || "{}"), reported_ago: t - pr.ts };
      } catch (e) { /* table not created yet */ }

      // Fallback progress for ANY running job, from our own measured history: jobs that look
      // like this one (same kind of command) and actually finished. A render without the live
      // driver, a cooldown, a download — all get a real bar instead of a bare elapsed counter.
      let est = null;
      if (job && job.started_at) {
        // Deliberately does NOT filter on `command`: our render jobs embed multi-KB base64
        // payloads, and a LIKE scan over that column blew the worker up with a 1101. Long jobs
        // on this box are renders, so duration alone is a good enough family key.
        const longJob = (job.timeout_s || 0) >= 1800;
        let med = null, sampleN = 0;
        if (longJob) {
          const rs = await env.DB.prepare(
            `SELECT (finished_at-started_at) AS d FROM jobs
              WHERE status='done' AND started_at IS NOT NULL AND finished_at IS NOT NULL
                AND (finished_at-started_at) > 600
              ORDER BY id DESC LIMIT 7`
          ).all();
          const ds = (rs.results || []).map(r => r.d).sort((x, y) => x - y);
          sampleN = ds.length;
          if (sampleN) med = ds[Math.floor(sampleN / 2)];
        }
        const elapsed = t - job.started_at;
        const expected = med || job.timeout_s || null;
        est = {
          elapsed_s: elapsed,
          expected_s: expected,
          basis: med ? `median of the last ${sampleN} long jobs measured on this machine`
                     : (job.timeout_s ? "the job's timeout — no comparable history yet" : null),
          percent: expected ? Math.min(99, Math.round(1000 * elapsed / expected) / 10) : null,
          eta_s: expected ? Math.max(0, expected - elapsed) : null,
          is_render: longJob,
        };
      }
      const jobOut = job ? { id: job.id, label: job.label, started_at: job.started_at, timeout_s: job.timeout_s } : null;
      return json({ live: row || null, agent: a || null, running_job: jobOut,
                    progress: prog, estimate: est, server_time: t });
    }

    if (p === "/api/ledger" && request.method === "POST") {
      if (!adminOK(request, env, url)) return json({ error: "forbidden" }, 403);
      const b = await request.json();
      const rows = Array.isArray(b.rows) ? b.rows : [b];
      for (const r of rows) {
        await env.DB.prepare(
          `INSERT INTO ledger (ts,topic,claim,value,source,status) VALUES (?1,?2,?3,?4,?5,?6)`
        ).bind(now(), r.topic || "", r.claim || "", r.value || "", r.source || "", r.status || "estimated").run();
      }
      return json({ ok: true, inserted: rows.length });
    }

    if (p === "/api/ledger") {
      if (!adminOK(request, env, url)) return json({ error: "forbidden" }, 403);
      const { results } = await env.DB.prepare(`SELECT * FROM ledger ORDER BY id DESC LIMIT 400`).all();
      return json({ ledger: results });
    }


    // ================================================================ GALLERY
    // Bob, 2026-08-07: "All videos that get generated must be shown in a gallery here in bridge, and
    // I must be able to play them from the BEAST machine ... Make sure the speed isn't compromised.
    // I don't want to put these videos anywhere else!!"
    //
    // HOW THIS WORKS, and why it is not slow:
    // The Beast has no inbound port; it exposes a Cloudflare quick tunnel and reports the current
    // hostname as agents.inbox_url. Naively proxying every play through that tunnel would push a
    // 6 MB file over a home uplink on EVERY view, which is exactly the speed problem to avoid.
    // So /v/<file> is EDGE CACHED: the first play pulls the file from the Beast once, and every
    // play after that is served from Cloudflare's cache in the viewer's own region. The Beast is
    // touched once per file, not once per view.
    //
    // R2 would be the textbook answer and is a drop-in replacement here, but R2 is NOT ENABLED on
    // this account (API returns 10042 "Please enable R2 through the Cloudflare Dashboard"), which
    // needs a dashboard click. This design needs nothing enabled and no card on file.

    // ── per-asset state: used (red) / removed (hidden) / caption + hashtags ──────────────────
    // Bob, 2026-08-09: "add option to delete from bridge for videos and audios, or mark red, which
    // have been already used to upload or already used ... add a small post alongside each
    // image/video which is of 5-6 words or nearby and 3-5 viral hashtags"
    if (p === "/api/asset" && request.method === "POST") {
      if (!(await authed(request, env, url))) return json({ error: "forbidden" }, 403);
      const b = await request.json().catch(() => ({}));
      if (!b.name) return json({ error: "name required" }, 400);
      await ensureAssetState(env);
      const cur = await env.DB.prepare(`SELECT * FROM asset_state WHERE name=?1`).bind(b.name).first();
      const used = b.used === undefined ? (cur ? cur.used : 0) : (b.used ? 1 : 0);
      const removed = b.removed === undefined ? (cur ? cur.removed : 0) : (b.removed ? 1 : 0);
      /* `va` behaves exactly like used/removed: absent in the body means "leave it alone",
         so the existing mark-used and remove buttons cannot clear a VA flag by omission. */
      const va = b.va === undefined ? (cur ? (cur.va || 0) : 0) : (b.va ? 1 : 0);
      const vaAt = va ? ((cur && cur.va && cur.va_at) ? cur.va_at : now()) : null;
      /* marked date: kept while it stays used, stamped on the first mark, cleared on unmark.
         Rows marked before used_at existed fall back to updated_at (their last change). */
      const usedAt = used ? ((cur && cur.used) ? (cur.used_at || cur.updated_at || now()) : now()) : null;
      await env.DB.prepare(
        `INSERT INTO asset_state (name, kind, used, removed, caption, hashtags, updated_at, va, va_at, used_at)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)
         ON CONFLICT(name) DO UPDATE SET kind=?2, used=?3, removed=?4, updated_at=?7, va=?8, va_at=?9, used_at=?10`
      ).bind(b.name, b.kind || (/\.mp4$/i.test(b.name) ? "video" : "image"), used, removed,
             cur ? cur.caption : null, cur ? cur.hashtags : null, now(), va, vaAt, usedAt).run();
      return json({ ok: true, name: b.name, used, removed, va, used_at: usedAt });
    }

    // bulk caption/hashtag upsert — written from the recipe side, where the trade is actually known
    if (p === "/api/asset/meta" && request.method === "POST") {
      if (!adminOK(request, env, url)) return json({ error: "forbidden" }, 403);
      const b = await request.json().catch(() => ({}));
      const rows = b.items || [];
      if (!rows.length) return json({ error: "items required" }, 400);
      await ensureAssetState(env);
      // Every caption must be unique (Bob 10-14: two clips carried the same post and the VA would
      // have published it twice). Checked against the batch AND every other live file before ANY
      // write, so a rejected batch changes nothing and the queue that sent it sees a loud 409.
      const norm = function (s) { return String(s || "").trim().toLowerCase().replace(/\s+/g, " "); };
      const clashes = [], seen = {};
      for (const it of rows) {
        const c = norm(it.caption);
        if (!it.name || !c) continue;
        if (seen[c] && seen[c] !== it.name) { clashes.push({ name: it.name, same_as: seen[c] }); continue; }
        seen[c] = it.name;
      }
      const live = await env.DB.prepare(
        `SELECT name, caption FROM asset_state WHERE caption IS NOT NULL AND COALESCE(removed,0)=0`).all();
      const batchNames = {};
      for (const it of rows) if (it.name) batchNames[it.name] = 1;
      for (const r of (live.results || [])) {
        const c = norm(r.caption);
        if (seen[c] && seen[c] !== r.name && !batchNames[r.name]) clashes.push({ name: seen[c], same_as: r.name });
      }
      if (clashes.length) return json({ error: "duplicate caption — every video needs its own", clashes: clashes }, 409);
      let n = 0;
      for (const it of rows) {
        if (!it.name) continue;
        await env.DB.prepare(
          `INSERT INTO asset_state (name, kind, used, removed, caption, hashtags, updated_at)
           VALUES (?1,?2,0,0,?3,?4,?5)
           ON CONFLICT(name) DO UPDATE SET caption=?3, hashtags=?4, updated_at=?5`
        ).bind(it.name, it.kind || (/\.mp4$/i.test(it.name) ? "video" : "image"),
               it.caption || null, it.hashtags || null, now()).run();
        n++;
      }
      return json({ ok: true, upserted: n });
    }

    if (p === "/api/gallery") {
      if (!(await authed(request, env, url))) return json({ error: "forbidden" }, 403);
      const row = await env.DB.prepare(
        `SELECT inbox_url, last_seen FROM agents WHERE inbox_url IS NOT NULL AND inbox_url != ''
          ORDER BY last_seen DESC LIMIT 1`).first();
      if (!row || !row.inbox_url) return json({ videos: [], error: "no inbox url reported yet" });
      // ⚠ Never swallow the upstream failure. The first version did `if (r.ok) items = ...` with no
      // else, so a 403 from the render machine returned an empty gallery and NO error, which looks
      // identical to "no videos yet". Same class of bug as the ComfyUI SSL swallow in driver.py.
      let items = [];
      try {
        const r = await fetch(row.inbox_url + "/api/outputs?t=" + encodeURIComponent(env.UPLOAD_TOKEN),
                              { cf: { cacheTtl: 20 } });
        if (!r.ok) {
          const body = (await r.text()).slice(0, 200);
          return json({ videos: [], error: `render machine returned ${r.status}: ${body}` });
        }
        items = await r.json();
      } catch (e) { return json({ videos: [], error: String(e) }); }
      // the thumbnail manifest carries mtime per file and shares the video's basename, so it
      // doubles as the timestamp source without a second call to the machine
      let mt = {};
      try {
        const tm = await fetch(row.inbox_url + "/get/thumbs/_index.json?t=" +
                               encodeURIComponent(env.UPLOAD_TOKEN), { cache: "no-store" });
        if (tm.ok) for (const x of ((await tm.json()).thumbs || [])) mt[x.name] = x.mtime;
      } catch (e) { /* timestamps are a nicety, not a blocker */ }
      const videos = items
        .filter((x) => /\.mp4$/i.test(x.path) && /^videos\//i.test(x.path))
        .map((x) => ({ path: x.path, name: x.path.replace(/^videos\//i, ""), bytes: x.bytes,
                       // thumb manifest first (it is the poster's own time), then the clip's
                       // own mtime from /api/outputs. Without the second fallback any clip with
                       // no poster scored 0 and "Sort by Date" quietly did nothing.
                       mtime: mt[x.path.replace(/^videos\//i, "").replace(/\.mp4$/i, ".jpg")]
                              || x.mtime || null }))
        .map((x) => ({ ...x, n: parseInt((x.name.match(/_(\d{4})\.mp4$/) || [0, 0])[1], 10) }))
        .sort((a, b) => b.n - a.n);   // newest library number first
      // self-heal: enqueue a thumbnail sweep if anything is missing a poster
      let sweep = null;
      try {
        const man = await fetch(row.inbox_url + "/get/thumbs/_index.json?t=" +
                                encodeURIComponent(env.UPLOAD_TOKEN), { cf: { cacheTtl: 30 } });
        const have = man.ok ? new Set(((await man.json()).thumbs || []).map((x) => x.name)) : null;
        const missing = have
          ? videos.filter((v) => !have.has(v.name.replace(/\.mp4$/i, ".jpg"))).length
          : null;
        if (missing === null || missing > 0) {
          const pending = await env.DB.prepare(
            `SELECT id FROM jobs WHERE label='thumbs-auto' AND status IN ('queued','running') LIMIT 1`
          ).first();
          if (!pending) {
            await env.DB.prepare(
              `INSERT INTO jobs (label, kind, command, timeout_s, status, created_at)
               VALUES ('thumbs-auto','shell',?1,1800,'queued',?2)`
            ).bind(THUMB_SWEEP, now()).run();
            sweep = "enqueued";
          } else { sweep = "already queued"; }
        }
      } catch (e) { sweep = "check failed: " + String(e).slice(0, 80); }
      const vids = await withState(env, videos, "video", url.searchParams.get("all") === "1");
      return json({ videos: vids, agent_last_seen: now() - row.last_seen, thumb_sweep: sweep });
    }

    // Stream one video. Range-aware so the scrub bar works, and edge-cached so the Beast is hit once.
    // ⚠ MEASURED: the library files are 27-41 MB each (the processing job upscales to 1080x1920 at
    // CRF 18), NOT the 5-6 MB of the raw masters. So this must NOT buffer the file to slice ranges
    // itself — arrayBuffer() on a 41 MB body plus a clone for the cache write lands near the 128 MB
    // Worker memory ceiling. It streams instead, and lets the Cache API serve 206s from the stored
    // copy, which is both safer and faster.
    if (p.startsWith("/v/")) {
      if (!(await authed(request, env, url))) return new Response("forbidden", { status: 403 });
      const name = decodeURIComponent(p.slice(3));
      if (!/^[A-Za-z0-9._-]+\.mp4$/.test(name)) return new Response("bad name", { status: 400 });

      // Canonical cache URL drops the token, so every viewer shares one cached copy.
      const clean = new URL("/v/" + encodeURIComponent(name), url.origin).toString();
      const range = request.headers.get("range");
      const cache = caches.default;

      const wantsDownload = !!url.searchParams.get("dl");
      const asDownload = (r) => {
        if (!wantsDownload) return r;
        const dh = new Headers(r.headers);
        dh.set("content-disposition", `attachment; filename="${name}"`);
        return new Response(r.body, { status: r.status, headers: dh });
      };

      const hit = await cache.match(new Request(clean, range ? { headers: { range } } : undefined));
      if (hit) return asDownload(hit);

      const row = await env.DB.prepare(
        `SELECT inbox_url FROM agents WHERE inbox_url IS NOT NULL AND inbox_url != ''
          ORDER BY last_seen DESC LIMIT 1`).first();
      if (!row || !row.inbox_url) return new Response("render machine offline", { status: 503 });

      const origin = await fetch(
        row.inbox_url + "/get/videos/" + encodeURIComponent(name) +
        "?t=" + encodeURIComponent(env.UPLOAD_TOKEN));
      if (!origin.ok) {
        return new Response("render machine returned " + origin.status, { status: 502 });
      }
      const h = new Headers({
        "content-type": "video/mp4",
        "accept-ranges": "bytes",
        // a library file never changes once written; only new numbers are added
        "cache-control": "public, max-age=31536000, immutable",
      });
      const len = origin.headers.get("content-length");
      if (len) h.set("content-length", len);
      const resp = new Response(origin.body, { headers: h });
      ctx.waitUntil(cache.put(new Request(clean), resp.clone()));
      return asDownload(resp);
    }


    // Poster frame for a video. Bob, 2026-08-07: "none of those videos as a thumbnail or a
    // scene/frame from the respective videos itself". Same edge-cache design as /v/: the Beast is
    // touched once per thumbnail, everything after is served from Cloudflare. A thumb is ~30 KB, so
    // a full grid of 72 costs about 2 MB once and nothing thereafter.
    if (p.startsWith("/t/")) {
      if (!(await authed(request, env, url))) return new Response("forbidden", { status: 403 });
      const name = decodeURIComponent(p.slice(3));
      if (!/^[A-Za-z0-9._-]+\.jpg$/.test(name)) return new Response("bad name", { status: 400 });
      const tver = url.searchParams.get("v") || "";
      const clean = new URL("/t/" + encodeURIComponent(name) + (tver ? "?v=" + tver : ""),
                            url.origin).toString();
      const cache = caches.default;
      const hit = await cache.match(new Request(clean));
      if (hit) return hit;
      const row = await env.DB.prepare(
        `SELECT inbox_url FROM agents WHERE inbox_url IS NOT NULL AND inbox_url != ''
          ORDER BY last_seen DESC LIMIT 1`).first();
      if (!row || !row.inbox_url) return new Response("offline", { status: 503 });
      const origin = await fetch(
        row.inbox_url + "/get/thumbs/" + encodeURIComponent(name) +
        "?t=" + encodeURIComponent(env.UPLOAD_TOKEN));
      // A missing thumbnail is normal until the backfill job has run, and must NOT be cached as a
      // failure — otherwise the poster stays blank for a year once the file does appear.
      if (!origin.ok) return new Response("no thumb", { status: 404, headers: { "cache-control": "no-store" } });
      const resp = new Response(origin.body, {
        headers: { "content-type": "image/jpeg",
                   "cache-control": tver ? "public, max-age=31536000, immutable" : "public, max-age=30" },
      });
      if (tver) ctx.waitUntil(cache.put(new Request(clean), resp.clone()));
      return resp;
    }



    // ---------------------------------------------------------------- auth
    if (p === "/login" && request.method === "GET") {
      if (await validSession(request, env)) {
        return new Response(null, { status: 302, headers: { location: "/", "cache-control": "no-store" } });
      }
      return new Response(LOGIN_HTML, {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      });
    }

    if (p === "/login" && request.method === "POST") {
      const form = await request.formData();
      const pw = String(form.get("password") || "");
      const nextUrl = String(form.get("next") || "/");
      // Compare in constant time so a wrong password cannot be narrowed down by timing.
      const want = env.ADMIN_TOKEN || "";
      let diff = pw.length === want.length ? 0 : 1;
      for (let i = 0; i < Math.max(pw.length, want.length); i++) {
        diff |= (pw.charCodeAt(i) || 0) ^ (want.charCodeAt(i) || 0);
      }
      if (diff !== 0 || !want) {
        // A deliberate delay: makes an online guessing attack impractical without any state to keep.
        await new Promise((r) => setTimeout(r, 1200));
        return new Response(LOGIN_HTML.replace("<!--ERR-->",
          '<p class="err">That is not the key. Try again.</p>'), {
          status: 401,
          headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
        });
      }
      const exp = now() + SESSION_HOURS * 3600;
      const token = await signSession(exp, env);
      const safeNext = nextUrl.startsWith("/") && !nextUrl.startsWith("//") ? nextUrl : "/";
      return new Response(null, {
        status: 302,
        headers: {
          location: safeNext,
          "cache-control": "no-store",
          "set-cookie": `afs_session=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; ` +
                        `SameSite=Strict; Max-Age=${SESSION_HOURS * 3600}`,
        },
      });
    }

    if (p === "/logout") {
      return new Response(null, {
        status: 302,
        headers: {
          location: "/login",
          "cache-control": "no-store",
          "set-cookie": "afs_session=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0",
        },
      });
    }

    // ================================================================ IMAGES
    // Bob, 2026-08-08: "I want you to put the image on the Bridge too. And they should be on
    // another page like /images and gallery on /gallery ... the images must also be properly
    // sitting in /images folder ... so that I can collect them from a different pc if needed."
    //
    // Same shape as the video gallery: listed off the render machine, streamed through the worker
    // and EDGE CACHED so the Beast is touched once per file rather than once per view. Stills live
    // in D:\aifilm\out\stills, which is a different folder from out\video (ComfyUI masters) and
    // out\videos (the numbered library) — see the still-pipeline notes.
    // 420px preview for the images grid. Same edge-cache shape as /i/, but a fraction of the bytes.
    // ══ GPU LIBRARIES (2026-10-08): ONE list handler + ONE stream/poster handler for
    // test, senior, anime, sulphur, images and testimages. Each lists rtx6000\<dir> AND
    // rtx5090\<dir> off the uploader's /api/outputs (uncapped since 2026-09) and tags every
    // item with its gpu. Marks/captions are keyed by FILE NAME (withState), so the move to
    // GPU folders kept every one of them.
    {
      const lm = p.match(/^\/api\/(test|senior|anime|sulphur|robowars|heartwarming|maletest|images|testimages)$/);
      if (lm) {
        const L = LIBS[lm[1]];
        if (!(await authed(request, env, url))) return json({ error: "forbidden" }, 403);
        const row = await env.DB.prepare(
          `SELECT inbox_url, last_seen FROM agents WHERE inbox_url IS NOT NULL AND inbox_url != ''
            ORDER BY last_seen DESC LIMIT 1`).first();
        if (!row || !row.inbox_url) return json({ [L.key]: [], error: "no inbox url reported yet" });
        // Never swallow the upstream failure — an empty list and a 403 must not look identical.
        let items = [];
        try {
          const r = await fetch(row.inbox_url + "/api/outputs?t=" + encodeURIComponent(env.UPLOAD_TOKEN),
                                { cf: { cacheTtl: 20 } });
          if (!r.ok) {
            const body = (await r.text()).slice(0, 200);
            return json({ [L.key]: [], error: `render machine returned ${r.status}: ${body}` });
          }
          items = await r.json();
        } catch (e) { return json({ [L.key]: [], error: String(e) }); }
        const have = new Set(items.map((x) => x.path.toLowerCase()));
        // files the sweep deliberately LEFT (GPU unknown) — they must not re-queue it forever
        let leftSet = new Set();
        try {
          const lr = await fetch(row.inbox_url + "/get/_sweep_left.json?t=" + encodeURIComponent(env.UPLOAD_TOKEN),
                                 { cache: "no-store" });
          if (lr.ok) leftSet = new Set(((await lr.json()).left || []).map((x) => String(x).toLowerCase()));
        } catch (e) { /* no manifest yet */ }
        const list = [];
        for (const x of items) {
          const m = x.path.match(/^(rtx6000|rtx5090)\/([^/]+)\/([^/]+)$/i);
          if (!m || m[2].toLowerCase() !== L.dir || !L.ext.test(m[3])) continue;
          list.push({ path: x.path, name: m[3], gpu: m[1].toLowerCase(), bytes: x.bytes, mtime: x.mtime || null,
                      n: L.key === "images" ? parseInt((m[3].match(/(\d+)\.jpg$/i) || [0, 0])[1], 10) : 0 });
        }
        // still in the OLD flat folder (not swept yet, or GPU unknown): shown, tagged GPU ?, never lost
        for (const x of items) {
          const m = x.path.match(/^([^/]+)\/([^/]+)$/);
          if (!m || m[1].toLowerCase() !== L.old || !L.ext.test(m[2]) || m[2].startsWith("_")) continue;
          if (L.old === "senior" && L.dir === "senior" && /^fight_/i.test(m[2])) continue;   // anime's
          list.push({ path: x.path, name: m[2], gpu: "unsorted", bytes: x.bytes, mtime: x.mtime || null,
                      n: L.key === "images" ? parseInt((m[2].match(/(\d+)\.jpg$/i) || [0, 0])[1], 10) : 0 });
        }
        if (L.dir === "anime") for (const x of items) {
          const m = x.path.match(/^senior\/(fight_[^/]+\.mp4)$/i);
          if (m) list.push({ path: x.path, name: m[1], gpu: "unsorted", bytes: x.bytes, mtime: x.mtime || null, n: 0 });
        }
        if (L.key === "images") list.sort((a, b) => b.n - a.n);
        else list.sort((a, b) => a.name.localeCompare(b.name));
        // self-heal: a stray in an old flat folder, a fight_ clip in a senior folder, or a
        // missing poster queues ONE LIB_SWEEP on the Beast (never two at once).
        const strays = items.filter((x) => LIB_OLD_RE.test(x.path) && !/\/_[^/]*$/.test(x.path)
                                           && !leftSet.has(x.path.toLowerCase())).length
                     + items.filter((x) => /^rtx(6000|5090)\/senior\/fight_[^/]*\.mp4$/i.test(x.path)).length
                     + items.filter((x) => /^rtx6000\/[^/]+\/sul_[^/]*$/i.test(x.path)).length;
        const missing = L.t ? list.filter((v) => v.gpu !== "unsorted" && !have.has(
          (v.gpu + "/" + L.dir + "thumbs/" + (L.key === "images" ? v.name : v.name.replace(/\.mp4$/i, ".jpg"))).toLowerCase())).length : 0;
        let sweep = null;
        if (strays > 0 || missing > 0) {
          try {
            const pending = await env.DB.prepare(
              `SELECT id FROM jobs WHERE label='lib-sweep-auto' AND status IN ('queued','running') LIMIT 1`).first();
            if (!pending) {
              await env.DB.prepare(
                `INSERT INTO jobs (agent_id, label, kind, command, timeout_s, status, created_at, priority)
                 VALUES (?1,'lib-sweep-auto','shell',?2,3600,'queued',?3,1)`
              ).bind(STUDIO_AGENT, studioGuard(LIB_SWEEP), now()).run();
              sweep = "enqueued (" + strays + " to move, " + missing + " posters)";
            } else { sweep = "already queued"; }
          } catch (e) { sweep = "check failed: " + String(e).slice(0, 80); }
        }
        const out = await withState(env, list, L.kind, url.searchParams.get("all") === "1");
        const gpus = { rtx6000: out.filter((v) => v.gpu === "rtx6000").length,
                       rtx5090: out.filter((v) => v.gpu === "rtx5090").length,
                       unsorted: out.filter((v) => v.gpu === "unsorted").length };
        return json({ [L.key]: out, gpus, agent_last_seen: now() - row.last_seen, thumb_sweep: sweep });
      }
      // stream / download / poster:  <prefix>[rtx6000/|rtx5090/]<name>
      // Without a gpu segment (old links, the Studio results wall) it tries rtx6000 then rtx5090.
      const pre = p.startsWith("/i/") ? "/i/" : p.slice(0, 4);
      const R = LIB_ROUTES[pre];
      if (R) {
        const L = LIBS[R.lib];
        if (!(await authed(request, env, url))) return new Response("forbidden", { status: 403 });
        let name = decodeURIComponent(p.slice(pre.length)), only = null;
        const gm = name.match(/^(rtx6000|rtx5090|unsorted)\/(.+)$/i);
        if (gm) { only = gm[1].toLowerCase(); name = gm[2]; }
        const isVid = L.key === "videos" && !R.thumb;
        const okName = R.thumb && L.key === "videos" ? /^[A-Za-z0-9._-]+\.jpg$/ : /^[A-Za-z0-9._-]+$/;
        if (!okName.test(name) || !(R.thumb && L.key === "videos" ? true : L.ext.test(name))) {
          return new Response("bad name", { status: 400 });
        }
        const row = await env.DB.prepare(
          `SELECT inbox_url FROM agents WHERE inbox_url IS NOT NULL AND inbox_url != ''
            ORDER BY last_seen DESC LIMIT 1`).first();
        if (!row || !row.inbox_url) return new Response("render machine offline", { status: 503 });
        const tok = "?t=" + encodeURIComponent(env.UPLOAD_TOKEN);
        const get = (g, folder) => fetch(row.inbox_url + "/get/" + (g === "unsorted" ? "" : g + "/") + folder + "/" + encodeURIComponent(name) + tok,
          isVid ? { headers: request.headers.get("range") ? { range: request.headers.get("range") } : {} }
                : { cf: { cacheTtl: 300 } });
        let up = null;
        for (const g of (only ? [only] : LIB_GPUS.concat(["unsorted"]))) {
          const vdir = g === "unsorted" ? L.old : L.dir, tdir = g === "unsorted" ? L.oldt : L.dir + "thumbs";
          // a fight_ clip still in out\senior is listed on Anime
          if (g === "unsorted" && L.dir === "anime" && /^fight_/i.test(name)) {
            up = await get(g, R.thumb ? "seniorthumbs" : "senior");
            if (up.ok || up.status === 206) break;
          }
          up = await get(g, R.thumb ? tdir : vdir);
          // an image whose preview is not made yet: serve the full file for that one card
          if (!up.ok && R.thumb && L.key === "images") up = await get(g, vdir);
          if (up.ok || up.status === 206) break;
        }
        if (!up.ok && up.status !== 206) {
          return new Response(isVid ? "upstream " + up.status : (R.thumb ? "no poster" : "not found"),
                              { status: isVid ? up.status : 404 });
        }
        const h = isVid ? new Headers(up.headers) : new Headers();
        h.set("content-type", isVid ? "video/mp4" : /\.png$/i.test(name) ? "image/png"
                                    : /\.webp$/i.test(name) ? "image/webp" : "image/jpeg");
        h.set("cache-control", isVid ? "no-store" : "public, max-age=300");
        if (!R.thumb && url.searchParams.get("dl")) h.set("content-disposition", 'attachment; filename="' + name + '"');
        else h.delete("content-disposition");
        return new Response(up.body, { status: up.status, headers: h });
      }
    }

    if (p === "/images") {
      if (!(await authed(request, env, url))) {
        return new Response(null, { status: 302, headers: {
          location: "/login?next=" + encodeURIComponent(p), "cache-control": "no-store" } });
      }
      return new Response(IMAGES_HTML, {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      });
    }

    // ================================================================ TEST GALLERY
    // Bob, 2026-08-18: "I want to put these into a new link ... just put it as its with Gallery
    // section and don't make it read only".
    // A second, independent library backed by D:\aifilm\out\test on the render machine. Same page,
    // same controls, same used/removed/caption state — just a different folder, so clips can be
    // staged and reviewed without touching the main videos\ library.
    // ⚠ Additive only: nothing above this block was modified. /api/gallery, /v/, /t/, /api/poll,
    // /api/enqueue and /api/result are untouched, because the render pipeline runs through them.
    // Sulphur stream (/xv/) + poster (/xt/) — same shape as /av/ + /at/, folder out\sulphur.
    // Stream one TEST clip. Same streaming design as /v/ — never buffer the body to slice ranges,
    // the library files are tens of MB and arrayBuffer() would approach the Worker memory ceiling.
    // Images living in the TEST folder. /api/test filters to .mp4 only, so anything Bob dropped
    // in as a JPG/PNG was silently invisible. Same split as the main library (Videos vs Images).
    // Images living in the TEST folder. /api/test filters to .mp4 only, so anything Bob dropped
    // in as a JPG/PNG was silently invisible. Same split as the main library (Videos vs Images).
    // Serve a TEST image (also used as its own thumbnail — these are stills, not video).
    if (p === "/testimages") {
      if (!(await authed(request, env, url))) {
        return new Response(null, { status: 302, headers: {
          location: "/login?next=" + encodeURIComponent(p), "cache-control": "no-store" } });
      }
      return new Response(TEST_IMAGES_HTML(), {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      });
    }

    // Poster frame for a TEST clip. Same edge-cached design as /t/, different folder, so the
    // TEST library shows thumbnails exactly like Videos and Images (Bob's standing rule 2026-08-19).
    // The TEST page is the gallery page pointed at the test endpoints, so there is ONE source of
    // truth for the UI and the two cannot drift apart.
    if (p === "/test") {
      if (!(await authed(request, env, url))) {
        return new Response(null, { status: 302, headers: {
          location: "/login?next=" + encodeURIComponent(p), "cache-control": "no-store" } });
      }
      return new Response(TEST_HTML(), {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      });
    }

    // The SENIOR page — the ~120 "stunt_" clips out of the Test library, on their own page with
    // sort / filter / search that survives a reload (Bob, 2026-09-18). Same auth as every other
    // page; it reads /api/test?all=1 and marks through /api/asset, so nothing new is stored.
    if (p === "/senior") {
      if (!(await authed(request, env, url))) {
        return new Response(null, { status: 302, headers: {
          location: "/login?next=" + encodeURIComponent(p), "cache-control": "no-store" } });
      }
      return new Response(SENIOR_HTML, {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      });
    }

    if (p === "/anime") {
      if (!(await authed(request, env, url))) {
        return new Response(null, { status: 302, headers: {
          location: "/login?next=" + encodeURIComponent(p), "cache-control": "no-store" } });
      }
      return new Response(ANIME_HTML, {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      });
    }

    if (p === "/maletest") {
      if (!(await authed(request, env, url))) {
        return new Response(null, { status: 302, headers: {
          location: "/login?next=" + encodeURIComponent(p), "cache-control": "no-store" } });
      }
      return new Response(MALETEST_HTML, {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      });
    }

    if (p === "/heartwarming") {
      if (!(await authed(request, env, url))) {
        return new Response(null, { status: 302, headers: {
          location: "/login?next=" + encodeURIComponent(p), "cache-control": "no-store" } });
      }
      return new Response(HEARTWARMING_HTML, {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      });
    }

    if (p === "/robowars") {
      if (!(await authed(request, env, url))) {
        return new Response(null, { status: 302, headers: {
          location: "/login?next=" + encodeURIComponent(p), "cache-control": "no-store" } });
      }
      return new Response(ROBOWARS_HTML, {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      });
    }

    if (p === "/sulphur") {
      if (!(await authed(request, env, url))) {
        return new Response(null, { status: 302, headers: {
          location: "/login?next=" + encodeURIComponent(p), "cache-control": "no-store" } });
      }
      return new Response(SULPHUR_HTML, {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      });
    }

    // ⭐ THE STUDIO — write a prompt, press one button, watch it come back. Same auth
    // and the same login redirect as every other page; the work it queues is byte for
    // byte what minimax-h3/stunt/stunt_queue.py queues.
    if (p === "/studio") {
      if (!(await authed(request, env, url))) {
        return new Response(null, { status: 302, headers: {
          location: "/login?next=" + encodeURIComponent(p), "cache-control": "no-store" } });
      }
      return new Response(STUDIO_HTML, {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      });
    }

    // One destination, one name: "/videos" is canonical, "/gallery" stays working for every
    // existing bookmark. The visible label comes from NAV, so it cannot drift again.
    if (p === "/videos" || p === "/gallery") {
      if (!(await authed(request, env, url))) {
        return new Response(null, { status: 302, headers: {
          location: "/login?next=" + encodeURIComponent(p), "cache-control": "no-store" } });
      }
      return new Response(GALLERY_HTML, {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      });
    }

    // Bob's selections, in one place, for the VA. Same auth as every other page.
    // One bookmarkable address for the upload page. A Cloudflare quick tunnel gets a new random
    // hostname every restart; the agent reports the current one, and this hands out a redirect to
    // it. Gated on the upload token so this does not become public write access to the machine.
    if (p === "/inbox") {
      const k = url.searchParams.get("k") || "";
      if (!env.UPLOAD_TOKEN || k !== env.UPLOAD_TOKEN) {
        return new Response("Missing or wrong key.", { status: 403, headers: { "content-type": "text/plain" } });
      }
      const row = await env.DB.prepare(
        `SELECT inbox_url, last_seen FROM agents WHERE inbox_url IS NOT NULL AND inbox_url != ''
          ORDER BY last_seen DESC LIMIT 1`
      ).first();
      if (!row || !row.inbox_url) {
        return new Response(
          "The render machine has not reported an upload address yet. It reports one within a minute of starting up.",
          { status: 503, headers: { "content-type": "text/plain" } });
      }
      const stale = now() - row.last_seen > 300;
      return new Response(null, {
        status: 302,
        headers: {
          location: row.inbox_url + "/#t=" + encodeURIComponent(k),
          "cache-control": "no-store",
          "x-agent-last-seen": String(now() - row.last_seen) + "s ago" + (stale ? " (STALE)" : ""),
        },
      });
    }

    if (p === "/" || p === "/index.html") {
      // no-store, or the browser keeps serving a cached build after every deploy — which is
      // exactly what made two rounds of dashboard changes look like they never shipped.
      return new Response(DASH, {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store, no-cache, must-revalidate, max-age=0",
          "pragma": "no-cache",
        },
      });
    }

    return json({ error: "not found" }, 404);
  },
};

/* ============================================================================
   SHARED DESIGN BLOCK — spliced into worker.js. LOCKED-DESIGN.md is the law.
   Contains: SHARED_CSS, NAV, navHTML(activeId), pageShell(opts).
   RULES: no "${" and no backtick may appear inside SHARED_CSS or any HTML
   string here; nav labels/titles/h1 derive ONLY from NAV.
   ========================================================================== */

/* favicon — amber play over a blue bridge arc, on the dashboard's #0c0e10 tile.
   Served public (no auth) so the browser tab and the login page get it too. */
const FAVICON_SVG = "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 64 64\"><defs><linearGradient id=\"g\" x1=\"0\" y1=\"0\" x2=\"0\" y2=\"1\"><stop offset=\"0\" stop-color=\"#ffc54d\"/><stop offset=\"1\" stop-color=\"#ff9a00\"/></linearGradient></defs><rect x=\"2\" y=\"2\" width=\"60\" height=\"60\" rx=\"14\" fill=\"#0c0e10\"/><rect x=\"2\" y=\"2\" width=\"60\" height=\"60\" rx=\"14\" fill=\"none\" stroke=\"#ffb224\" stroke-width=\"3\"/><path d=\"M8 51 Q32 33 56 51\" fill=\"none\" stroke=\"#4db8ff\" stroke-width=\"5\" stroke-linecap=\"round\"/><path d=\"M24 11 L46 24 L24 37 Z\" fill=\"url(#g)\" stroke=\"url(#g)\" stroke-width=\"3\" stroke-linejoin=\"round\"/><path d=\"M8 56 H56\" stroke=\"#4db8ff\" stroke-width=\"3\" stroke-linecap=\"round\" opacity=\".55\"/></svg>";
const FAVICON_ICO_B64 = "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";
const APPLE_ICON_B64 = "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";
const FAVICON_LINKS = '<link rel="icon" type="image/svg+xml" href="/favicon.svg">' +
  '<link rel="alternate icon" href="/favicon.ico">' +
  '<link rel="apple-touch-icon" href="/apple-touch-icon.png">' +
  '<meta name="theme-color" content="#0c0e10">';


const SHARED_CSS = String.raw`
/* ---- tokens: dark = default on :root; light overrides via data-theme ---- */
:root{
  --bg:#0c0e10; --bg2:#111417;
  --ink:#e8eaed; --ink2:#9aa3ab; --ink3:#5c656d;
  --rule:#23282d; --rule2:#31373d;
  --acc:#ffb224;
  --ok:#3fdd78; --run:#4db8ff; --err:#ff5d5d; --idle:#5c656d;
  --railw:3px;
  --sans:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;
  --mono:ui-monospace,"SF Mono","Cascadia Mono",Consolas,monospace;
}
html[data-theme="light"]{
  --bg:#f4f4f2; --bg2:#ebebe8; --ink:#16191c; --ink2:#565e66; --ink3:#8b939b;
  --rule:#d7d7d2; --rule2:#c2c2bc; --acc:#b0740a;
  --ok:#0d8a43; --run:#0b6fbe; --err:#c2352f; --idle:#8b939b;
}
/* ---- reset ---- */
*,*::before,*::after{box-sizing:border-box;margin:0;padding:0}
html{height:100%}
body{min-height:100%;background:var(--bg);color:var(--ink);
  font:400 15px/1.45 var(--sans);-webkit-font-smoothing:antialiased}
img,video{max-width:100%;height:auto;display:block}
a{color:var(--ink);text-decoration:none}
::selection{background:var(--acc);color:#141414}
h1{font-size:28px;font-weight:650;letter-spacing:-0.01em;line-height:1.15;
  padding:24px 24px 16px}
h2{font-size:15px;font-weight:650}
h1:focus,[tabindex="-1"]:focus{outline:none}
:focus-visible{outline:2px solid var(--acc);outline-offset:2px}
/* ---- text roles ---- */
.mono{font-family:var(--mono)}
.num{font-family:var(--mono);font-weight:450;font-variant-numeric:tabular-nums;
  text-align:right}
.dim{color:var(--ink2)}
.kicker{font-size:12px;font-weight:600;letter-spacing:0.10em;text-transform:uppercase;
  color:var(--ink2);padding:12px 24px 8px;border-top:2px solid var(--rule2)}
.unit{font-family:var(--mono);font-size:11px;font-weight:500;letter-spacing:0.08em;
  text-transform:uppercase;color:var(--ink3)}
.err{color:var(--err)}
.ok{color:var(--ok)}
/* ---- header / nav (rendered ONLY by navHTML) ---- */
.top{display:flex;align-items:stretch;height:48px;background:var(--bg2);
  border-bottom:1px solid var(--rule2);padding:0 24px}
.top .brand{display:flex;align-items:center;font-family:var(--mono);font-size:12px;
  font-weight:600;letter-spacing:0.10em;color:var(--ink2);margin-right:24px;
  white-space:nowrap}
.top .topmenu{display:contents}
.top .menubtn{display:none}
.top nav{display:flex;align-items:stretch;min-width:0;overflow-x:auto;
  -webkit-overflow-scrolling:touch}
.top nav a{display:flex;align-items:center;flex:none;white-space:nowrap;
  padding:0 16px;font-size:12px;
  font-weight:600;letter-spacing:0.10em;text-transform:uppercase;color:var(--ink2);
  border-bottom:var(--railw) solid transparent}
.top nav a:hover{color:var(--ink)}
.top nav a.here{color:var(--ink);border-bottom-color:var(--acc)}
.top nav a.rdot::after{content:"";display:inline-block;width:6px;height:6px;
  border-radius:50%;background:var(--run);margin-left:8px;
  animation:railpulse 1.6s ease-in-out infinite}
.top .hslot{margin-left:auto;display:flex;align-items:center;gap:12px}
.top .hslot #stamp,#stamp{font-family:var(--mono);font-size:11px;color:var(--ink3);
  letter-spacing:0.02em}
/* ---- buttons ---- */
button,.btn,.ghost{appearance:none;background:transparent;color:var(--ink);
  border:1px solid var(--rule2);border-radius:2px;font:400 15px/1 var(--sans);
  min-height:32px;padding:0 12px;cursor:pointer;display:inline-flex;
  align-items:center;justify-content:center;gap:8px;
  transition:border-color 120ms,color 120ms,background 120ms}
button:hover,.btn:hover,.ghost:hover{border-color:var(--ink3)}
button:active,.btn:active,.ghost:active{background:var(--bg2)}
button:disabled,.btn:disabled{color:var(--ink3);border-color:var(--rule);cursor:default}
.btn-lg{min-height:44px;padding:0 16px}
.primary{border-color:var(--acc);color:var(--acc)}
.primary:hover{border-color:var(--acc);background:var(--bg2)}
/* ---- inputs ---- */
input[type="text"],input[type="password"],input[type="search"],select{
  appearance:none;background:var(--bg);color:var(--ink);border:1px solid var(--rule2);
  border-radius:2px;font:450 15px/1 var(--mono);min-height:44px;padding:0 12px}
input:focus,select:focus{outline:2px solid var(--acc);outline-offset:2px}
input::placeholder{color:var(--ink3)}
select{padding-right:32px}
input[type="checkbox"]{appearance:auto;width:16px;height:16px;accent-color:var(--acc);
  cursor:pointer}
label{font-size:12px;font-weight:600;letter-spacing:0.10em;text-transform:uppercase;
  color:var(--ink2)}
/* ---- dense table: header + rows share ONE grid via subgrid ---- */
.tbl{display:grid;grid-template-columns:
  var(--railw) minmax(240px,2fr) repeat(4,minmax(90px,1fr)) 88px;
  border-top:1px solid var(--rule2)}
.tbl>.hd,.tbl>.row{display:grid;grid-column:1/-1;grid-template-columns:subgrid;
  align-items:center;min-height:44px;border-bottom:1px solid var(--rule)}
.tbl>.hd{background:var(--bg2);min-height:36px;font-size:12px;font-weight:600;
  letter-spacing:0.10em;text-transform:uppercase;color:var(--ink2)}
.tbl>.row:hover{background:var(--bg2)}
.tbl>.hd>*,.tbl>.row>*{padding:0 12px;min-width:0;overflow:hidden;
  text-overflow:ellipsis;white-space:nowrap}
.tbl>.hd>.rail,.tbl>.row>.rail{padding:0}
.tbl .arrow{color:var(--ink3);margin-left:4px}
.tbl .act{color:var(--ink)}
/* plain <table> (dashboard #rtab/#jtab/#ltab) gets the same look */
table{border-collapse:collapse;width:100%}
th{font-size:12px;font-weight:600;letter-spacing:0.10em;text-transform:uppercase;
  color:var(--ink2);text-align:left;background:var(--bg2);height:36px;
  padding:0 12px;border-bottom:1px solid var(--rule2)}
td{height:44px;padding:0 12px;border-bottom:1px solid var(--rule)}
tr:hover td{background:var(--bg2)}
/* ---- state: the rail + the word. never a box, never a wash ---- */
.rail{align-self:stretch;width:var(--railw);background:transparent}
.is-run{background:var(--run);animation:railpulse 1.6s ease-in-out infinite}
.is-ok{background:var(--ok)}
.is-err{background:var(--err)}
.is-idle{background:transparent}
.state{font-family:var(--mono);font-size:11px;font-weight:500;letter-spacing:0.08em;
  text-transform:uppercase}
.state.is-run{background:none;color:var(--run);animation:none}
.state.is-ok{background:none;color:var(--ok)}
.state.is-err{background:none;color:var(--err)}
.state.is-idle{background:none;color:var(--idle)}
@keyframes railpulse{0%,100%{opacity:.45}50%{opacity:1}}
@media (prefers-reduced-motion:reduce){
  .is-run,.top nav a.rdot::after,#livedot{animation:none!important}
  *{transition:none!important}
}
/* ---- progress + live readout ---- */
.bar,#livebar{height:4px;background:var(--rule);border-radius:0;overflow:hidden}
.fill,#livefill{height:100%;width:0;background:var(--run);border-radius:0}
#livedot{display:inline-block;width:8px;height:8px;border-radius:0;
  background:var(--idle);vertical-align:middle}
#livedot.on{background:var(--run);animation:railpulse 1.6s ease-in-out infinite}
.stats{display:flex;align-items:stretch;border-top:1px solid var(--rule)}
.stat{padding:8px 16px;border-left:1px solid var(--rule)}
.stat:first-child{border-left:0}
.stat b{display:block;font-family:var(--mono);font-size:20px;font-weight:450;
  font-variant-numeric:tabular-nums;color:var(--ink)}
.stat .cap{font-size:12px;font-weight:600;letter-spacing:0.10em;
  text-transform:uppercase;color:var(--ink3)}
/* ---- lightbox (existing ids #lb/#lbx/.slot, class .on) ---- */
#lb{position:fixed;inset:0;display:none;background:rgba(8,10,12,.88);z-index:50}
#lb.on{display:flex;align-items:center;justify-content:center}
#lb .slot{max-width:92vw;max-height:92vh}
#lb .slot video,#lb .slot img{max-width:92vw;max-height:92vh;width:auto;height:auto}
#lbx{position:absolute;top:16px;right:24px;font-size:26px;line-height:1;
  color:#e8eaed;background:transparent;border:0;min-height:44px;min-width:44px;
  cursor:pointer}
/* ---- phone menu (Bob 2026-11-03): three bars open a panel listing every page, Bridge,
   Studio, Test, Heartwarming first (order comes from NAV_PHONE_FIRST through --mo). The page
   controls in hslot live at the bottom of the same panel. Desktop is unchanged: .topmenu is
   display:contents there. Also covers a phone held sideways (coarse pointer up to 1024px). ---- */
@media (max-width:640px),(pointer:coarse) and (max-width:1024px){
  .top{position:relative;flex-wrap:nowrap;height:52px;padding:0 12px 0 4px}
  .top .brand{min-width:0;margin-right:0;flex:1 1 auto}
  .top .menubtn{display:flex;flex:none;flex-direction:column;align-items:center;justify-content:center;
    gap:5px;width:48px;height:52px;min-height:52px;padding:0;border:0;background:transparent;color:var(--ink);
    -webkit-tap-highlight-color:transparent}
  .top .menubtn:active{background:transparent}
  .top .menubtn i{display:block;width:22px;height:2px;background:currentColor;
    transition:transform 150ms,opacity 150ms}
  .top.open .menubtn i:nth-child(1){transform:translateY(7px) rotate(45deg)}
  .top.open .menubtn i:nth-child(2){opacity:0}
  .top.open .menubtn i:nth-child(3){transform:translateY(-7px) rotate(-45deg)}
  .top .topmenu{display:none;position:absolute;top:100%;left:0;right:0;z-index:45;background:var(--bg2);
    border-top:1px solid var(--rule2);border-bottom:2px solid var(--rule2);box-shadow:0 18px 32px rgba(0,0,0,.45);
    max-height:calc(100vh - 52px);max-height:calc(100dvh - 52px);overflow-y:auto;overscroll-behavior:contain}
  .top.open .topmenu{display:block}
  .top nav{flex-direction:column;overflow:visible}
  .top nav a{order:var(--mo);min-height:52px;padding:0 20px;font-size:14px;
    border-bottom:1px solid var(--rule);border-left:var(--railw) solid transparent}
  .top nav a.here{border-bottom-color:var(--rule);border-left-color:var(--acc)}
  .top .hslot{display:flex;flex-wrap:wrap;margin-left:0;gap:8px;padding:12px 20px 16px}
  .top .hslot:empty{display:none}
  .top .hslot #stamp{flex:1 1 100%}
  .top .hslot button,.top .hslot .btn,.top .hslot .ghost{flex:1 1 0;min-height:44px;white-space:nowrap}
}
/* ---- mobile (<=640px) — ADDITIVE responsive layer. ---- */
@media (max-width:640px){
  .stats{flex-wrap:wrap}
  h1{padding:20px 12px 12px}
  .kicker{padding:12px 12px 8px}
  input[type="checkbox"]{width:24px;height:24px}
}
`;

/* ---- THE single source of truth for destinations. One destination = one
   name: this label IS the nav text, the h1, and the title prefix. No page
   may type any of them by hand. /gallery serves the videos page and passes
   activeId "videos". ---- */
const NAV = [
  {id:"bridge", label:"Bridge", href:"/"},
  {id:"studio", label:"Studio", href:"/studio"},
  {id:"test",   label:"Test",   href:"/test"},
  {id:"maletest", label:"Male test", href:"/maletest"},
  {id:"senior", label:"Senior", href:"/senior"},
  {id:"heartwarming", label:"Heartwarming", href:"/heartwarming"},
  {id:"videos", label:"Videos", href:"/videos"},
  /* Bob 26 Nov 2026: taken OFF the menu (pages + files kept, links still open). */
  {id:"images", label:"Images", href:"/images", hidden:true},
  {id:"sulphur", label:"Sulphur", href:"/sulphur", hidden:true},
  {id:"robowars", label:"Robowars", href:"/robowars", hidden:true},
  {id:"anime",  label:"Anime",  href:"/anime", hidden:true},
  {id:"testimages", label:"Test images", href:"/testimages", hidden:true}
];

/* Look up a NAV entry; throws on an unknown id so a typo dies at module
   init, not as a silently-unmarked nav. activeId === null → login (no nav). */
function navEntry(activeId){
  if(activeId === null || activeId === undefined) return null;
  const e = NAV.find(function(n){ return n.id === activeId; });
  if(!e) throw new Error("navHTML: unknown activeId " + activeId);
  return e;
}

/* Returns the full <header> for every page. Brand + the four links in NAV
   order; the active link gets aria-current="page" + class "here" (NOT "act",
   which the sort headers already own). <span class="hslot"></span> is where
   a page appends its own controls (stamp, themeBtn, refreshBtn, sign-out). */
const NAV_PHONE_FIRST = ["bridge", "studio", "test", "maletest", "heartwarming"];
for (const id of NAV_PHONE_FIRST) navEntry(id);
/* opens and closes the phone panel: outside tap, Escape, and coming back through the
   browser's back button must all leave it shut. */
const NAVMENU_JS = "(function(){var t=document.getElementById('topbar'),b=document.getElementById('menubtn');if(!t||!b)return;" +
  "function set(o){t.classList.toggle('open',o);b.setAttribute('aria-expanded',o?'true':'false');" +
  "b.setAttribute('aria-label',o?'Close menu':'Open menu')}" +
  "b.addEventListener('click',function(e){e.stopPropagation();set(!t.classList.contains('open'))});" +
  "document.addEventListener('click',function(e){if(!t.classList.contains('open'))return;" +
  "var a=e.target.closest&&e.target.closest('a');if(!t.contains(e.target)||(a&&t.contains(a)))set(false)});" +
  "document.addEventListener('keydown',function(e){if(e.key==='Escape')set(false)});" +
  "window.addEventListener('pageshow',function(){set(false)})})();";
function navHTML(activeId){
  const active = navEntry(activeId);
  if(active === null){
    return '<header class="top"><span class="brand">AI FILM BRIDGE</span><span class="hslot"></span></header>';
  }
  const rest = NAV.filter(function(n){ return NAV_PHONE_FIRST.indexOf(n.id) < 0; }).map(function(n){ return n.id; });
  const phone = NAV_PHONE_FIRST.concat(rest);
  let links = "<nav>";
  for(const n of NAV){
    if(n.hidden && n.id !== active.id) continue;
    const on = n.id === active.id;
    links += '<a href="' + n.href + '" style="--mo:' + phone.indexOf(n.id) + '"' +
      (on ? ' aria-current="page" class="here"' : '') +
      '>' + n.label + '</a>';
  }
  links += "</nav>";
  return '<header class="top" id="topbar">' +
    '<button type="button" class="menubtn" id="menubtn" aria-label="Open menu" aria-expanded="false" aria-controls="topmenu"><i></i><i></i><i></i></button>' +
    '<span class="brand">AI FILM BRIDGE</span>' +
    '<div class="topmenu" id="topmenu">' + links + '<span class="hslot"></span></div></header>' +
    "<script>" + NAVMENU_JS + "<\/script>";
}

/* pageShell — INCLUDED, because it is the mechanism that makes name drift
   impossible: <title> and <h1> are DERIVED from NAV by activeId; no caller
   can pass a divergent name. It also carries the pre-paint theme bootstrap
   (dark default, same data-theme mechanism applyTheme() uses) so file pages
   stop rendering unthemed.
     pageShell({activeId, headExtra, body})
       activeId : "bridge"|"videos"|"images"|"test", or null for login
       headExtra: string appended inside <head> AFTER the shared <style>
                  (page CSS in its own <style>, meta, etc.). Optional.
       body     : page markup placed AFTER the injected header + <h1>.
                  For login (activeId null) no <h1> is injected.
   Returns a complete HTML document string. Existing pages that are not yet
   migrated instead replace a literal __NAV__ placeholder with
   navHTML(activeId) via .split().join() and assert the replacement matched. */
/* ⭐ LIVE RENDER STRIP — Bob, 2026-08-30: "Can't we embed some kind of Progress bar here inside ?"
   He had been asking me for render status in chat, which is the tell that the information lives in
   the wrong place. The dashboard already had a bar; the pages he actually works in (Videos, Test,
   For VA) had nothing. This puts one thin strip under the header of EVERY page.
   ⚠ Fed by GET /api/live, which is the endpoint that carries a server-derived `estimate` block
   (percent / eta_s / expected_s) plus the agent's 4-second `tail`. It is also the endpoint whose
   absence once had me tell Bob his workstation was wedged when it was rendering normally.
   ⚠ NOT added to the dashboard (activeId "bridge") — that page runs its own richer live view, and
   two pollers on one page is a second answer to the same question. */
const LIVEBAR_CSS = String.raw`
#livebar{display:none;align-items:center;gap:14px;padding:8px 24px;background:var(--bg2);
  border-bottom:1px solid var(--rule2);font-size:12px;line-height:1.3}
#livebar.on{display:flex}
#livebar .dot{width:7px;height:7px;border-radius:50%;background:var(--run);flex:none;
  animation:lbpulse 1.6s ease-in-out infinite}
@keyframes lbpulse{0%,100%{opacity:1}50%{opacity:.25}}
#livebar .what{font-family:var(--mono);color:var(--ink);white-space:nowrap;overflow:hidden;
  text-overflow:ellipsis;max-width:38ch}
#livebar .track{flex:1;min-width:80px;height:4px;background:var(--rule);border-radius:2px;
  overflow:hidden}
#livebar .fill{height:100%;background:var(--acc);width:0;transition:width 900ms linear}
#livebar .pct{font-family:var(--mono);font-variant-numeric:tabular-nums;color:var(--acc);
  min-width:4ch;text-align:right}
#livebar .eta,#livebar .gpu{font-family:var(--mono);color:var(--ink2);white-space:nowrap}
#livebar .gpu.hot{color:var(--err)}
@media (max-width:760px){#livebar .gpu,#livebar .what{display:none}}
`;
const LIVEBAR_HTML = '<div id="livebar" aria-live="polite">' +
  '<span class="dot"></span><span class="what"></span>' +
  '<span class="track"><span class="fill"></span></span>' +
  '<span class="pct"></span><span class="eta"></span><span class="gpu"></span></div>';
const LIVEBAR_JS = String.raw`
(function(){
  const bar=document.getElementById('livebar'); if(!bar) return;
  const el=(c)=>bar.querySelector(c);
  const mmss=(s)=>{ s=Math.max(0,Math.round(s));
    const m=Math.floor(s/60); return m>=60?(Math.floor(m/60)+'h '+(m%60)+'m'):(m+'m '+(s%60)+'s'); };
  async function tick(){
    let d;
    /* a failed poll must leave the bar alone, not flash it off and on. It is a status strip; a
       flickering one is worse than none. */
    try{ const r=await fetch('/api/live',{cache:'no-store'}); if(!r.ok) return; d=await r.json(); }
    catch(e){ return; }
    const job=d.running_job, est=d.estimate||{}, live=d.live||{};
    if(!job){ bar.classList.remove('on'); return; }
    /* strip our own job-label prefixes so the strip reads as the clip name, not the plumbing */
    const label=(job.label||'').replace(/^[a-z0-9]+-(render|qa|cool)-/,'');
    el('.what').textContent=label||('job '+job.id);
    const pct=typeof est.percent==='number'?Math.max(0,Math.min(100,est.percent)):null;
    el('.fill').style.width=(pct===null?0:pct)+'%';
    el('.pct').textContent=pct===null?'':(Math.round(pct)+'%');
    el('.eta').textContent=est.eta_s?(mmss(est.eta_s)+' left'):(live.elapsed_s?(mmss(live.elapsed_s)+' in'):'');
    let gpu='';
    try{ const g=JSON.parse(live.gpu_json||'[]')[0];
         if(g) gpu=Math.round(g.mem_used_mb/1024)+' GB · '+g.temp_c+'°C';
         el('.gpu').classList.toggle('hot', !!(g&&g.temp_c>=90)); }catch(e){}
    el('.gpu').textContent=gpu;
    bar.classList.add('on');
  }
  tick(); setInterval(tick,10000);
})();
`;

/* ⚠ With 7 destinations the nav strip is wider than a 320px phone, so the tab
   naming the page you are on can sit off the right edge and the location signal
   is lost. The strip scrolls inside itself (SHARED_CSS), so the fix is simply to
   bring the active link into view once the shell has rendered. */
const NAVSCROLL_JS = "(function(){try{var a=document.querySelector('header.top nav a.here');" +
  "if(a&&a.scrollIntoView)a.scrollIntoView({inline:'center',block:'nearest'});}catch(e){}})();";

function pageShell(opts){
  const active = navEntry(opts.activeId);
  const label = active ? active.label : null;
  // no strip pre-auth (the login page cannot call /api/live), none on the dashboard,
  // and none on Studio — both of those render their own, richer live view, and two
  // pollers on one page is a second answer to the same question.
  const showBar = !!active && active.id !== "bridge" && active.id !== "studio";
  const title = active ? (label + " — AI Film Bridge") : "AI Film Bridge";
  const boot = "<script>document.documentElement.setAttribute('data-theme'," +
    "function(){try{return localStorage.getItem('afs_theme')||'dark'}" +
    "catch(e){return 'dark'}}());<\/script>";
  return "<!doctype html><html lang=\"en\"><head>" +
    "<meta charset=\"utf-8\">" +
    "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">" +
    "<title>" + title + "</title>" +
    FAVICON_LINKS +
    boot +
    "<style>" + SHARED_CSS + "</style>" +
    /* the dashboard has its own live view; every other signed-in page gets the strip */
    (showBar ? "<style>" + LIVEBAR_CSS + "</style>" : "") +
    (opts.headExtra || "") +
    "</head><body>" +
    navHTML(active ? active.id : null) +
    (showBar ? LIVEBAR_HTML : "") +
    (active ? "<h1>" + label + "</h1>" : "") +
    (opts.body || "") +
    (active ? "<script>" + NAVSCROLL_JS + "<\/script>" : "") +
    (showBar ? "<script>" + LIVEBAR_JS + "<\/script>" : "") +
    "</body></html>";
}

const DASH = (function () {
  // Locked design system: SHARED_CSS + navHTML are the single source of truth.
  // Every placeholder replacement is asserted (same pattern as TEST_HTML) — a
  // replace that silently matched nothing would ship a page with a hole in it.
  const NAV_ID = "bridge";
  const entry = NAV.find(function (n) { return n.id === NAV_ID; });
  if (!entry) throw new Error("DASH: nav id missing from NAV: " + NAV_ID);

  const tpl = String.raw`<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>__TITLE__</title>
__FAVICON__
<script>document.documentElement.setAttribute('data-theme',function(){try{return localStorage.getItem('afs_theme')||'dark'}catch(e){return 'dark'}}());</script>
<style>/*SHARED_CSS*/
/* ---- page-scoped: dashboard. Maps the existing JS-emitted markup onto the
   locked system. Aliases keep JS-inline var() references working. ---- */
:root{--bone-faint:var(--ink3);--bone-dim:var(--ink2)}
.titlerow{display:flex;align-items:center;gap:16px;padding:0 24px}
.titlerow h1{padding:20px 0 16px}
.on{color:var(--ok)}.off{color:var(--err)}
.muted{color:var(--ink3)}
/* gate */
.gate{border-bottom:1px solid var(--rule)}
.gate .gaterow{display:flex;gap:12px;align-items:center;flex-wrap:wrap;padding:8px 24px 24px}
.gate input{width:360px;max-width:70vw}
.gate p{font-size:15px;color:var(--ink2);padding:0 24px 12px}
/* model strip */
.modelhero{border-top:2px solid var(--rule2)}
.mh-badge{display:flex;align-items:baseline;gap:16px;flex-wrap:wrap;padding:14px 24px 12px}
.mh-tag{font-size:12px;font-weight:600;letter-spacing:0.10em;text-transform:uppercase;color:var(--ink2)}
.mh-name{font:450 20px/1 var(--mono);letter-spacing:0.02em;text-transform:uppercase;color:var(--ink)}
.mh-note{font-size:15px;color:var(--ink2)}
.mh-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));border-top:1px solid var(--rule)}
.mh-i{padding:10px 24px 12px;border-right:1px solid var(--rule);border-bottom:1px solid var(--rule);min-width:0}
.mh-k{font-size:11px;font-weight:600;letter-spacing:0.10em;text-transform:uppercase;color:var(--ink3)}
.mh-v{font:450 15px/1.45 var(--mono);font-variant-numeric:tabular-nums;color:var(--ink);margin-top:4px;word-break:break-all}
.mh-v span{color:var(--ink3);font-weight:400}
/* two-column band: live | machine */
.cols{display:grid;grid-template-columns:minmax(0,2fr) minmax(0,1fr)}
.cols>section{min-width:0}
.cols>.colside{border-left:1px solid var(--rule)}
@media(max-width:1100px){.cols{grid-template-columns:1fr}.cols>.colside{border-left:0}}
/* live module: rail on the left edge, never a box */
#livebox{position:relative;padding:16px 24px 20px;border-bottom:1px solid var(--rule)}
#livebox::before{content:"";position:absolute;left:0;top:0;bottom:0;width:var(--railw);background:transparent}
#livebox:not(.idle)::before{background:var(--run);animation:railpulse 1.6s ease-in-out infinite}
.live-top{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
#livedot.dot{background:var(--run);animation:railpulse 1.6s ease-in-out infinite}
#livedot.dot.off{background:var(--idle);animation:none}
.live-what{font:450 20px/1.3 var(--mono);color:var(--ink);word-break:break-word}
.live-sub{margin-top:12px}
.pgrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));border-top:1px solid var(--rule)}
.pcell{padding:8px 16px 10px 0;border-bottom:1px solid var(--rule);min-width:0}
.pk{font-size:11px;font-weight:600;letter-spacing:0.10em;text-transform:uppercase;color:var(--ink3)}
.pv{font:450 15px/1.45 var(--mono);font-variant-numeric:tabular-nums;color:var(--ink);margin-top:4px;word-break:break-word}
.pv.sm{font-size:12px;font-weight:400}
.pv em{font-style:normal;color:var(--run);font-weight:600}
/* progress: #livebar is the JS-toggled wrapper; the 4px track inside is .bar */
#livebar{height:auto;background:transparent;overflow:visible;margin-top:16px}
#livebar .bar{height:4px;background:var(--rule)}
#livefill{transition:width .6s ease}
#livebar .stats{margin-top:12px;flex-wrap:wrap}
#livebar .stat{font-size:12px;font-weight:600;letter-spacing:0.10em;text-transform:uppercase;color:var(--ink3)}
.stepdots{display:flex;gap:2px;flex-wrap:wrap;margin-top:12px}
.stepdots i{width:12px;height:12px;background:var(--bg2);border:1px solid var(--rule2);display:block}
.stepdots i.on{background:var(--run);border-color:var(--run)}
.tail{margin-top:12px;background:var(--bg2);border:1px solid var(--rule);padding:12px 16px;max-height:200px;overflow:auto;font:400 12px/1.6 var(--mono);color:var(--ink2);white-space:pre-wrap;word-break:break-word}
.gpuchips{display:flex;gap:8px;flex-wrap:wrap;margin-top:12px}
.chip{font:500 12px var(--mono);font-variant-numeric:tabular-nums;border:1px solid var(--rule2);padding:5px 10px;color:var(--ink2)}
.chip b{color:var(--run);font-weight:600}
/* stat cards (machine / render ledger) — hairline cells, not rounded cards */
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));border-top:1px solid var(--rule)}
.card{background:var(--bg);border-right:1px solid var(--rule);border-bottom:1px solid var(--rule);padding:10px 24px 14px;min-width:0}
.card .k{font-size:11px;font-weight:600;letter-spacing:0.10em;text-transform:uppercase;color:var(--ink3)}
.card .v{font:450 20px/1.3 var(--mono);font-variant-numeric:tabular-nums;color:var(--ink);margin-top:6px}
.card .v.small{font-size:15px;line-height:1.4;word-break:break-word}
.card .n{font-size:12px;color:var(--ink3);margin-top:4px}
.card .bar{margin-top:8px}
.bar i{display:block;height:100%;background:var(--run)}
/* tables run edge to edge; first/last cells carry the 24px gutter */
.scroll{overflow-x:auto}
th:first-child,td:first-child{padding-left:24px}
th:last-child,td:last-child{padding-right:24px}
#rtab td,#jtab td{font-family:var(--mono);font-variant-numeric:tabular-nums}
/* job status: a state word, never a pill */
.pill{font-family:var(--mono);font-size:11px;font-weight:500;letter-spacing:0.08em;text-transform:uppercase}
.pill.queued{color:var(--ink3)}.pill.running{color:var(--run)}
.pill.done{color:var(--ok)}.pill.failed{color:var(--err)}
/* claim ledger drawer */
.drawer{border-top:2px solid var(--rule2);margin-top:32px}
.drawer>summary{cursor:pointer;padding:12px 24px;font-size:12px;font-weight:600;letter-spacing:0.10em;text-transform:uppercase;color:var(--ink2);list-style:none}
.drawer>summary::-webkit-details-marker{display:none}
.drawer>summary:before{content:"\25B8 ";color:var(--ink3)}
.drawer[open]>summary:before{content:"\25BE "}
.drawer>summary:hover{color:var(--ink)}
.drawer .hint{text-transform:none;letter-spacing:0;font-weight:400;color:var(--ink3)}
/* job output */
#out h2{padding:16px 24px 8px}
#out pre{margin:0;padding:16px 24px;background:var(--bg2);border-top:1px solid var(--rule);border-bottom:1px solid var(--rule);overflow:auto;max-height:440px;font:400 12px/1.6 var(--mono);color:var(--ink2);white-space:pre-wrap;word-break:break-word}
.err{font-family:var(--mono);font-size:12px}
/* ---- mobile (<=640px): one column everywhere; the wide tables keep their
   own horizontal scroll inside .scroll and never scroll the page ---- */
@media (max-width:640px){
  .titlerow{padding:0 12px;flex-wrap:wrap}
  .titlerow h1{padding:16px 0 12px}
  .gate p{padding:0 12px 12px}
  .gate .gaterow{padding:8px 12px 24px}
  .gate input{width:100%;max-width:100%;flex:1 1 100%}
  .mh-badge{padding:12px 12px 10px}
  .mh-grid{grid-template-columns:1fr}
  .mh-i{padding:10px 12px 12px;border-right:0}
  .cols{grid-template-columns:1fr}
  .cols>.colside{border-left:0}
  #livebox{padding:14px 12px 18px}
  .cards{grid-template-columns:1fr}
  .card{padding:10px 12px 14px;border-right:0}
  th:first-child,td:first-child{padding-left:12px}
  th:last-child,td:last-child{padding-right:12px}
  .drawer>summary{padding:12px}
  #out h2{padding:16px 12px 8px}
  #out pre{padding:12px}
  .tail{padding:10px 12px}
  /* Bridge on a phone: what is rendering first, machine next, specs folded at the bottom */
  #app{display:flex;flex-direction:column}
  #app>.cols{order:1}
  #app>#secJobs{order:2}
  #app>#secLedger{order:3}
  #app>.modelhero{order:4;margin-top:24px}
  #app>.drawer{order:5;margin-top:0}
  .mh-more{display:inline-flex;min-height:44px;margin-left:auto}
  .mh-grid{display:none}
  .mh-grid.open{display:grid}
  .mh-note{flex:1 1 100%}
  .pgrid{grid-template-columns:repeat(2,minmax(0,1fr))}
  #livebar .stats{display:grid;grid-template-columns:repeat(2,minmax(0,1fr))}
  #livebar .stat:nth-child(odd){border-left:0;padding-left:0}
  #livebar .stat:empty{display:none}
  .pcell{padding-right:10px}
  .cards{grid-template-columns:repeat(2,minmax(0,1fr))}
  .card:nth-child(odd){border-right:1px solid var(--rule)}
  .card .k{overflow-wrap:anywhere}
  .card .v{font-size:18px}
  .card .v.small{font-size:14px}
  .scroll{overflow-x:visible}
  #jtab,#rtab,#ltab,#jtab tbody,#rtab tbody,#ltab tbody{display:block;width:100%}
  #jtab thead,#rtab thead,#ltab thead{display:none}
  #jtab td,#rtab td,#ltab td{display:block;height:auto;padding:0!important;border:0;min-width:0;
    overflow-wrap:anywhere;background:transparent!important}
  #jtab tr,#rtab tr{display:grid;padding:10px 12px;border-bottom:1px solid var(--rule)}
  #jtab td:only-child,#rtab td:only-child{grid-column:1/-1}
  /* jobs: number + label | status + time | output */
  #jtab tr{grid-template-columns:minmax(0,1fr) auto auto;gap:2px 12px;align-items:center}
  #jtab td:nth-child(1){grid-column:1;grid-row:1;font-size:11px;color:var(--ink3)}
  #jtab td:nth-child(1):not(:only-child)::before{content:"#"}
  #jtab td:nth-child(2){grid-column:1;grid-row:2;font-size:13px}
  #jtab td:nth-child(3){grid-column:2;grid-row:1;text-align:right}
  #jtab td:nth-child(5){grid-column:2;grid-row:2;text-align:right;font-size:12px;color:var(--ink2)}
  #jtab td:nth-child(4),#jtab td:nth-child(6){display:none}
  #jtab td:nth-child(7){grid-column:3;grid-row:1/3}
  #jtab td:nth-child(7) button{min-height:40px}
  #jtab:not(.all) tbody tr:nth-child(n+11){display:none}
  /* renders: shot + result, model, then labelled numbers */
  #rtab tr{grid-template-columns:repeat(3,minmax(0,1fr));gap:6px 10px}
  #rtab td:nth-child(1):not(:only-child){display:none}
  #rtab td:nth-child(2){grid-column:1/3;grid-row:1;font-size:15px}
  #rtab td:nth-child(9){grid-column:3;grid-row:1;text-align:right}
  #rtab td:nth-child(3){grid-column:1/-1;grid-row:2;font-size:12px;color:var(--ink2)}
  #rtab td:nth-child(n+4):nth-child(-n+8){font-size:13px}
  #rtab td:nth-child(n+4):nth-child(-n+8)::before{display:block;font:600 10px/1.5 var(--sans);letter-spacing:.08em;
    text-transform:uppercase;color:var(--ink3)}
  #rtab td:nth-child(4)::before{content:"Res"}
  #rtab td:nth-child(5)::before{content:"Video s"}
  #rtab td:nth-child(6)::before{content:"GPU s"}
  #rtab td:nth-child(7)::before{content:"s/video-s"}
  #rtab td:nth-child(8)::before{content:"Peak VRAM"}
  #rtab:not(.all) tbody tr:nth-child(n+4){display:none}
  /* claim ledger: one stacked block per claim */
  #ltab tr{display:block;padding:10px 12px;border-bottom:1px solid var(--rule)}
  #ltab td{margin-bottom:4px;font-size:13px}
  #ltab td:nth-child(1){font-weight:650;font-size:14px}
  .morebtn{display:flex;width:calc(100% - 24px);min-height:44px;margin:10px 12px 4px}
  .morebtn[hidden]{display:none}
}
@media (min-width:641px){.morebtn{display:none}.mh-more{display:none}}
body{padding-bottom:64px}
</style></head><body>

<!--NAV-->

<div class="titlerow"><h1>__H1__</h1><span class="state is-idle" id="pagestate">IDLE</span></div>

<div id="gate" class="gate">
  <p>Admin token required.</p>
  <div class="gaterow">
    <input id="tok" type="password" placeholder="admin token" autocomplete="off">
    <button class="primary btn-lg" onclick="unlock()">Open</button>
    <span id="gerr" class="err"></span>
  </div>
</div>

<div id="app" style="display:none">

<section class="modelhero">
  <div class="mh-badge"><span class="mh-tag">Generating with</span><span class="mh-name">MiniMax H3</span>
    <span class="mh-note">open weights · video + native stereo audio in one pass</span>
    <button type="button" class="ghost mh-more" id="mhMore" aria-expanded="false" onclick="toggleSpecs()">Show specs</button></div>
  <div class="mh-grid" id="mhGrid">
    <div class="mh-i"><div class="mh-k">Video model</div><div class="mh-v">minimax_h3_fl2va_pruned_int8_convrot<span>.safetensors</span></div></div>
    <div class="mh-i"><div class="mh-k">Text / vision encoder</div><div class="mh-v">qwen3vl_32b_minimax_h3_nvfp4_awq<span>.safetensors</span></div></div>
    <div class="mh-i"><div class="mh-k">Video VAE</div><div class="mh-v">minimax_h3_video_vae_fp16<span>.safetensors</span></div></div>
    <div class="mh-i"><div class="mh-k">Audio VAE</div><div class="mh-v">minimax_h3_audio_vae_fp32<span>.safetensors</span></div></div>
    <div class="mh-i"><div class="mh-k">Runtime</div><div class="mh-v">ComfyUI 0.30.1 · torch 2.13.0+cu130</div></div>
    <div class="mh-i"><div class="mh-k">Card</div><div class="mh-v">RTX PRO 6000 Blackwell · 96 GB</div></div>
    <div class="mh-i"><div class="mh-k">Output</div><div class="mh-v">768×1344 · 362f · 15.08 s @ 24fps</div></div>
    <div class="mh-i"><div class="mh-k">Sampler</div><div class="mh-v">res_multistep · simple · 20 steps</div></div>
  </div>
</section>

<div class="cols">
<section class="colmain">
<h2 class="kicker">Now rendering</h2>
<div id="livebox" class="livebox idle">
  <div class="live-top"><span class="dot off" id="livedot"></span><span class="live-what" id="livewhat">connecting…</span></div>
  <div class="live-sub" id="livesub"></div>
  <div id="livebar" style="display:none">
    <div class="bar"><i id="livefill" style="width:0%"></i></div>
    <div class="stats">
      <span class="stat"><b id="livepct">0%</b><span class="cap">complete</span></span>
      <span class="stat" id="livedone"></span>
      <span class="stat" id="liverate"></span>
      <span class="stat" id="liveeta"></span>
    </div>
  </div>
  <div class="gpuchips" id="livegpu"></div>
  <div class="tail" id="livetail" style="display:none"></div>
</div>
</section>
<section class="colside">
<h2 class="kicker">Machine</h2>
<div class="cards" id="machine"></div>
</section>
</div>

<section id="secLedger">
<h2 class="kicker">Render ledger — measured, not estimated</h2>
<div class="cards" id="rstats"></div>
<div class="scroll"><table id="rtab"><thead><tr>
<th>#</th><th>Shot</th><th>Model</th><th>Res</th><th>Video s</th><th>GPU s</th><th>s/video-s</th><th>Peak VRAM</th><th>Kept</th></tr></thead><tbody></tbody></table></div>
<button type="button" class="ghost morebtn" id="rtabMore" hidden onclick="toggleAll('rtab')"></button>
</section>

<section id="secJobs">
<h2 class="kicker">Jobs</h2>
<div class="scroll"><table id="jtab"><thead><tr>
<th>#</th><th>Label</th><th>Status</th><th>Exit</th><th>Took</th><th>Command</th><th></th></tr></thead><tbody></tbody></table></div>
<button type="button" class="ghost morebtn" id="jtabMore" hidden onclick="toggleAll('jtab')"></button>
<div id="out" style="margin-top:14px"></div>
</section>

<details class="drawer">
<summary>Claim ledger <span class="hint">— every performance number we quote, and whether it has actually been measured on this machine yet (vs carried over from someone else's card). Open it when you want to check a figure.</span></summary>
<div class="scroll"><table id="ltab"><thead><tr>
<th>Topic</th><th>Claim</th><th>Value</th><th>Status</th><th>Source</th></tr></thead><tbody></tbody></table></div>
</details>
</div>

<script>
const BUILD='2026-08-19.1';
function applyTheme(t){document.documentElement.setAttribute('data-theme',t);
  localStorage.setItem('afs_theme',t);
  const b=document.getElementById('themeBtn'); if(b)b.textContent=(t==='dark'?'Light':'Dark')}
function openImages(){
  const k = localStorage.getItem('afs_k') || '';
  location.href = '/images';
}

function openGallery(){
  const k = localStorage.getItem('afs_k') || '';
  location.href = '/gallery';
}

function toggleTheme(){applyTheme((localStorage.getItem('afs_theme')||'dark')==='light'?'dark':'light')}
applyTheme(localStorage.getItem('afs_theme')||'dark');
const K=()=>localStorage.getItem('afs_k')||'';
const H=()=>({'x-admin-token':K(),'content-type':'application/json'});
async function api(p,opt={}){const r=await fetch(p,{...opt,headers:H()});if(!r.ok)throw new Error(p+' → '+r.status);return r.json()}
// A signed session cookie is enough on its own — probe it once and unlock without any prompt.
fetch('/api/agents').then(r=>{if(r.ok){show()}}).catch(()=>{});
function unlock(){const v=document.getElementById('tok').value.trim();if(!v)return;localStorage.setItem('afs_k',v);
  fetch('/api/agents',{headers:{'x-admin-token':v}}).then(r=>{if(r.ok){show()}else{document.getElementById('gerr').textContent='rejected';localStorage.removeItem('afs_k')}})}
function show(){document.getElementById('gate').style.display='none';document.getElementById('app').style.display='';load();pollLive();setInterval(load,25000);setInterval(pollLive,2000)}
const esc=s=>String(s??'').replace(/[&<>]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]));
const ago=t=>{if(!t)return'—';const d=Math.floor(Date.now()/1000)-t;
  if(d<60)return d+'s ago';if(d<3600)return Math.floor(d/60)+'m ago';if(d<86400)return Math.floor(d/3600)+'h ago';return Math.floor(d/86400)+'d ago'};
const n1=v=>v==null?'—':(Math.round(v*10)/10).toLocaleString();


async function load(){
  document.getElementById('stamp').textContent='build '+BUILD+' · updated '+new Date().toLocaleTimeString();
  // allSettled, not all: one throttled call must not wipe the whole dashboard. workers.dev
  // rate-limits bursts, and Promise.all turned a single 1042 into a total failure — which is
  // what made Refresh look broken.
  const [a,s,j,r,l]=await Promise.allSettled([
    api('/api/agents'),api('/api/stats/latest?limit=1'),api('/api/jobs?limit=40'),api('/api/renders'),api('/api/ledger')]);
  const okv=x=>x.status==='fulfilled'?x.value:null;
  const failed=[a,s,j,r,l].filter(x=>x.status==='rejected').length;
  if(okv(a)&&okv(s))machine(okv(a),okv(s));
  if(okv(r))renders(okv(r));
  if(okv(j))jobs(okv(j));
  if(okv(l))ledger(okv(l));
  if(failed){document.getElementById('stamp').innerHTML=
    'updated '+new Date().toLocaleTimeString()+' <span class="err">('+failed+' of 5 calls throttled — click Refresh again)</span>'}
}

async function manualRefresh(){
  const b=document.getElementById('refreshBtn'); const old=b.textContent;
  b.disabled=true; b.textContent='refreshing…';
  await load(); await pollLive();
  b.textContent='updated'; setTimeout(()=>{b.textContent=old;b.disabled=false},900);
}

const fmtB=b=>{ if(b==null)return '—';
  if(b>=1073741824)return (b/1073741824).toFixed(2)+' GB';
  if(b>=1048576)return (b/1048576).toFixed(1)+' MB';
  return (b/1024).toFixed(0)+' KB'; };
const fmtT=s=>{ if(s==null||!isFinite(s)||s<0)return '—';
  s=Math.round(s); if(s<60)return s+' s';
  if(s<3600)return Math.floor(s/60)+' min '+(s%60)+' s';
  return Math.floor(s/3600)+' h '+Math.floor((s%3600)/60)+' min'; };

async function pollLive(){
  let d; try{ d=await api('/api/live'); }catch(e){ return }
  const L=d.live, box=document.getElementById('livebox'), dot=document.getElementById('livedot');
  const what=document.getElementById('livewhat'), sub=document.getElementById('livesub');
  const bar=document.getElementById('livebar'), tail=document.getElementById('livetail');
  const P=d.progress, E=d.estimate, RJ=d.running_job;
  const running = !!RJ;

  // page-state pill beside the h1 + the nav render-dot on Bridge (additive)
  const ps=document.getElementById('pagestate');
  if(ps){ps.textContent=running?'RENDERING':'IDLE';ps.className='state '+(running?'is-run':'is-idle')}
  const bl=document.querySelector('.top nav a[href="/"]');
  if(bl)bl.classList.toggle('rdot',running);

  if(!running){
    box.className='livebox idle'; dot.className='dot off';
    what.textContent = L ? ('Idle — last job: '+(L.label||'—')) : 'Idle — nothing running';
    sub.innerHTML='<div class="pgrid">'+cell('State','Waiting for the next job','sm')
      +cell('Queue','nothing running right now','sm')+'</div>';
    bar.style.display='none'; tail.style.display='none';
    if(L) gpuChips(L);
    return;
  }

  box.className='livebox'; dot.className='dot';

  // Live sampler steps from the render driver beat any estimate. Otherwise fall back to a bar
  // measured from this machine's own finished jobs — and SAY which one is being shown.
  const usingLive = !!(P && P.task==='render');
  const pct   = usingLive ? Math.max(0,Math.min(100,P.percent||0))
                          : (E && E.percent!=null ? E.percent : null);
  const spent = usingLive ? (P.elapsed_s||0) : (E?E.elapsed_s:null);
  const left  = usingLive ? P.eta_s : (E?E.eta_s:null);

  what.textContent = (usingLive?'Rendering — ':'Running — ')+(usingLive?(P.item||''):(RJ.label||''));

  let cells='';
  cells += cell('Stage', usingLive?(P.phase||'—'):'shell job','sm');
  if(usingLive) cells += cell('Sampler step','<em>'+(P.step||0)+'</em> <span style="opacity:.6">of '+(P.max_step||20)+'</span>');
  cells += cell('Time spent', fmtT(spent));
  cells += cell('Time remaining', left!=null?('<em>'+fmtT(left)+'</em>'):'—');
  cells += cell('Finishes about', left!=null?new Date(Date.now()+left*1000).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'}):'—');
  if(usingLive){
    cells += cell('Output', esc(P.output||'—'),'sm');
    cells += cell('Video model', esc(P.model||'—'),'sm');
    cells += cell('Text encoder', esc(P.text_encoder||'—'),'sm');
  } else {
    cells += cell('Job','#'+RJ.id+' · '+esc(RJ.label||''),'sm');
  }
  sub.innerHTML='<div class="pgrid">'+cells+'</div>'
    + (usingLive&&P.max_step?('<div class="stepdots">'+Array.from({length:P.max_step},(_,i)=>'<i class="'+(i<(P.step||0)?'on':'')+'"></i>').join('')+'</div>'):'')
    + '<div style="margin-top:11px;font:400 11px var(--mono);color:var(--bone-faint)">'
      + (usingLive ? 'progress read live from the sampler'
                   : 'progress estimated from '+esc((E&&E.basis)||'no history yet')) + '</div>';

  if(pct!=null){
    bar.style.display='block';
    document.getElementById('livefill').style.width=pct.toFixed(1)+'%';
    document.getElementById('livepct').textContent=pct.toFixed(0)+'%';
    document.getElementById('livedone').innerHTML='<b>'+fmtT(spent)+'</b> spent';
    document.getElementById('liverate').innerHTML=usingLive?'<b>live</b>':'<b>estimated</b>';
    document.getElementById('liveeta').innerHTML=left!=null?('<b>'+fmtT(left)+'</b> left'):'';
  } else bar.style.display='none';

  if(L) gpuChips(L);
  if(L && L.tail && L.tail.trim()){ tail.style.display='block'; tail.textContent=L.tail; tail.scrollTop=tail.scrollHeight; }
  else tail.style.display='none';
}

function cell(k,v,cls){
  return '<div class="pcell"><div class="pk">'+k+'</div><div class="pv '+(cls||'')+'">'+v+'</div></div>';
}
function gpuChips(L){
  const g=JSON.parse(L.gpu_json||'[]');
  document.getElementById('livegpu').innerHTML=g.map(x=>
    '<span class="chip">GPU <b>'+(x.util??0)+'%</b></span>'+
    '<span class="chip">VRAM <b>'+((x.mem_used_mb||0)/1024).toFixed(1)+' GB</b></span>'+
    '<span class="chip">'+(x.temp_c??'—')+'°C</span>'+
    (x.power_w!=null?'<span class="chip">'+Math.round(x.power_w)+' W</span>':'')).join('');
}

function machine(a,s){
  const el=document.getElementById('machine');
  if(!a.agents.length){el.innerHTML='<div class="card"><div class="k">Agent</div><div class="v small off">not connected yet</div><div class="n">Run the installer on the PC. This page fills in by itself.</div></div>';return}
  const g=a.agents[0], live=(a.server_time-g.last_seen)<120;
  const st=s.stats[0]||{}; const gpus=JSON.parse(st.gpu_json||'[]'); const disk=JSON.parse(st.disk_json||'[]');
  let h='<div class="card"><div class="k">Agent</div><div class="v small '+(live?'on':'off')+'">'+(live?'ONLINE':'offline')+'</div>'
   +'<div class="n">'+esc(g.hostname)+' · '+esc(g.os)+'<br>seen '+ago(g.last_seen)+'</div></div>';
  for(const x of gpus){
    const pct=x.mem_total_mb?Math.round(100*x.mem_used_mb/x.mem_total_mb):0;
    h+='<div class="card"><div class="k">'+esc(x.name)+'</div><div class="v small">'+n1(x.mem_used_mb/1024)+' / '+n1(x.mem_total_mb/1024)+' GB</div>'
      +'<div class="bar"><i style="width:'+pct+'%"></i></div>'
      +'<div class="n">util '+(x.util??'—')+'% · '+(x.temp_c??'—')+'°C · '+(x.power_w!=null?n1(x.power_w)+' W':'—')+'</div></div>';
  }
  if(st.ram_total_mb)h+='<div class="card"><div class="k">RAM</div><div class="v small">'+n1(st.ram_used_mb/1024)+' / '+n1(st.ram_total_mb/1024)+' GB</div>'
    +'<div class="bar"><i style="width:'+Math.round(100*st.ram_used_mb/st.ram_total_mb)+'%"></i></div><div class="n">CPU '+(st.cpu_pct!=null?n1(st.cpu_pct)+'%':'—')+'</div></div>';
  for(const d of disk)h+='<div class="card"><div class="k">Drive '+esc(d.drive)+'</div><div class="v small">'+n1(d.free_gb)+' GB free</div>'
    +'<div class="n">of '+n1(d.total_gb)+' GB</div></div>';
  el.innerHTML=h;
}

const MORE_AT={jtab:10,rtab:3};
function syncMore(id){
  const t=document.getElementById(id), b=document.getElementById(id+'More'); if(!t||!b)return;
  const n=t.querySelectorAll('tbody tr').length;
  b.hidden=n<=MORE_AT[id];
  b.textContent=t.classList.contains('all')?'Show fewer':'Show all '+n;
}
function toggleAll(id){document.getElementById(id).classList.toggle('all');syncMore(id)}
function toggleSpecs(){
  const open=document.getElementById('mhGrid').classList.toggle('open'), b=document.getElementById('mhMore');
  b.textContent=open?'Hide specs':'Show specs'; b.setAttribute('aria-expanded',open?'true':'false');
}

function renders(r){
  const el=document.getElementById('rstats');
  const clips=r.renders.length;
  const vid=r.renders.reduce((a,x)=>a+(x.video_seconds||0),0);
  const gpu=r.renders.reduce((a,x)=>a+(x.gpu_seconds||0),0);
  const judged=r.renders.filter(x=>x.kept!=null).length, kept=r.renders.filter(x=>x.kept===1).length;
  el.innerHTML=clips?
   '<div class="card"><div class="k">Clips rendered</div><div class="v">'+clips+'</div></div>'
  +'<div class="card"><div class="k">Video produced</div><div class="v">'+n1(vid)+'<span style="font-size:15px"> s</span></div></div>'
  +'<div class="card"><div class="k">GPU time</div><div class="v">'+n1(gpu/60)+'<span style="font-size:15px"> min</span></div></div>'
  +'<div class="card"><div class="k">Cost per video-second</div><div class="v">'+(vid?n1(gpu/vid):'—')+'<span style="font-size:15px"> s</span></div><div class="n">GPU seconds per second of finished video</div></div>'
  +'<div class="card"><div class="k">Keep rate</div><div class="v">'+(judged?Math.round(100*kept/judged)+'%':'—')+'</div><div class="n">'+kept+' kept of '+judged+' judged</div></div>'
  :'<div class="card"><div class="k">Render ledger</div><div class="v small muted">nothing rendered yet</div><div class="n">Every clip lands here with its own GPU seconds and peak VRAM.</div></div>';
  const tb=document.querySelector('#rtab tbody');
  tb.innerHTML=r.renders.map(x=>'<tr><td>'+x.id+'</td><td>'+esc(x.shot)+'</td><td>'+esc(x.model)+'</td><td>'+esc(x.resolution)+'</td>'
   +'<td>'+n1(x.video_seconds)+'</td><td>'+n1(x.gpu_seconds)+'</td><td>'+(x.video_seconds?n1(x.gpu_seconds/x.video_seconds):'—')+'</td>'
   +'<td>'+(x.peak_vram_mb?n1(x.peak_vram_mb/1024)+' GB':'—')+'</td>'
   +'<td>'+(x.kept==null?'<span class="muted">—</span>':x.kept?'<span class="on">kept</span>':'<span class="off">binned</span>')+'</td></tr>').join('')
   ||'<tr><td colspan="9" class="muted">—</td></tr>';
  syncMore('rtab');
}

function jobs(j){
  document.querySelector('#jtab tbody').innerHTML=j.jobs.map(x=>{
    const took=(x.finished_at&&x.started_at)?(x.finished_at-x.started_at)+'s':(x.status==='running'?'…':'—');
    return '<tr><td>'+x.id+'</td><td>'+esc(x.label||'')+'</td><td><span class="pill '+x.status+'">'+x.status+'</span></td>'
    +'<td>'+(x.exit_code==null?'—':x.exit_code)+'</td><td>'+took+'</td>'
    +'<td class="muted">'+esc((x.command||'').slice(0,90))+'</td>'
    +'<td>'+(x.status==='done'||x.status==='failed'?'<button class="ghost" onclick="peek('+x.id+')">output</button>':'')+'</td></tr>';
  }).join('')||'<tr><td colspan="7" class="muted">no jobs yet</td></tr>';
  syncMore('jtab');
}

function ledger(l){
  document.querySelector('#ltab tbody').innerHTML=l.ledger.map(x=>{
    const c=x.status==='measured'||x.status==='verified'?'on':(x.status==='refuted'||x.status==='corrected'?'off':'muted');
    return '<tr><td>'+esc(x.topic)+'</td><td>'+esc(x.claim)+'</td><td>'+esc(x.value)+'</td>'
     +'<td class="'+c+'">'+esc(x.status)+'</td><td class="muted">'+esc(x.source)+'</td></tr>';
  }).join('')||'<tr><td colspan="5" class="muted">—</td></tr>';
}

async function peek(id){
  const {job}=await api('/api/job/'+id);
  document.getElementById('out').innerHTML='<h2 style="margin-top:6px">Job '+id+' — '+esc(job.label||'')+(job.truncated?' <span class="err">(output capped)</span>':'')+'</h2>'
   +'<pre>'+esc(job.stdout||'')+(job.stderr?'\n\n--- stderr ---\n'+esc(job.stderr):'')+'</pre>';
  document.getElementById('out').scrollIntoView({behavior:'smooth'});
}
if(K())show();
</script></body></html>`;

  function sub(html, from, to) {
    if (!html.includes(from)) throw new Error("DASH: expected substring missing: " + from);
    return html.split(from).join(to);
  }
  // Header controls live in the nav's hslot; labels/title/h1 derive from NAV,
  // never typed by hand.
  const controls =
    '<span id="stamp">—</span>' +
    '<button class="ghost" id="themeBtn" onclick="toggleTheme()">Light</button>' +
    '<button class="ghost" id="refreshBtn" onclick="manualRefresh()">Refresh</button>' +
    '<a class="btn" href="/logout">Sign out</a>';
  const nav = sub(navHTML(NAV_ID), '<span class="hslot"></span>',
    '<span class="hslot">' + controls + '</span>');
  let h = tpl;
  h = sub(h, "/*SHARED_CSS*/", SHARED_CSS);
  h = sub(h, "<!--NAV-->", nav);
  h = sub(h, "__TITLE__", entry.label + " — AI Film Bridge");
  h = sub(h, "__FAVICON__", FAVICON_LINKS);
  h = sub(h, "__H1__", entry.label);
  return h;
})();



// Attach used / removed / caption / hashtags to a listing, and drop the hidden ones unless the
// caller explicitly asks for everything. One helper for both media types, so the two pages cannot
// diverge in behaviour.
// Per-asset state, so a VA can mark what has already gone out and it survives a reload.
// ⚠ `removed` HIDES the asset here; it never deletes anything on the render machine. A mis-click
// costs a toggle, not a render.
// ⚠ Ensured by its own call — D1's prepare() takes exactly one statement, and a second one passed
// alongside is silently ignored rather than rejected.
let VA_COLS_READY = false;
async function ensureAssetState(env) {
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS asset_state (
       name TEXT PRIMARY KEY, kind TEXT, used INTEGER DEFAULT 0, removed INTEGER DEFAULT 0,
       caption TEXT, hashtags TEXT, updated_at INTEGER)`).run();
  /* 2026-08-29, Bob: "when I select any videos / images after production to be sent to the
     Bridge so my VA can download and use them". That is one flag per asset, `va`.
     ⚠ CREATE TABLE IF NOT EXISTS does NOTHING to a table that already exists, so a new column
     has to be added on its own. From the second request onwards D1 raises "duplicate column
     name" — that IS the success case, so it is the only error swallowed here and every other
     error still throws. The isolate-level latch keeps it off the hot path. */
  if (!VA_COLS_READY) {
    for (const ddl of ["ALTER TABLE asset_state ADD COLUMN va INTEGER DEFAULT 0",
                       "ALTER TABLE asset_state ADD COLUMN va_at INTEGER",
                       /* Bob 26 Nov: show WHEN a clip was marked used, in red on the card */
                       "ALTER TABLE asset_state ADD COLUMN used_at INTEGER"]) {
      try { await env.DB.prepare(ddl).run(); }
      catch (e) { if (!/duplicate column/i.test(String(e))) throw e; }
    }
    VA_COLS_READY = true;
  }
}

async function withState(env, items, kind, showAll) {
  await ensureAssetState(env);
  /* ⚠ DO NOT PUT `WHERE kind=?` BACK. asset_state.name is globally UNIQUE, and the meta
     upsert is `ON CONFLICT(name) DO UPDATE SET caption,hashtags` — it never rewrites kind.
     So a clip that lives in TWO libraries (c_01/c_02/c_03 are in both /gallery and /test)
     keeps whichever kind was stamped first, and filtering the read by kind made its caption
     invisible in the other library while the write reported ok:true, upserted:23.
     kind stays on the row as a label; the read matches on name alone. */
  const rs = await env.DB.prepare(`SELECT * FROM asset_state`).all();
  const by = {};
  for (const r of (rs.results || [])) by[r.name] = r;
  return items
    .map((x) => ({ ...x, used: by[x.name] ? !!by[x.name].used : false,
                          removed: by[x.name] ? !!by[x.name].removed : false,
                          va: by[x.name] ? !!by[x.name].va : false,
                          va_at: by[x.name] ? by[x.name].va_at : null,
                          used_at: (by[x.name] && by[x.name].used) ? (by[x.name].used_at || by[x.name].updated_at || null) : null,
                          caption: by[x.name] ? by[x.name].caption : null,
                          hashtags: by[x.name] ? by[x.name].hashtags : null }))
    .filter((x) => showAll || !x.removed);
}

/* ============================================================================
   FILE-BROWSER PAGES + LOGIN — replaces worker.js lines 1420-2099.
   REQUIRES the shared design block (SHARED_CSS, NAV, navHTML, pageShell from
   shared.block.js) to be spliced ABOVE this point in worker.js.

   ONE builder — FILE_PAGE() — produces the Videos, Images and Test pages.
   The ~300-line GALLERY_HTML/IMAGES_HTML duplication was the mechanism that
   let their names drift (Bob's D5); it is gone. <title> and <h1> are derived
   from NAV by pageShell and cannot be passed by hand; FILE_PAGE additionally
   asserts that the label handed to it matches the NAV label for its activeId,
   so a divergent name throws at module load instead of shipping.
   NOTE for the router: the nav links to /videos — a `/videos` route serving
   GALLERY_HTML must exist (alias of /gallery, additive). Not added here.
   ========================================================================== */

/* Page-scoped CSS for the three file-browser pages. Sits AFTER SHARED_CSS in
   the head, so equal-specificity page rules win where they must (.tbl).
   RULES: no "${", no backtick, radius 0, no shadows, no gradients, tokens
   only. __AR__ = icons-view thumb aspect ratio (9/16 video, 1/1 image). */
const FILE_PAGE_CSS = String.raw`
/* ---- toolbar (sticky; 44px controls => 60px total) ---- */
.tools{position:sticky;top:0;z-index:20;display:flex;align-items:center;gap:12px;
  flex-wrap:wrap;padding:8px 24px;background:var(--bg);border-bottom:1px solid var(--rule2)}
/* The counts, the item line and the view note sit BELOW the sticky strip, not
   inside it. They are read once and may scroll away; the controls stay put.
   Stuck, they cost ~66px = a fifth of a phone screen, and they are what pushed
   the toolbar onto a second row once Show and Search joined it.
   --ink3 at 12px is 3.26:1 dark / 2.83:1 light, i.e. under AA — these went to
   --ink2 (7.55:1 / 5.98:1) while the line was being moved anyway. */
/* NOT ".sub" — card() gives EVERY card's date/type/size row class "sub", and the
   three view rules below (body.v-list .sub{display:none} etc) out-specify a bare
   .sub, so naming this bar .sub deleted it in List view, unboxed it in Details
   and leaked padding + a hairline into all ~120 card rows in Large icons. */
.subbar{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 16px;
  padding:8px 24px;border-bottom:1px solid var(--rule)}
#counts{display:flex;gap:14px;flex:none;font-size:12px;line-height:1.3;
  color:var(--ink2);white-space:nowrap}
#counts b{display:block;font-size:15px;color:var(--ink);font-weight:600;font-variant-numeric:tabular-nums}
#counts .c-used b{color:var(--err)}
#meta{font-family:var(--mono);font-size:12px;color:var(--ink2);
  font-variant-numeric:tabular-nums}
#msg{padding:24px;color:var(--ink2)}
.seg{display:inline-flex;border:1px solid var(--rule2);border-radius:2px;overflow:hidden}
.seg button{border:0;border-radius:0;min-height:44px;padding:0 12px;background:transparent;
  color:var(--ink2);font-size:12px;font-weight:600;letter-spacing:0.10em;
  text-transform:uppercase;border-bottom:2px solid transparent}
.seg button+button{border-left:1px solid var(--rule2)}
.seg button:hover{color:var(--ink)}
.seg button.on{color:var(--ink);background:var(--bg2);border-bottom-color:var(--acc)}
.srt{display:inline-flex;align-items:center;gap:8px}
#sortDir{min-width:44px}
/* ---- the view controls (sort / show / search) share the ONE toolbar. A second
   bar would be a second place to look, and this page already has a sticky strip.
   16px on the text controls, not the shared 15px: iOS Safari zooms the page
   whenever a focused input is under 16px and never zooms back out, and these
   pages are read from his phone. ---- */
.srt select,#q{font-size:16px}
#q{flex:1 1 180px;min-width:120px;max-width:340px}
/* the shared --ink3 placeholder is 3.27:1 dark / 2.83:1 light = under AA, and it
   is the one piece of text a node sweep cannot see (it is not a text node) */
#q::placeholder{color:var(--ink2)}
#note{flex:1 1 240px;min-width:0;font-size:12px;line-height:1.6;color:var(--ink2)}
#note:empty{display:none}
/* The one control that has to be reachable from 4,000px down a 120-clip page.
   FIXED, not sticky, and .botpad reserves its height ALWAYS, so showing it can
   never change the document height under his finger — which is the same bug
   class the in-place row repaint exists to avoid. */
#stale{position:fixed;left:0;right:0;bottom:0;z-index:30;display:none;
  align-items:center;flex-wrap:wrap;gap:8px 12px;padding:8px 24px;
  background:var(--bg2);border-top:2px solid var(--rule2);
  font-size:12px;line-height:1.5;color:var(--ink2)}
#stale.on{display:flex}
#stale span{flex:1 1 120px;min-width:0}
#stale button{flex:0 0 auto;min-height:44px}
.botpad{height:76px}
/* ---- per-row download arrow (in-row control; the 44px row is the hit area) ---- */
.dl{display:inline-flex;align-items:center;justify-content:center;min-width:32px;
  min-height:32px;color:var(--ink2);font-size:15px;line-height:1;text-decoration:none}
.dl:hover{color:var(--ink);background:var(--bg2)}
/* ---- card base ---- */
.card{position:relative;cursor:pointer;background:var(--bg);border:1px solid var(--rule)}
.card:hover{border-color:var(--rule2);background:var(--bg2)}
.card.sel{border-color:var(--ink);background:var(--bg2)}
.thumb{position:relative;background:var(--bg2);overflow:hidden;flex:none}
.thumb img{width:100%;height:100%;object-fit:cover;display:block}
.cue{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;
  color:var(--ink);opacity:.85;pointer-events:none}
.pick{position:absolute;top:8px;left:8px;z-index:3;opacity:0;transition:opacity 120ms}
/* creation date ON the thumbnail (large icons only — list/details thumbs are 30-44px and
   Details already has its own Date column). Solid dark pill = readable on any frame. */
.cdate{display:none;position:absolute;right:6px;bottom:6px;z-index:2;pointer-events:none;
  padding:2px 7px;border-radius:4px;background:rgba(0,0,0,.78);color:#fff;
  font-family:var(--mono);font-size:12px;font-weight:700;letter-spacing:.02em;line-height:1.5}
body.v-icons .cdate{display:block}
/* the red MARKED date line under the name row, every view */
.mkd{color:var(--err);font-family:var(--mono);font-size:12px;font-weight:700;
  letter-spacing:.04em;margin-top:4px;white-space:nowrap}
body.v-det .mkd{grid-column:1/-1;margin:0 0 4px}
.card:hover .pick,.card.sel .pick,body.anysel .pick{opacity:1}
.name{font-family:var(--mono);font-size:12px;overflow:hidden;text-overflow:ellipsis;
  white-space:nowrap}
/* ---- the ready-to-paste post, and the used/red state ---- */
/* THE VIEWS ARE v-icons (DEFAULT), v-list AND v-det. There is no v-grid — naming one
   here is what once made this block display:none for every user on first load. */
.post{margin-top:8px;border-top:1px solid var(--rule);padding-top:8px;display:none}
body.v-icons .post,body.v-det .post{display:block}
/* v-det sets .info{display:contents}, so .post becomes a grid child of the row and
   would land in the 22px checkbox column — it has to span the whole row. */
body.v-det .post{grid-column:1/-1;border-top:none;padding-top:4px;margin-top:0}
.post .cap{font-size:13px;line-height:1.4;color:var(--ink);white-space:normal}
.post .tags{font-family:var(--mono);font-size:12px;line-height:1.4;color:var(--ink2);
  margin-top:4px;word-break:break-word;white-space:normal}
/* .bar is ALSO the shared 4px progress track — this .post .bar is the button row and
   must undo every track property or the buttons get squashed into a 4px strip. */
.post .bar{height:auto;background:transparent;border-radius:0;overflow:visible;
  display:flex;gap:8px;margin-top:8px;flex-wrap:wrap}
.post .btn{min-height:32px;padding:0 8px;font-size:12px;color:var(--ink2)}
.post .btn:hover{color:var(--ink)}
.post .btn.del:hover{border-color:var(--err);color:var(--err)}
/* USED is a BORDER + TINT, never opacity — a faded card reads as "still loading".
   Must out-specify .card:hover AND the v-list/v-det rules that zero the border. */
body .card.used,body.v-list .card.used,body.v-det .card.used,
body .card.used:hover,body.v-list .card.used:hover,body.v-det .card.used:hover{
  box-shadow:inset var(--railw) 0 0 var(--err) !important;
  background:color-mix(in srgb,var(--err) 6%,transparent) !important}
/* flagged for the VA: an amber left rail, which cannot be confused with the red used state
   and survives on a card that is BOTH sent and already used */
.card.vaon{box-shadow:inset 3px 0 0 var(--acc)}
.card.vaon .post .btn.vab{border-color:var(--acc);color:var(--acc)}
/* hidden (the server-side removed flag) — a grey rail, so "put away" reads apart
   from the red used state and the amber VA one, and a row can be told apart in
   the Hidden only view. Used still wins where both are true. */
.card.hid{box-shadow:inset var(--railw) 0 0 var(--idle)}
.card.hid .name{color:var(--ink2)}
.card.hid .post .btn.del{border-color:var(--ink3);color:var(--ink2)}
.card.used .name{color:var(--err)}
.card.used .post .btn.tog{border-color:var(--err);color:var(--err)}
/* ---- view: large icons ---- */
body.v-icons #grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));
  gap:16px;padding:24px}
body.v-icons .card{display:flex;flex-direction:column;overflow:hidden}
body.v-icons .thumb{width:100%;aspect-ratio:__AR__}
body.v-icons .cue{font-size:34px}
body.v-icons .info{padding:12px;border-top:1px solid var(--rule);min-width:0}
body.v-icons .name{display:block;margin-bottom:4px}
body.v-icons .sub{display:flex;gap:8px;align-items:center;color:var(--ink2);font-size:11px}
body.v-icons .sub .dl{margin-left:auto}
body.v-icons .col-size{margin-left:auto}
body.v-icons .col-date{display:none}
body.v-icons #head{display:none}
/* ---- view: list ---- */
body.v-list #grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(270px,1fr));
  gap:2px;padding:16px 24px}
body.v-list .card{display:flex;align-items:center;gap:8px;padding:4px 8px;
  border-color:transparent}
body.v-list .card:hover{border-color:var(--rule);background:var(--bg2)}
body.v-list .card.sel{border-color:transparent;background:var(--bg2);
  outline:1px solid var(--ink);outline-offset:-1px}
body.v-list .thumb{width:30px;height:30px}
body.v-list .cue{font-size:12px}
body.v-list .pick{position:static;opacity:1;flex:none}
body.v-list .info{min-width:0;flex:1}
body.v-list .sub{display:none}
body.v-list #head{display:none}
/* ---- view: details — ONE grid; #head and every .card are subgrids of .tbl,
   so the header and its rows share the same tracks and cannot misalign ---- */
.tbl{display:contents}
body.v-det{--cols:22px 34px minmax(0,1fr) 168px 62px 92px 108px}
body.v-det .tbl{display:grid;grid-template-columns:var(--cols);column-gap:12px;
  padding:0 24px 24px;border-top:none}
body.v-det #head{display:grid;grid-column:1/-1;grid-template-columns:subgrid;
  position:sticky;top:60px;z-index:10;background:var(--bg2);align-items:center;
  min-height:36px;color:var(--ink2);font-size:12px;font-weight:600;
  letter-spacing:0.10em;text-transform:uppercase;border-bottom:1px solid var(--rule2)}
body.v-det #head span{cursor:pointer;user-select:none;display:flex;align-items:center;
  gap:4px;min-width:0}
body.v-det #head span.nosort{cursor:default}
body.v-det #head span:not(.nosort):hover{color:var(--ink)}
body.v-det #head .arrow{font-size:9px;opacity:0}
body.v-det #head span.act .arrow{opacity:1}
body.v-det #head span.act{color:var(--ink)}
body.v-det #grid{display:contents}
body.v-det .card{display:grid;grid-column:1/-1;grid-template-columns:subgrid;
  align-items:center;min-height:44px;padding:0;border:0;
  border-bottom:1px solid var(--rule);background:transparent}
body.v-det .card:hover{background:var(--bg2)}
body.v-det .card.sel{background:var(--bg2);border:0;
  outline:1px solid var(--ink);outline-offset:-1px}
body.v-det .thumb{width:34px;height:34px}
body.v-det .cue{font-size:13px}
body.v-det .pick{position:static;opacity:1;justify-self:center}
body.v-det .info{display:contents}
body.v-det .sub{display:contents}
body.v-det .col-date,body.v-det .col-type,body.v-det .col-size{color:var(--ink2);
  font-family:var(--mono);font-size:12px;white-space:nowrap;
  font-variant-numeric:tabular-nums}
/* ---- mobile (<=640px): toolbar tightens, Large icons goes 2-up, List goes
   single-column, and Details COLLAPSES to stacked rows — #head hides in the
   collapsed mode (its rows and header are one grid on desktop; on a phone
   sorting stays available through the toolbar Sort control). Nothing here
   scrolls the page sideways. ---- */
@media (max-width:640px){
  .tools{padding:8px 12px;gap:8px}
  /* The strip is FOUR 44px rows on a phone, measured, not hoped: seg+Reload /
     Sort+Show / search / the three batch buttons. Source order would leave
     Send to VA alone on a fifth row, so the order is set here and the large
     buttons lose 4px of side padding. Controls stay stuck; prose does not.
     MEASURED, do not round up: 219px at 360/390/430 vs 244/235/192 before Show
     and Search existed — so it is smaller at 360 and 390 and LARGER at 430, and
     at 320px it is 271 vs 244. The old "216px total, BELOW what the bar cost
     before" line was wrong at both ends of the range. */
  .tools .seg{order:1}
  #reload{order:2}
  .tools .srt{order:3}
  #q{order:4;flex:1 1 100%;max-width:none}
  #selAll{order:5}
  #dlSel{order:6}
  .tools .btn-lg{padding:0 12px}
  .subbar{padding:8px 12px}
  #stale{padding:8px 12px}
  #counts{gap:12px}
  #meta{flex:1 1 100%}
  .dl{min-width:44px;min-height:44px}
  .post .btn{min-height:44px;padding:0 12px}
  /* The only standalone hit target left under the 44px floor. It is also the one
     control a phone cannot reveal — .card:hover never fires on touch — so an
     invisible 24px tap-eater sat over every poster corner. Visible and 44px. */
  .pick{min-width:44px;min-height:44px;opacity:1}
  /* large icons: 2-up phone gallery, not 4-up postage stamps */
  body.v-icons #grid{grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;padding:12px}
  body.v-icons .info{padding:8px}
  /* list: one column, 44px rows */
  /* minmax(0,1fr) NOT 1fr: 1fr's auto minimum lets a nowrap filename inflate
     the track past the viewport; min-width:0 lets the card shrink into it */
  body.v-list #grid{grid-template-columns:minmax(0,1fr);padding:12px;gap:0}
  body.v-list .card{min-height:44px;min-width:0}
  /* .name is an inline span in this view — inline boxes cannot ellipsize, so a
     long nowrap filename pushed the page wide. Block + hidden = ellipsis. */
  body.v-list .name{display:block;overflow:hidden;text-overflow:ellipsis}
  /* details, collapsed: checkbox | 44px thumb | name over meta line */
  body.v-det #head{display:none}
  body.v-det .tbl{display:block;padding:0 12px 24px;border-top:1px solid var(--rule2)}
  body.v-det #grid{display:block}
  body.v-det .card{display:flex;align-items:flex-start;gap:10px;padding:8px 0;
    border:0;border-bottom:1px solid var(--rule);min-height:56px}
  body.v-det .pick{margin-top:10px}
  body.v-det .card.sel{outline-offset:0}
  body.v-det .thumb{width:44px;height:44px}
  body.v-det .pick{flex:none}
  body.v-det .info{display:block;flex:1 1 auto;min-width:0}
  body.v-det .sub{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:2px}
  body.v-det .name{display:block;overflow:hidden;text-overflow:ellipsis}
  body.v-det .col-size{text-align:left}
  body.v-det .sub .dl{margin-left:auto}
  body.v-det .post{border-top:1px solid var(--rule);padding-top:8px;margin-top:8px}
}
/* Narrow phones (<=389px). Without this the two selects take a row each and
   Send to VA drops onto a sixth row alone — 323px of a 568px screen. Measured
   at 320 and 360, not guessed. */
@media (max-width:389px){
  .tools .seg button{padding:0 8px}
  .tools .srt{flex:1 1 calc(50% - 4px);min-width:0;gap:4px}
  .tools .srt select{flex:1 1 auto;min-width:0}
  .tools .btn-lg{padding:0 8px}
}
body.v-det .col-size{text-align:right}
/* GPU tag on each card (2026-10-08) */
.gtag{font-family:var(--mono);font-size:11px;letter-spacing:.04em;line-height:1;padding:3px 6px;
  border:1px solid var(--rule2);color:var(--ink2);white-space:nowrap}
.gtag.g5090{border-color:var(--ink2);color:var(--ink)}
`;

/* Static page body shared by all three file pages. Ids/classes are the exact
   set the inline JS and the QA suites read: tools/seg(data-v)/srt/sortBy/
   sortDir/reload/selAll/dlSel/meta/msg/tbl/head(data-s,.arrow,.nosort)/grid/
   lb/lbx/.slot. The #head span markup (incl. the inline flex-end style on
   Size) is byte-identical to the old pages. */
const FILE_PAGE_BODY = String.raw`
<div class="tools">
  <span class="seg"><button data-v="icons" class="on">Large icons</button><button data-v="list">List</button><button data-v="det">Details</button></span>
  <label class="srt">Sort <select id="sortBy"><option value="date">Date</option><option value="name">Name</option><option value="size">Size</option><option value="type">Type</option></select> <button id="sortDir" class="btn-lg" title="Ascending / descending">&#8595;</button></label>
  <label class="srt">Show <select id="showSel"><option value="all">Visible</option><option value="unused">Unused only</option><option value="marked">Marked only</option><option value="hidden">Hidden only</option></select></label>
  <label class="srt" id="gpuLbl">GPU <select id="gpuSel"><option value="all">All</option><option value="rtx5090">RTX 5090</option><option value="rtx6000">RTX 6000</option></select></label>
  <input id="q" type="search" autocomplete="off" placeholder="Search name or caption" aria-label="Search by name or caption">
  <button id="reload" class="btn-lg">Reload</button>
  <button id="selAll" class="btn-lg">Select all</button>
  <button id="dlSel" class="btn-lg primary" disabled>Download selected</button>
</div>
<div class="subbar"><span id="counts" aria-live="polite"></span><span id="meta"></span><span id="note" aria-live="polite"></span></div>
<div id="msg">Loading&#8230;</div>
<div class="tbl">
<div id="head"><span class="nosort"></span><span class="nosort"></span><span data-s="name">Name<i class="arrow"></i></span><span data-s="date">Date modified<i class="arrow"></i></span><span data-s="type">Type<i class="arrow"></i></span><span class="nosort"></span><span data-s="size" style="justify-content:flex-end">Size<i class="arrow"></i></span></div>
<div id="grid"></div>
</div>
<div class="botpad"></div>
<div id="stale" aria-live="polite"><span id="staleTxt"></span><button id="reapply" class="btn btn-lg">Re-apply view</button></div>
<div id="lb"><button id="lbx">&times;</button><div class="slot"></div></div>
`;

/* Inline JS shared by all three file pages. This is BROWSER-level source held
   in String.raw, so regexes/escapes are written exactly as the browser must
   see them. Placeholders (asserted in FILE_PAGE):
     __API__   list endpoint            __KEY__   items key in the response
     __DL__    stream/download prefix   __MEDIA__ "video" | "image"
     __KIND__  asset_state kind         __THUMB__ thumbnail prefix
     __GAP__   ms between selected-file downloads
     __ID__    nav/activeId — the saved-view localStorage key is per page
     __NAMEF__ a RegExp the item name must match, or null (the /senior filter)
     __STRIP__ a global RegExp cut off the name FOR DISPLAY ONLY, or null */
const FILE_PAGE_JS = String.raw`
const API="__API__",KEY="__KEY__",DLP="__DL__",MEDIA="__MEDIA__",KIND="__KIND__",
      THP="__THUMB__",GAP=__GAP__,ACTIVE="__ID__",NAMEF=__NAMEF__,STRIP=__STRIP__;
/* ?k=<admin token> is carried onto every call this page makes, so an admin link
   opens AND works without a session cookie — the same rule the routes already
   follow (authed() reads the k query parameter). */
var K=''; try{ K=new URLSearchParams(location.search).get('k')||''; }catch(e){}
function withK(u){ if(!K) return u;
  return u+(u.indexOf('?')<0?'?':'&')+'k='+encodeURIComponent(K); }
/* every list read asks for the hidden rows too, or "Hidden only" would have
   nothing to show. The endpoint may already carry it (senior), so check first. */
const LIST=withK(API+(API.indexOf('all=1')>=0?'':(API.indexOf('?')<0?'?':'&')+'all=1'));
/* every file URL carries its GPU folder when the item has one: /sv/rtx5090/<name> */
function seg(x,n){return (x&&x.gpu?x.gpu+"/":"")+encodeURIComponent(n);}
const DL=(n)=>withK(DLP+seg(ITEMS.find(x=>x.name===n),n)+"?dl=1");
/* DISPLAY ONLY. Every API call, download, mark and checkbox below carries
   v.name, the full filename — a shortened name posted to /api/asset would write
   an orphan row that nothing ever reads again. */
function label(v){ if(!STRIP) return v.name;
  const t=v.name.replace(STRIP,''); return t||v.name; }
const grid=document.getElementById('grid'),msg=document.getElementById('msg'),
      meta=document.getElementById('meta'),lb=document.getElementById('lb');
const kb=(n)=>n>=1048576?(n/1048576).toFixed(1)+' MB':Math.round(n/1024)+' KB';
/* Bob 26 Nov: short date "26 Nov'26" — on the thumbnail and on the red MARKED line */
const MON=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const sd=(t)=>{ if(!t) return ''; const d=new Date(t*1000);
  return d.getDate()+' '+MON[d.getMonth()]+"'"+String(d.getFullYear()).slice(2); };
const when=(t)=>{ if(!t) return '—';
  const d=new Date(t*1000);
  return d.toLocaleDateString(undefined,{day:'2-digit',month:'short',year:'numeric'})
       +' '+d.toLocaleTimeString(undefined,{hour:'2-digit',minute:'2-digit'}); };
/* ONE saved view per page, keyed on the page id: afs_view_videos, afs_view_test,
   afs_view_senior ... It holds the layout, the sort, the Show bucket and the
   search text together. Before this there were two keys and one of them was
   GLOBAL (afs_sort), so choosing a sort on /images silently re-sorted /videos.
   Every read is validated against the option lists and every touch is wrapped,
   so a stale or hand-edited key can never leave the page in a state the controls
   cannot express. */
const VIEW_KEY='afs_view_'+ACTIVE;
const VIEWS=['icons','list','det'], BYS=['date','name','size','type'],
      SHOWS=['all','unused','marked','hidden'], GPUS=['all','rtx5090','rtx6000'];
let VIEW={view:'icons',by:'date',dir:-1,show:'all',q:'',gpu:'all'};
function loadView(){
  try{
    const raw=localStorage.getItem(VIEW_KEY);
    if(raw){
      const v=JSON.parse(raw);
      if(v&&typeof v==='object'){
        if(VIEWS.indexOf(v.view)>=0)VIEW.view=v.view;
        if(BYS.indexOf(v.by)>=0)VIEW.by=v.by;
        if(v.dir===1||v.dir===-1)VIEW.dir=v.dir;
        if(SHOWS.indexOf(v.show)>=0)VIEW.show=v.show;
        if(typeof v.q==='string')VIEW.q=v.q.slice(0,120);
        if(GPUS.indexOf(v.gpu)>=0)VIEW.gpu=v.gpu;
      }
      return;
    }
    /* first open after the split: inherit the old per-path layout key, so a page
       he had on Details does not jump back to Large icons on its own */
    const old=localStorage.getItem('afs_view_'+location.pathname);
    if(VIEWS.indexOf(old)>=0)VIEW.view=old;
  }catch(e){}
}
function saveView(){try{localStorage.setItem(VIEW_KEY,JSON.stringify(VIEW));}catch(e){}}
loadView();
function setView(v){
  VIEW.view=v;
  document.body.classList.remove('v-icons','v-list','v-det');
  document.body.classList.add('v-'+v);
  document.querySelectorAll('.seg button').forEach(b=>b.classList.toggle('on',b.dataset.v===v));
  saveView(); }
document.querySelectorAll('.seg button').forEach(b=>b.onclick=()=>setView(b.dataset.v));
setView(VIEW.view);
/* SORT is the same object — the sort keys live in the one saved view. */
const SORT=VIEW;
let ITEMS=[], DRAWN=[];
/* Bob, 2026-08-21: "Total / used / unused", top right. The used count is the red
   mark-as-used flag, so unused is simply the rest — the three always add up, which
   is what makes the line trustworthy at a glance.
   NOTE: this block lives inside String.raw, so a BACKTICK here closes the template
   literal and kills the whole file. Do not use one, even in prose. */
function clearCounts(){const c=document.getElementById('counts');if(c)c.innerHTML='';}
function drawCounts(items){
  const c=document.getElementById('counts');if(!c)return;
  const total=items.length, hid=items.filter(x=>x.removed).length,
        used=items.filter(x=>x.used&&!x.removed).length;
  c.innerHTML='<span class="c-tot">Total<b>'+total+'</b></span>'
             +'<span class="c-used">Used<b>'+used+'</b></span>'
             +'<span class="c-un">Unused<b>'+(total-used-hid)+'</b></span>'
             +'<span class="c-hid">Hidden<b>'+hid+'</b></span>';
}
function applySort(list){
  const by=SORT.by,d=SORT.dir;
  const key=(x)=> by==='name'?x.name.toLowerCase()
                 : by==='size'?x.bytes
                 : by==='type'?(x.name.split('.').pop()||'')
                 : (x.mtime||0);
  return [...(list||ITEMS)].sort((a,b)=>{const A=key(a),B=key(b);
    return (A<B?-1:A>B?1:0)*d || (a.name<b.name?-1:1); });
}
/* Show + Search. "Visible" is everything that is not hidden, and the word is the
   fact: a bucket called "All" that quietly drops the hidden rows reads as a bug.
   Hidden is the server-side removed flag; Marked is the used flag. */
function inShow(v){
  if(SORT.show==='hidden') return !!v.removed;
  if(v.removed) return false;
  if(SORT.show==='unused') return !v.used;
  if(SORT.show==='marked') return !!v.used;
  return true;
}
function inQ(v){
  const q=SORT.q.trim().toLowerCase(); if(!q) return true;
  return (v.name+' '+label(v)+' '+(v.caption||'')+' '+(v.hashtags||''))
         .toLowerCase().indexOf(q)>=0;
}
/* GPU filter (2026-10-08): All / RTX 5090 / RTX 6000. Items with no gpu (Videos) always pass. */
function inG(v){return SORT.gpu==='all'||!v.gpu||v.gpu===SORT.gpu;}
function matching(){return applySort(ITEMS.filter(v=>inShow(v)&&inQ(v)&&inG(v)));}
/* The note is the promise that nothing vanishes quietly: it always says how many
   are on screen out of how many exist and names what is holding the rest back.
   The strip counts rows whose mark changed since the draw, because those rows are
   deliberately LEFT where they are rather than yanked out from under his finger —
   a filtered list that re-sorts on a press deletes the next row he meant to hit. */
function note(){
  const n=document.getElementById('note'),st=document.getElementById('stale'),
        stx=document.getElementById('staleTxt');
  if(!n||!st||!stx)return;
  const total=ITEMS.length, shown=DRAWN.length, pool=ITEMS.filter(v=>inShow(v)).length;
  if(!total){n.textContent='';st.classList.remove('on');return;}
  const sel=document.getElementById('showSel');
  const bucket=sel?sel.options[sel.selectedIndex].text:SORT.show;
  const parts=['Showing '+shown+' of '+total+'.'];
  if(total-pool>0){
    if(SORT.show==='all') parts.push((total-pool)+' hidden — pick Hidden only to see them.');
    else parts.push((total-pool)+' outside "'+bucket+'".');
  }
  const gpool=ITEMS.filter(v=>inShow(v)&&inG(v)).length;
  if(pool-gpool>0) parts.push((pool-gpool)+' on the other GPU.');
  if(gpool-shown>0) parts.push((gpool-shown)+' dropped by the search.');
  n.textContent=parts.join(' ');
  const stale=DRAWN.filter(v=>!(inShow(v)&&inQ(v)&&inG(v))).length;
  stx.textContent=stale+(stale===1?' row no longer matches':' rows no longer match')
    +' this view.';
  st.classList.toggle('on',stale>0);
}
function markHead(){
  document.querySelectorAll('#head span[data-s]').forEach(h=>{
    const on=h.dataset.s===SORT.by;
    h.classList.toggle('act',on);
    h.querySelector('.arrow').textContent = SORT.dir<0?'▼':'▲'; });
  const b=document.getElementById('sortDir'); if(b) b.innerHTML=SORT.dir<0?'&#8595;':'&#8593;';
  const sel=document.getElementById('sortBy'); if(sel) sel.value=SORT.by;
  saveView();
}
function setSort(by,dir){
  SORT.by=by; SORT.dir=dir!==undefined?dir:(SORT.by===by?-SORT.dir:-1);
  markHead(); draw();
}
const _sb=document.getElementById('sortBy'), _sd=document.getElementById('sortDir');
if(_sb) _sb.onchange=(e)=>setSort(e.target.value,SORT.dir);
if(_sd) _sd.onclick=()=>{SORT.dir=-SORT.dir;markHead();draw();};
document.querySelectorAll('#head span[data-s]').forEach(h=>
  h.onclick=()=>setSort(h.dataset.s, h.dataset.s===SORT.by?-SORT.dir:-1));
/* Show / Search / Re-apply — the same strip, the same 44px controls. */
const _sh=document.getElementById('showSel'), _q=document.getElementById('q'),
      _re=document.getElementById('reapply');
if(_sh){_sh.value=SORT.show;
  _sh.onchange=()=>{SORT.show=_sh.value;saveView();draw();};}
let qTimer=null;
if(_q){_q.value=SORT.q;
  _q.oninput=()=>{SORT.q=_q.value;saveView();clearTimeout(qTimer);
    qTimer=setTimeout(draw,180);};}
const _gs=document.getElementById('gpuSel');
if(_gs){_gs.value=SORT.gpu;
  _gs.onchange=()=>{SORT.gpu=_gs.value;saveView();draw();};}
if(_re)_re.onclick=()=>draw();
function picks(){return [...document.querySelectorAll('.pick')];}
function chosen(){return picks().filter(p=>p.checked).map(p=>p.dataset.name);}
function sync(){
  const n=chosen().length,all=picks().length;
  document.body.classList.toggle('anysel',n>0);
  const dl=document.getElementById('dlSel'),sa=document.getElementById('selAll');
  if(dl){dl.disabled=n===0;dl.textContent=n?('Download '+n):'Download selected';}
  if(sa)sa.textContent=(n&&n===all)?'Clear selection':'Select all'; }
const selAll=document.getElementById('selAll');
if(selAll)selAll.onclick=()=>{
  const all=picks(),on=chosen().length!==all.length;
  all.forEach(p=>{p.checked=on;p.closest('.card').classList.toggle('sel',on);});
  sync(); };
async function runDownloads(names,btn,gapMs){
  if(!names.length)return;
  btn.disabled=true;
  for(let i=0;i<names.length;i++){
    btn.textContent='Downloading '+(i+1)+'/'+names.length;
    const a=document.createElement('a');
    a.href=DL(names[i]);a.download=names[i];
    document.body.appendChild(a);a.click();a.remove();
    await new Promise(r=>setTimeout(r,gapMs)); }
  btn.disabled=false;sync(); }
async function setState(name,patch,el){
  el&&(el.disabled=true);
  try{ const r=await fetch(withK('/api/asset'),{method:'POST',headers:{'content-type':'application/json'},
        body:JSON.stringify(Object.assign({name:name},patch))});
       if(!r.ok) throw new Error('HTTP '+r.status);
       return await r.json(); }
  catch(e){ alert('Could not save: '+e); return null; }
  finally{ el&&(el.disabled=false); } }
function copyPost(v,btn){
  const t=((v.caption||'')+'\n\n'+(v.hashtags||'')).trim();
  if(!t){btn.textContent='none yet';setTimeout(()=>btn.textContent='copy post',1400);return;}
  navigator.clipboard.writeText(t).then(()=>{btn.textContent='copied ✓';
    setTimeout(()=>btn.textContent='copy post',1400);},()=>{btn.textContent='failed';}); }
function card(v,opts){
  const c=document.createElement('div');c.className='card';c.title=v.name;
  if(v.used)c.classList.add('used');
  if(v.removed)c.classList.add('hid');
  const th=document.createElement('div');th.className='thumb';
  const im=document.createElement('img');im.loading='lazy';im.alt='';im.src=opts.thumb(v);
  im.onerror=()=>{im.style.visibility='hidden';};
  const cue=document.createElement('span');cue.className='cue';cue.textContent=opts.cue;
  th.append(im,cue);
  if(v.mtime){const cd=document.createElement('span');cd.className='cdate';
    cd.textContent=sd(v.mtime);cd.title='Created '+when(v.mtime);th.append(cd);}
  const pk=document.createElement('input');pk.type='checkbox';pk.className='pick';pk.dataset.name=v.name;
  pk.onclick=(e)=>{e.stopPropagation();c.classList.toggle('sel',pk.checked);sync();};
  const info=document.createElement('div');info.className='info';
  const nm=document.createElement('span');nm.className='name';nm.textContent=label(v);
  nm.title=v.name;
  const sub=document.createElement('div');sub.className='sub';
  const dt=document.createElement('span');dt.className='col-date';dt.textContent=when(v.mtime);
  const ty=document.createElement('span');ty.className='col-type';ty.textContent=opts.type;
  const sz=document.createElement('span');sz.className='col-size';sz.textContent=kb(v.bytes);
  const dl=document.createElement('a');dl.className='dl';dl.textContent='⤓';
  dl.title='Download '+v.name; dl.setAttribute('aria-label','Download '+v.name);
  dl.href=DL(v.name);dl.setAttribute('download',v.name);
  dl.onclick=(e)=>e.stopPropagation();
  if(v.gpu){const gt=document.createElement('span');gt.className='gtag g'+v.gpu.slice(3);
    gt.textContent=v.gpu==='rtx5090'?'RTX 5090':v.gpu==='rtx6000'?'RTX 6000':'GPU ?';
    if(v.gpu==='unsorted')gt.title='Still in the old folder: the GPU is not known yet, so it was not moved.';
    sub.append(gt);}
  sub.append(dt,ty,dl,sz);
  /* the ready-to-paste post: caption, hashtags, and one button that copies both */
  const post=document.createElement('div');post.className='post';
  /* the caption is text a person needs to select and read; the card-wide click handler
     was opening the lightbox on every drag-select over it */
  post.onclick=(e)=>e.stopPropagation();
  const cap=document.createElement('div');cap.className='cap';cap.textContent=v.caption||'—';
  const tags=document.createElement('div');tags.className='tags';tags.textContent=v.hashtags||'';
  const bar=document.createElement('div');bar.className='bar';
  const cp=document.createElement('button');cp.className='btn';cp.textContent='copy post';
  cp.onclick=(e)=>{e.stopPropagation();copyPost(v,cp);};
  const mk=document.createElement('div');mk.className='mkd';
  const drawMk=()=>{mk.textContent=v.used?('MARKED '+(v.used_at?sd(v.used_at):'')).trim():'';
    mk.style.display=v.used?'':'none';};
  drawMk();
  const ud=document.createElement('button');ud.className='btn tog';
  ud.textContent=v.used?'used ✓':'mark used';
  ud.onclick=async(e)=>{e.stopPropagation();
    const r=await setState(v.name,{used:!v.used,kind:opts.kind},ud);
    if(r){v.used=!!r.used;v.used_at=r.used_at||null;c.classList.toggle('used',v.used);
          ud.textContent=v.used?'used ✓':'mark used';drawMk();drawCounts(ITEMS);note();}};
  const rm=document.createElement('button');rm.className='btn del';
  rm.textContent=v.removed?'hidden ✓':'remove';
  rm.title='Hides it here. The file stays on the render machine.';
  /* It used to drop the row out of ITEMS and redraw, which re-sorted the list
     under his finger and left no way back. It is the same server-side flag the
     Hidden only view reads, it toggles both ways, and the row now stays where it
     is until he presses Re-apply view. */
  rm.onclick=async(e)=>{e.stopPropagation();
    if(!v.removed&&!confirm('Hide '+v.name+' from this page? It is hidden here only, the file stays on the render machine.'))return;
    const r=await setState(v.name,{removed:!v.removed,kind:opts.kind},rm);
    if(r){v.removed=!!r.removed;c.classList.toggle('hid',v.removed);
          rm.textContent=v.removed?'hidden ✓':'remove';drawCounts(ITEMS);note();}};
  bar.append(cp,ud,rm);post.append(cap,tags,bar);
  info.append(nm,sub,mk,post);
  c.append(pk,th,info);
  c.onclick=()=>opts.open(v);
  return c; }
function closeLb(){lb.classList.remove('on');lb.querySelector('.slot').innerHTML='';}
lb.onclick=(e)=>{if(e.target===lb||e.target.id==='lbx')closeLb();};
document.addEventListener('keydown',(e)=>{if(e.key==='Escape')closeLb();});
let lastSig="", LOADING=false;
/* a load that fails must leave NOTHING on screen with no source behind it */
function fail(m){msg.style.display="";msg.textContent=m;meta.textContent="";
  clearCounts();ITEMS=[];DRAWN=[];grid.innerHTML="";note();}
/* ⚠ This used to empty the grid BEFORE awaiting the fetch. On a long page the
   document collapsed to one viewport for the length of the round trip, the
   browser clamped the scroll to 0 and nothing put it back — so Reload (and the
   20s poller) threw him to the top of the page. The rows stay on screen for the
   whole fetch and are replaced in one pass; the button says it is working. */
async function load(){
  if(LOADING)return;
  LOADING=true;
  const rb=document.getElementById("reload");
  if(rb){rb.disabled=true;rb.textContent="Loading…";}
  let d=null,err=null;
  try{const r=await fetch(LIST,{cache:"no-store"});
      if(!r.ok)throw new Error("HTTP "+r.status);
      d=await r.json();}
  catch(e){err=e;}
  finally{LOADING=false;if(rb){rb.disabled=false;rb.textContent="Reload";}}
  if(err){fail("Could not reach the bridge: "+err);return;}
  let items=d[KEY]||[];
  const raw=items.length;
  if(NAMEF)items=items.filter(x=>NAMEF.test(x.name||""));
  if(d.error&&!items.length){fail(d.error);return;}
  if(!items.length){fail(raw?"Nothing on the render machine belongs on this page yet."
                            :"Nothing on the render machine yet.");return;}
  msg.textContent="";msg.style.display="none";
  lastSig=items.map(x=>x.name+":"+x.bytes).join("|");
  meta.textContent=items.length+" items · agent seen "+(d.agent_last_seen??"?")+"s ago";
  const gl=document.getElementById("gpuLbl"); if(gl)gl.style.display=items.some(x=>x.gpu)?"":"none";
  drawCounts(items);
  ITEMS=items; markHead(); draw();
}
const CARD_OPTS = MEDIA==="video" ? {
  kind:KIND, cue:"▶", type:"MP4",
  thumb:(x)=>withK(THP+seg(x,x.name.replace(/\.mp4$/i,".jpg"))+"?v="+x.bytes),
  open:(x)=>{const el=document.createElement("video");el.controls=true;el.autoplay=true;
    el.src=withK(DLP+seg(x,x.name));
    lb.querySelector(".slot").replaceChildren(el);lb.classList.add("on");}
} : {
  kind:KIND, cue:"", type:"JPG",
  thumb:(x)=>withK(THP+seg(x,x.name)+"?v="+x.bytes),
  open:(x)=>{const el=document.createElement("img");
    el.src=withK(DLP+seg(x,x.name)+"?v="+x.bytes);
    lb.querySelector(".slot").replaceChildren(el);lb.classList.add("on");}
};
function draw(){
  const keep=new Set(chosen());const y=window.scrollY;
  grid.innerHTML="";
  DRAWN=matching();
  for(const v of DRAWN) grid.appendChild(card(v,CARD_OPTS));
  if(keep.size){for(const el of grid.querySelectorAll(".pick")){
    if(keep.has(el.dataset.name)){el.checked=true;el.closest(".card").classList.add("sel");}}}
  if(y)window.scrollTo(0,y);
  sync(); note();
}
document.getElementById("dlSel").onclick=(e)=>runDownloads(chosen(),e.target,GAP);
/* every library polls for new files the same way (one page once did not, and new
   clips never appeared by themselves) */
setInterval(async()=>{if(document.hidden||LOADING)return;
  try{const d=await (await fetch(LIST,{cache:"no-store"})).json();
    let it=d[KEY]||[]; if(NAMEF)it=it.filter(x=>NAMEF.test(x.name||""));
    const sig=it.map(x=>x.name+":"+x.bytes).join("|");
    if(sig&&sig!==lastSig)load();}catch(e){}
},20000);
document.getElementById("reload").onclick=load;
load();
`;

/* FILE_PAGE — the ONE builder for all three file-browser pages.
     label      page name; MUST equal the NAV label for activeId (asserted, so
                a name can never drift — <title> and <h1> both come from NAV
                via pageShell)
     activeId   "videos" | "images" | "test" (nav active marker)
     apiPath    list endpoint            itemsKey  items key in the response
     dlPrefix   stream/download prefix   media     "video" | "image"
     kind       asset_state kind sent by mark-used / remove
     thumbPrefix thumbnail prefix        dlGapMs   ms between batch downloads
     nameFilter  OPTIONAL regex string the item name must match for the page to
                 carry it at all (/senior = "^stunt_")
     nameStrip   OPTIONAL regex string cut off the name to make the visible
                 label. DISPLAY ONLY — the page keeps posting the full filename.
   Both are compiled here, so a bad pattern throws at module load rather than
   dying inside a browser. Every placeholder replacement asserts it matched; a
   leftover placeholder in the output throws, and so does a body edit that drops
   an id the page JS reaches for. All at module load — a bad page cannot ship
   silently. */
function FILE_PAGE(o) {
  const entry = NAV.find((n) => n.id === o.activeId);
  if (!entry) throw new Error("FILE_PAGE: unknown activeId: " + o.activeId);
  if (entry.label !== o.label) {
    throw new Error("FILE_PAGE: label '" + o.label + "' does not match NAV label '" +
                    entry.label + "' for id '" + o.activeId + "'");
  }
  for (const k of ["apiPath", "itemsKey", "dlPrefix", "media", "kind", "thumbPrefix"]) {
    if (!o[k]) throw new Error("FILE_PAGE: missing option: " + k);
  }
  if (!(o.dlGapMs > 0)) throw new Error("FILE_PAGE: dlGapMs must be a positive number");
  const fill = (s, ph, val) => {
    if (!s.includes(ph)) throw new Error("FILE_PAGE: placeholder missing: " + ph);
    return s.split(ph).join(val);
  };
  const css = fill(FILE_PAGE_CSS, "__AR__", o.media === "video" ? "9/16" : "1/1");
  let js = FILE_PAGE_JS;
  js = fill(js, "__API__", o.apiPath);
  js = fill(js, "__KEY__", o.itemsKey);
  js = fill(js, "__DL__", o.dlPrefix);
  js = fill(js, "__MEDIA__", o.media);
  js = fill(js, "__KIND__", o.kind);
  js = fill(js, "__THUMB__", o.thumbPrefix);
  js = fill(js, "__GAP__", String(o.dlGapMs));
  js = fill(js, "__ID__", o.activeId);
  if (o.nameFilter) new RegExp(o.nameFilter);
  if (o.nameStrip) new RegExp(o.nameStrip, "g");
  js = fill(js, "__NAMEF__",
            o.nameFilter ? "new RegExp(" + JSON.stringify(o.nameFilter) + ")" : "null");
  js = fill(js, "__STRIP__",
            o.nameStrip ? "new RegExp(" + JSON.stringify(o.nameStrip) + ',"g")' : "null");
  const html = pageShell({
    activeId: o.activeId,
    headExtra: '<meta name="robots" content="noindex,nofollow"><style>' + css + "</style>",
    body: FILE_PAGE_BODY + "<script>" + js + "<\/script>",
  });
  if (/__[A-Z]+__/.test(html)) throw new Error("FILE_PAGE: unreplaced placeholder in output");
  /* The page JS reaches for each of these by id. A body edit that dropped one
     used to surface as a TypeError inside a click handler; it dies here now. */
  for (const id of ["sortBy", "sortDir", "showSel", "q", "reload", "selAll", "dlSel",
                    "gpuSel", "counts", "meta", "note", "msg", "head", "grid",
                    "stale", "staleTxt", "reapply", "lb", "lbx"]) {
    if (!html.includes('id="' + id + '"')) throw new Error("FILE_PAGE: missing #" + id);
  }
  /* The toolbar's counts/meta/note bar must NOT be called .sub — that is card()'s
     class for every card's date/type/size row, and the v-list/v-det/v-icons rules
     for that row out-specify a bare .sub. Both halves are asserted: the bar is
     there, and no bare .sub rule has crept back in. */
  if (!html.includes('class="subbar"')) throw new Error("FILE_PAGE: missing .subbar");
  if (/(^|\n)[ \t]*\.sub\s*\{/.test(html)) {
    throw new Error("FILE_PAGE: bare .sub rule collides with the card row class");
  }
  /* every write this page makes has to carry ?k= like every read does, or an
     admin link works for viewing and 403s on every mark */
  if (!FILE_PAGE_JS.includes("fetch(withK('/api/asset')")) {
    throw new Error("FILE_PAGE: the /api/asset POST is not routed through withK()");
  }
  return html;
}

/* The three pages. ONE builder, so they cannot drift apart (Bob's D5).
   Endpoint/prefix pairs verified against the routes:
     /api/gallery -> "videos" items, /v/ stream, /t/ thumbs (name.mp4 -> .jpg)
     /api/images  -> "images" items, /i/ stream, /is/ thumbs
     /api/test    -> "videos" items, /tv/ stream, /t/ thumbs (as before) */
const GALLERY_HTML = FILE_PAGE({
  label: "Videos", activeId: "videos", apiPath: "/api/gallery", dlPrefix: "/v/",
  itemsKey: "videos", media: "video", kind: "video", thumbPrefix: "/t/", dlGapMs: 1500,
});

const IMAGES_HTML = FILE_PAGE({
  label: "Images", activeId: "images", apiPath: "/api/images", dlPrefix: "/i/",
  itemsKey: "images", media: "image", kind: "image", thumbPrefix: "/is/", dlGapMs: 700,
});

/* The /test route calls TEST_HTML() — the name and call signature stay.
   kind is "test" so mark-used/remove persist: /api/test reads asset_state
   with kind="test" (worker.js withState call), but the old cloned page POSTed
   kind:"video", so its used/removed marks were written where the reader never
   looked and silently vanished on reload. */
function TEST_IMAGES_HTML() {
  return FILE_PAGE({
    label: "Test images", activeId: "testimages", apiPath: "/api/testimages", dlPrefix: "/ti/",
    itemsKey: "images", media: "image", kind: "testimage", thumbPrefix: "/ti/", dlGapMs: 700,
  });
}

function TEST_HTML() {
  return FILE_PAGE({
    label: "Test", activeId: "test", apiPath: "/api/test", dlPrefix: "/tv/",
    itemsKey: "videos", media: "video", kind: "test", thumbPrefix: "/tt/", dlGapMs: 1500,
  });
}

/* /senior — the SAME page as /test, filtered to the senior stunt clips.
   Bob, 2026-09-18: "kep the design same like in /test (grid view) so that I can
   watch many content at once ... Or its also better to use same design sense as
   /TEST and add the new filters to /Test and /senior both". So it is one more
   FILE_PAGE call rather than a second page: one builder, one design language,
   one set of filters, and nothing that can drift apart.
   The senior clips are the TEST library's files whose name starts with "stunt_"
   (stunt_<key>_1080.mp4, written by minimax-h3/stunt), which is what nameFilter
   keeps. nameStrip cuts the prefix and the _1080.mp4 tail off the VISIBLE label
   only — every API call, download, checkbox and mark still carries the full
   filename, because a shortened name posted to /api/asset would write an orphan
   row. apiPath already asks for all=1 so the Hidden only view has something to
   show; the page would add it anyway. */
const SENIOR_HTML = FILE_PAGE({
  label: "Senior", activeId: "senior", apiPath: "/api/senior?all=1", dlPrefix: "/sv/",
  itemsKey: "videos", media: "video", kind: "senior", thumbPrefix: "/st/", dlGapMs: 1500,
  nameStrip: "^stunt_|_1080\\.mp4$",
});

/* /sulphur — Sulphur clips (Beast Studio), their own folder out\sulphur, same FILE_PAGE design as /senior. */
const SULPHUR_HTML = FILE_PAGE({
  label: "Sulphur", activeId: "sulphur", apiPath: "/api/sulphur?all=1", dlPrefix: "/xv/",
  itemsKey: "videos", media: "video", kind: "sulphur", thumbPrefix: "/xt/", dlGapMs: 1500,
  nameStrip: "_1080\\.mp4$",
});

/* /robowars — robot-combat clips (minimax-h3/g5090/grobots), folder out\rtx5090\robowars, same FILE_PAGE design. */
const ROBOWARS_HTML = FILE_PAGE({
  label: "Robowars", activeId: "robowars", apiPath: "/api/robowars?all=1", dlPrefix: "/rv/",
  itemsKey: "videos", media: "video", kind: "robowars", thumbPrefix: "/rt/", dlGapMs: 1500,
  nameStrip: "^rb_|_1080\\.mp4$",
});

/* /maletest — male construction / home-DIY persona reels (alexdemunerr test6), folder out\rtx5090\maletest, same FILE_PAGE design. */
const MALETEST_HTML = FILE_PAGE({
  label: "Male test", activeId: "maletest", apiPath: "/api/maletest?all=1", dlPrefix: "/mv/",
  itemsKey: "videos", media: "video", kind: "maletest", thumbPrefix: "/mt/", dlGapMs: 1500,
  nameStrip: "^bc_|(_vo)?_1080\\.mp4$",
});

/* /heartwarming — heartwarming reels (minimax-h3/bluecollar b124-b131), folder out\rtx5090\heartwarming, same FILE_PAGE design. */
const HEARTWARMING_HTML = FILE_PAGE({
  label: "Heartwarming", activeId: "heartwarming", apiPath: "/api/heartwarming?all=1", dlPrefix: "/hv/",
  itemsKey: "videos", media: "video", kind: "heartwarming", thumbPrefix: "/ht/", dlGapMs: 1500,
  nameStrip: "^bc_|_1080\\.mp4$",
});

/* /anime — the fight clips (minimax-h3/fight), their own folder out\anime, same FILE_PAGE design. */
const ANIME_HTML = FILE_PAGE({
  label: "Anime", activeId: "anime", apiPath: "/api/anime?all=1", dlPrefix: "/av/",
  itemsKey: "videos", media: "video", kind: "anime", thumbPrefix: "/at/", dlGapMs: 1500,
  nameStrip: "^fight_|_1080\\.mp4$",
});


/* ---------------------------------------------------------------- FOR VA ----
   Bob, 2026-08-29: "we need to make a system, so that when I select any videos /
   images after production to be sent to the Bridge so my VA can download and use
   them ... a proper post/comment/dramatic hook line ... must go along with it on
   the bridge which can be copied ... only thing now is, it'll be automated".

   The caption is written WITH the clip's prompt and pushed by the queue script at
   enqueue time, so it is already on the row before the render finishes. This page
   is only the other half: what Bob flagged, in one list, with the hook line and a
   download button beside it.

   ⚠ It reads the FOUR existing library endpoints rather than a new one. Each
   library already knows its own stream prefix and thumbnail prefix, and a clip can
   legitimately live in two of them; guessing the prefix from asset_state.kind is
   exactly the bug already recorded on withState. So the prefixes travel with the
   source, not with the row. */
/* (2026-10-08) The For VA page was removed for good (Bob). Its asset_state.va rows are left alone. */


/* ---------------------------------------------------------------- login ----
   Pre-auth: same brand + shell via pageShell(activeId:null) — header without
   a <nav>, no <h1>. The route swaps <!--ERR--> for the failure message and
   the form posts password/next to /login exactly as before; the auth
   mechanism is untouched. The title is set by an asserted replacement
   because "Sign in" is not a NAV destination. */
const LOGIN_CSS = String.raw`
.loginwrap{border-bottom:1px solid var(--rule)}
.loginform{padding:16px 24px 32px;display:flex;flex-direction:column;gap:12px;
  align-items:flex-start}
.loginform input[type="password"]{width:min(420px,100%)}
.note{color:var(--ink3);font-size:12px;line-height:1.5;max-width:60ch;margin-top:12px}
`;

const LOGIN_BODY = String.raw`
<div class="loginwrap">
<p class="kicker">Sign in</p>
<form class="loginform" method="POST" action="/login">
  <label for="pw">Access key</label>
  <input id="pw" name="password" type="password" autocomplete="current-password" autofocus required>
  <input type="hidden" name="next" id="next" value="/">
  <button type="submit" class="btn-lg primary">Sign in</button>
  <!--ERR-->
  <p class="note">Stays signed in on this device for 14 days. The key is never put in the address
  bar and is never readable by the page itself.</p>
</form>
</div>
<script>
  // carry the page the user was actually trying to reach through the login
  const q = new URLSearchParams(location.search).get('next');
  if (q && q.startsWith('/') && !q.startsWith('//')) document.getElementById('next').value = q;
</script>
`;

const LOGIN_HTML = (() => {
  let h = pageShell({
    activeId: null,
    headExtra: '<meta name="robots" content="noindex,nofollow"><style>' + LOGIN_CSS + "</style>",
    body: LOGIN_BODY,
  });
  const from = "<title>AI Film Bridge</title>";
  const to = "<title>Sign in — AI Film Bridge</title>";
  if (!h.includes(from)) throw new Error("LOGIN_HTML: expected title missing: " + from);
  h = h.split(from).join(to);
  if (!h.includes("<!--ERR-->")) throw new Error("LOGIN_HTML: <!--ERR--> hook missing");
  return h;
})();


/* ────────────────────────────────────────────────────────── STUDIO PAGE ────
   Bob, 2026-09-22: "I'LL PROBABLY GO TO A CONFERENCE AND BE ABLE TO SHOW THAT
   MY INFRASTRUCTURE CAN WORK REMOTELY VIA 1 PROMPT PUSH AND IT WILL START
   RENDERING AND THE VIDEO OUTPUT WILL BE AVAILABLE TO ME IN ~ MINUTES ... AND
   I SHOULD BE ABLE TO PLAY IT TOO."

   The demo is the specification. He types, presses one button, and the screen
   has to tell the story by itself: it reached the machine, it is number N in
   line, it is watchable in about M minutes, the card is at X degrees — and
   then it plays, without anyone touching Reload.

   Built on pageShell like /va: bespoke CSS and JS, shared header, shared
   tokens, LOCKED-DESIGN throughout — hairlines not cards, radius 0, no
   shadows, no gradients, no emoji, amber for location/focus only, blue/green/
   red for machine state only. Every page-scoped class is prefixed st- so none
   of them can collide with a shared or card class the way .sub did.

   ⭐ NOTHING ON THIS PAGE REDRAWS A CONTROL THAT DID NOT CHANGE. The queue and
   the results wall are rebuilt only when their SHAPE changes; a countdown
   ticking down rewrites one text node. Two reasons, both already paid for:
   a list that re-renders under a finger moves the next target
   ([[re-render-on-click-moves-the-next-target]]), and rebuilding the results
   grid every 5 s would destroy a clip he is in the middle of watching.

   RULES for these three literals: no "${", no backtick, no control character. */

const STUDIO_CSS = String.raw`
[hidden]{display:none!important}
.st-wrap{display:grid;grid-template-columns:minmax(0,1fr);border-top:2px solid var(--rule2)}
.st-col{min-width:0}
.st-col + .st-col{border-top:1px solid var(--rule)}
.st-pad{padding:12px 24px 16px}
/* ⚠ 15px, not 12. LOCKED-DESIGN §2 fixes 15/400 as the minimum body size and
   allows 12px only for 600-weight CAPS section labels, table headers and nav
   links, and 11px only for .unit suffixes and .state words. .st-hint carries
   running sentences - the explainer under the textarea, every Advanced field
   hint, the queue note, the results note - so it is body text. Every 12px rule
   in SHARED_CSS is caps 600; there is no precedent for 12px prose. */
.st-hint{font-size:15px;color:var(--ink2);line-height:1.5}
.st-ta{display:block;width:100%;min-height:240px;resize:vertical;background:var(--bg);
  color:var(--ink);border:1px solid var(--rule2);border-radius:2px;padding:12px;
  font:450 15px/1.5 var(--mono)}
.st-ta:focus{outline:2px solid var(--acc);outline-offset:2px}
.st-row{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-top:12px}
.st-row .st-hint{margin-left:auto}
.st-note{margin-top:12px;padding:8px 12px;background:var(--bg2);
  border-left:var(--railw) solid var(--rule2);font-size:15px;line-height:1.5;color:var(--ink)}
.st-note.st-bad{border-left-color:var(--err)}
.st-note b{font-weight:600;letter-spacing:0.10em;text-transform:uppercase;font-size:12px}
.st-note .mono{overflow-wrap:anywhere}
/* option tiles: quality and length. One grid, the whole tile is the target. */
.st-opts{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:0;
  border-top:1px solid var(--rule);border-left:1px solid var(--rule)}
.st-opt{display:flex;flex-direction:column;align-items:flex-start;justify-content:center;gap:2px;
  min-height:72px;padding:10px 12px;background:transparent;color:var(--ink);
  border:0;border-right:1px solid var(--rule);border-bottom:1px solid var(--rule);
  border-left:var(--railw) solid transparent;border-radius:0;cursor:pointer;text-align:left}
.st-opt:hover{background:var(--bg2)}
.st-opt.on{background:var(--bg2);border-left-color:var(--acc)}
.st-opt .st-on{font-size:15px;font-weight:650}
.st-opt .st-om{font-family:var(--mono);font-size:12px;color:var(--ink2);
  font-variant-numeric:tabular-nums}
.st-opt .st-ow{font-size:11px;font-weight:600;letter-spacing:0.08em;text-transform:uppercase;
  color:var(--ink)}
.st-opt .st-or{font-size:11px;font-weight:600;letter-spacing:0.08em;text-transform:uppercase;
  color:var(--ink2)}
/* advanced */
.st-adv{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:16px;
  margin-top:16px}
.st-f{display:flex;flex-direction:column;gap:6px;min-width:0}
.st-f input{width:100%}
/* send */
.st-send{display:flex;flex-wrap:wrap;align-items:center;gap:16px;padding:16px 24px;
  border-top:2px solid var(--rule2)}
.st-send .st-sum{font-family:var(--mono);font-size:12px;color:var(--ink2);
  font-variant-numeric:tabular-nums}
.st-sent{padding:16px 24px;border-top:1px solid var(--rule);background:var(--bg2);
  border-left:var(--railw) solid var(--ok)}
.st-sent h2{font-size:15px;font-weight:650;margin-bottom:8px}
.st-sbig{display:flex;flex-wrap:wrap;gap:0;margin:12px 0 0;border-top:1px solid var(--rule)}
.st-sbig .stat{border-left:1px solid var(--rule);padding:8px 16px}
.st-sbig .stat:first-child{border-left:0;padding-left:0}
/* ⚠ --ink3 at 11-15px measures 3.11:1 dark and 2.83:1 light — under AA. The
   shared sheet uses it for .stat .cap and for every input placeholder; both are
   overridden HERE rather than in SHARED_CSS, so no other page's look changes.
   Measured after: 7.55:1 dark, 5.98:1 light. */
.st-sbig .stat .cap{color:var(--ink2)}
.st-ta::placeholder,.st-f input::placeholder{color:var(--ink2)}
/* ⚠ Two light-theme texts measured under AA, overridden HERE for the same
   reason .stat .cap and the placeholders are - so no other page's look changes.
   #stSend is this screen's single .primary and the whole point of it: --acc
   #b0740a on --bg is 3.57:1, and 3.29:1 while hovered (the hover ground is
   --bg2), against 4.5 needed at 15px/400. .state.is-ok "ready" on every
   finished tile: --ok #0d8a43 is 4.03:1 at 11px/500. Measured after:
   #8a5a06 = 5.38:1 on --bg and 4.96:1 on --bg2; #0a6e35 = 5.79:1 / 5.34:1.
   :not(:disabled) so the shared button:disabled grey still wins while sending,
   and the amber BORDER is untouched - it is a non-text signal at 3.57:1, over
   the 3:1 UI bar, which is the rule the senior page already settled. */
html[data-theme="light"] #stSend:not(:disabled){color:#8a5a06}
/* ⚠ The STATE WORDS. A full both-theme sweep of this page found two more under
   AA than the two above, and one of them is the word that matters most at a
   conference: #stState reads OFFLINE in --idle, which is 2.83:1 in light and
   3.26:1 in dark - the same value --ink3 carries, which the senior page already
   settled by moving that text to --ink2. It stays grey, so idle still reads as
   "not a machine state colour"; it is just a legible grey (5.98:1 light,
   7.55:1 dark). --ok at 11px is the other: 4.03:1 light on --bg and 3.71:1 on
   --bg2, and it is both "IDLE" beside The machine and "ready" on every finished
   tile. --run (4.73:1) and --err (4.96:1) clear it and are left alone. */
.st-w.state.is-idle,.st-tmeta .state.is-idle{color:var(--ink2)}
html[data-theme="light"] .st-w.state.is-ok,
html[data-theme="light"] .st-tmeta .state.is-ok{color:#0a6e35}
/* the machine */
.st-mach{display:flex;flex-wrap:wrap;align-items:baseline;gap:8px 16px}
.st-mach .st-w{font-family:var(--mono);font-size:11px;font-weight:500;letter-spacing:0.08em;
  text-transform:uppercase}
.st-now{border-left:var(--railw) solid var(--run);background:var(--bg2);padding:12px 24px}
.st-now.st-off{border-left-color:var(--idle);background:transparent}
.st-nowname{font-family:var(--mono);font-size:15px;color:var(--ink);overflow-wrap:anywhere}
.st-nowmeta{font-family:var(--mono);font-size:12px;color:var(--ink2);margin-top:4px;
  font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.st-now .bar{margin-top:10px}
/* ⚠ SHARED_CSS's .fill sets height/width/background and NO display, and the
   ".bar i{display:block}" that rescues the three dashboard call sites lives in
   DASH's own stylesheet, which this page never loads. Without this line the
   fill is an inline <i>: height ignored, no content, 0x0 px, however correct
   the width the JS writes onto it. */
#stFill{display:block}
/* queue */
.st-q{border-top:1px solid var(--rule2)}
.st-qrow{display:grid;grid-template-columns:var(--railw) 48px minmax(0,1fr) auto;
  align-items:center;border-bottom:1px solid var(--rule);min-height:64px}
.st-qrow .st-rail{align-self:stretch;background:transparent}
.st-qrow.st-mine .st-rail{background:var(--acc)}
.st-qpos{font-family:var(--mono);font-size:20px;font-weight:450;font-variant-numeric:tabular-nums;
  color:var(--ink2);text-align:center;padding:0 4px}
.st-qmid{min-width:0;padding:8px 12px}
.st-qname{display:block;font-family:var(--mono);font-size:15px;color:var(--ink);
  overflow-wrap:anywhere}
.st-qeta{display:block;font-family:var(--mono);font-size:12px;color:var(--ink2);margin-top:2px;
  font-variant-numeric:tabular-nums}
.st-qact{display:flex;flex-wrap:wrap;gap:8px;padding:8px 24px 8px 12px}
.st-qact button{min-height:44px}
.st-empty{padding:16px 24px;color:var(--ink2);font-size:15px}
/* results */
.st-results{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));
  border-top:1px solid var(--rule2);border-left:1px solid var(--rule)}
.st-tile{border-right:1px solid var(--rule);border-bottom:1px solid var(--rule);
  border-left:var(--railw) solid transparent;padding:12px;min-width:0}
.st-tile.st-mine{border-left-color:var(--acc)}
.st-tile.st-bad{border-left-color:var(--err)}
.st-frame{position:relative;width:100%;aspect-ratio:9/16;max-height:70vh;background:var(--bg2);
  border:1px solid var(--rule);overflow:hidden}
/* a clip that failed or was taken out has nothing to show, so it does not get a
   poster-sized hole in the wall - on a phone that was 591px of empty box */
.st-tile.st-bad .st-frame{aspect-ratio:auto;min-height:88px}
.st-frame img{width:100%;height:100%;object-fit:cover;display:block}
.st-frame video{width:100%;height:100%;object-fit:contain;background:#000;display:block}
.st-play{position:absolute;inset:0;width:100%;height:100%;background:transparent;border:0;
  border-radius:0;cursor:pointer;color:var(--ink);font-family:var(--mono);font-size:12px;
  font-weight:600;letter-spacing:0.10em;text-transform:uppercase;display:flex;
  align-items:flex-end;justify-content:flex-start;padding:8px}
.st-play span{background:var(--bg);padding:6px 10px;border:1px solid var(--rule2)}
.st-noimg{display:flex;align-items:center;justify-content:center;height:100%;
  font-family:var(--mono);font-size:11px;font-weight:500;letter-spacing:0.08em;
  text-transform:uppercase;color:var(--ink2);text-align:center;padding:12px}
.st-tname{font-family:var(--mono);font-size:15px;color:var(--ink);margin-top:8px;
  overflow-wrap:anywhere}
.st-tmeta{font-family:var(--mono);font-size:12px;color:var(--ink2);margin-top:2px;
  font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.st-tact{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px}
.st-tact a,.st-tact button{min-height:44px;display:inline-flex;align-items:center;
  justify-content:center;padding:0 12px;border:1px solid var(--rule2);border-radius:2px;
  font:400 15px/1 var(--sans);color:var(--ink);background:transparent;cursor:pointer}
.st-tact a:hover,.st-tact button:hover{border-color:var(--ink3)}
/* ⭐ the GPU readout. It is one horizontal strip at every width — at desktop it
   is pinned into the empty band beside the page title so it never covers the
   panel, and below that it simply sits in the flow, because a floating box on
   a phone hides the thing underneath it. Its left edge is the only colour:
   grey offline or idle-with-no-work, blue while rendering, red at or over
   90 C, which is where this card starts throttling. */
.st-gpu{display:flex;flex-wrap:wrap;align-items:baseline;gap:6px 20px;
  background:var(--bg2);border-top:1px solid var(--rule2);
  border-bottom:1px solid var(--rule2);border-left:var(--railw) solid var(--idle);
  padding:8px 24px}
.st-gmain{display:flex;align-items:baseline;gap:8px;flex:none}
.st-glab{font-size:12px;font-weight:600;letter-spacing:0.10em;text-transform:uppercase;
  color:var(--ink2)}
.st-gtemp{font-family:var(--mono);font-size:20px;font-weight:450;
  font-variant-numeric:tabular-nums;color:var(--ink);line-height:1.1}
.st-gtemp.st-hot{color:var(--err)}
.st-grow{display:flex;align-items:baseline;gap:8px;font-family:var(--mono);font-size:12px;
  color:var(--ink2);font-variant-numeric:tabular-nums}
.st-grow span{font-family:var(--sans);font-size:11px;font-weight:500;letter-spacing:0.08em;
  text-transform:uppercase;color:var(--ink2)}
/* ⭐ st-run / st-ok / st-err, NOT the shared is-run / is-ok / is-err. Those are
   SHARED_CSS's RAIL classes and they set a BACKGROUND; only ".state.is-*" turns
   one into coloured text. A bare is-err on the temperature painted red type on a
   red block - invisible at exactly the moment it matters, 90 C mid-demo. Caught
   by the contrast sweep, not by looking. Same family as the .sub collision. */
.st-gpu.st-run{border-left-color:var(--run)}
.st-gpu.st-ok{border-left-color:var(--ok)}
.st-gpu.st-err{border-left-color:var(--err)}
/* ⭐ THE H3 CONTROL, inside the readout he is already watching. Two states
   and ONE button that does the opposite of whichever is true, plus the restart
   folded away behind More so it cannot be hit by accident. Colour is machine
   state only: blue while the weights are on the card, green when the card is
   clear, grey when there is no reading — and all three are .state words, so
   they inherit the contrast overrides above instead of inventing a colour. */
.st-gh3{display:flex;align-items:baseline;gap:8px;flex:none}
/* .st-mach .st-w is scoped to the machine box, so the strip's state word needs
   its own copy of the 11px caps rule (LOCKED-DESIGN §2's .state size). */
.st-gh3 .st-w{font-family:var(--mono);font-size:11px;font-weight:500;letter-spacing:0.08em;
  text-transform:uppercase}
/* ⚠ pointer-events:auto is the other half of the strip's pointer-events:none
   at desktop widths (see the media query below). Without it these buttons are
   painted and dead. It is scoped to the control cluster and nothing else, so
   the only part of the overlay that swallows a click is the part that IS a
   control. */
.st-gact{display:flex;flex-wrap:wrap;align-items:center;align-self:center;gap:8px;
  pointer-events:auto}
.st-gact button{min-height:44px}
.st-ghint{flex-basis:100%;max-width:560px;font-size:15px;line-height:1.5;color:var(--ink2)}
/* ⚠ MEASURED, not assumed, and both of these came out of a both-theme sweep of
   the strip rather than out of reading the file's existing comment.
   1) --run is fine as a state word ON --bg (4.73:1 light) and that is where the
      machine box uses it — but this strip's ground is --bg2, where the SAME
      token measures 4.36:1 at 11px, under AA. LOADED is the word this whole
      control turns on, so it gets a darker blue HERE only: #0a5c9e = 5.79:1 on
      --bg2, 6.28:1 on --bg, and still unmistakably the running colour. Dark is
      untouched (--run is 8.46:1 on --bg2 there) and no other page changes.
   2) The shared button:disabled grey is --ink3 — 3.11:1 dark, 2.61:1 light. On
      every other button in this file that is fine, because a disabled button
      there says nothing you need to read. This one says "Waiting for the card",
      and it is dim precisely when something is wrong. --ink2 = 7.22:1 dark,
      5.51:1 light; the disabled affordance is still carried by the dimmed
      border (--rule) and cursor:default from the same shared rule. */
html[data-theme="light"] .st-gh3 .state.is-run{color:#0a5c9e}
#stH3Btn:disabled{color:var(--ink2)}
@media (min-width:1000px){
  .st-wrap{grid-template-columns:minmax(0,1.1fr) minmax(0,1fr)}
  .st-col + .st-col{border-top:0;border-left:1px solid var(--rule)}
  /* ⚠ pointer-events:none is load-bearing. Pinned at top 56px / right 24px it
     is 475x40 px of fixed overlay, and scrolling brings the "In the queue" rows
     up into that band at EVERY width from 1000 to 1440 - measured, a real click
     on a row's own "Take out" centre produced no request because
     elementFromPoint returned #stGpu. "Run next" sits in the same band, and it
     is the control he explicitly asked for. Everything in the strip that is
     NOT a control is a span, so the clicks fall through it; the H3 buttons take
     their pointer events back on .st-gact alone, which is the smallest region
     that can possibly eat a click and is the one the press is aimed at. */
  .st-gpu{position:fixed;top:56px;right:24px;z-index:40;padding:8px 14px;gap:6px 16px;
    pointer-events:none;
    border:1px solid var(--rule2);border-left:var(--railw) solid var(--idle)}
}
@media (max-width:640px){
  .st-pad{padding:12px 12px 16px}
  .st-send,.st-sent{padding:16px 12px}
  .st-now{padding:12px 12px}
  .st-gpu{padding:8px 12px}
  .st-empty{padding:16px 12px}
  .st-ta{min-height:180px}
  .st-qrow{grid-template-columns:var(--railw) 40px minmax(0,1fr)}
  .st-qact{grid-column:2/-1;padding:0 12px 10px 12px}
  .st-opts{grid-template-columns:repeat(auto-fit,minmax(130px,1fr))}
  .st-results{grid-template-columns:minmax(0,1fr)}
  /* 16px, or iOS Safari zooms the page in on focus and never zooms back out */
  .st-ta,.st-f input{font-size:16px}
}
`;

const STUDIO_BODY = String.raw`
<div id="stGpu" class="st-gpu" aria-live="off">
  <span class="st-gmain"><span class="st-glab">GPU</span><span class="st-gtemp" id="stGtemp">&#8212;</span></span>
  <span class="st-grow"><span>Load</span><b id="stGutil">&#8212;</b></span>
  <span class="st-grow"><span>VRAM</span><b id="stGmem">&#8212;</b></span>
  <span class="st-grow"><span>Power</span><b id="stGpow">&#8212;</b></span>
  <span class="st-grow"><span>Read</span><b id="stGage">&#8212;</b></span>
  <span class="st-grow"><span>ComfyUI</span><b id="stGcomfy">&#8212;</b></span>
  <span class="st-gh3"><span class="st-glab">H3</span>
    <span class="st-w state is-idle" id="stH3">CHECKING</span></span>
  <span class="st-gact">
    <button type="button" id="stH3Btn" class="btn-lg" disabled>Checking&#8230;</button>
    <button type="button" id="stGmoreBtn" class="btn-lg" aria-expanded="false"
      aria-controls="stGmore">More</button>
    <span id="stGmore" hidden><button type="button" id="stRestart" class="btn-lg">Restart ComfyUI</button></span>
  </span>
  <span class="st-ghint" id="stGnote" hidden></span>
</div>

<div class="st-wrap">
  <section class="st-col">
    <p class="kicker">The prompt</p>
    <div class="st-pad">
      <textarea id="stPrompt" class="st-ta" spellcheck="false"
        placeholder="integrated_multimodal_description: ..."></textarea>
      <div class="st-row">
        <button type="button" id="stTpl" class="btn-lg">Insert the three blocks</button>
        <button type="button" id="stClear" class="btn-lg">Clear</button>
        <span class="st-hint" id="stChars">0 words</span>
      </div>
      <p class="st-hint" id="stFmt"></p>
      <div class="st-note" id="stWarn" hidden></div>
    </div>

    <p class="kicker">Quality</p>
    <div class="st-pad"><div class="st-opts" id="stPresets"></div></div>

    <p class="kicker">Length</p>
    <div class="st-pad">
      <div class="st-opts" id="stDurs"></div>
      <div class="st-note" id="stDurNote" hidden></div>
    </div>

    <p class="kicker">Advanced</p>
    <div class="st-pad">
      <button type="button" id="stAdvBtn" class="btn-lg" aria-expanded="false"
        aria-controls="stAdv">Show advanced</button>
      <div class="st-adv" id="stAdv" hidden>
        <div class="st-f"><label for="stLabel">Name this clip</label>
          <input id="stLabel" type="text" maxlength="48" placeholder="optional">
          <span class="st-hint">Shows in the queue and on the tile.</span></div>
        <div class="st-f"><label for="stSeed">Seed</label>
          <input id="stSeed" type="text" inputmode="numeric" placeholder="blank = random">
          <button type="button" id="stReuse" class="btn-lg">Reuse the last seed</button></div>
        <div class="st-f"><label for="stSteps">Steps</label>
          <input id="stSteps" type="text" inputmode="numeric" placeholder="from the quality preset">
          <span class="st-hint">More steps, more time. 1 to 60.</span></div>
        <div class="st-f"><label for="stW">Width</label>
          <input id="stW" type="text" inputmode="numeric" placeholder="from the quality preset">
          <span class="st-hint">Rounded to a multiple of 32.</span></div>
        <div class="st-f"><label for="stH">Height</label>
          <input id="stH" type="text" inputmode="numeric" placeholder="from the quality preset">
          <span class="st-hint">Rounded to a multiple of 32.</span></div>
      </div>
    </div>

    <div class="st-send">
      <button type="button" id="stSend" class="btn-lg primary">Send to the Beast</button>
      <span class="st-sum" id="stSum"></span>
    </div>
    <div class="st-pad"><div class="st-note st-bad" id="stMsg" hidden role="alert"></div></div>
    <div class="st-sent" id="stSent" hidden aria-live="polite"></div>
  </section>

  <section class="st-col">
    <p class="kicker">The machine</p>
    <div class="st-pad"><div class="st-mach" id="stMach">
      <span class="st-w state is-idle" id="stState">CHECKING</span>
      <span class="st-hint" id="stMachNote">reading the bridge&#8230;</span>
    </div></div>

    <p class="kicker">Now rendering</p>
    <div class="st-now st-off" id="stNow">
      <div class="st-nowname" id="stNowName">&#8212;</div>
      <div class="st-nowmeta" id="stNowMeta"></div>
      <!-- ⚠ DIVs, like the three other .bar call sites in this file. SHARED_CSS's
           ".bar{height:4px}" and ".fill{height:100%;width:0}" declare no display,
           so as <span>s both stayed display:inline - and a non-replaced inline
           element ignores height and, with no content, has no width. Measured
           mid-render: bar 0x0, fill 0x0, while hidden was correctly false and
           the width was correctly 56%. The JS was right; the markup was wrong.
           This is the one moving thing on screen when he says "it's rendering". -->
      <div class="bar" id="stBarWrap" hidden><i class="fill" id="stFill"></i></div>
    </div>

    <p class="kicker">In the queue</p>
    <div class="st-pad"><span class="st-hint" id="stQNote"></span></div>
    <div class="st-q" id="stQueue"></div>
  </section>
</div>

<p class="kicker">Finished clips</p>
<div class="st-pad"><span class="st-hint" id="stRNote">Loading&#8230;</span></div>
<div class="st-results" id="stResults"></div>
`;

const STUDIO_JS = String.raw`
/* Everything the page knows about size, time and wording is injected from the
   SAME constants the enqueue path uses, so the minutes printed beside a preset
   and the minutes the server promises after sending cannot drift apart. */
const PRESETS=__PRESETS__, DURS=__DURS__, TEMPLATE=__TEMPLATE__, BLOCKS=__BLOCKS__,
      ETAK=__ETAK__, PROCMIN=__PROCMIN__, VRAMMB=__VRAMMB__, POLL_MS=5000;
var K=''; try{ K=new URLSearchParams(location.search).get('k')||''; }catch(e){}
function withK(u){ if(!K) return u;
  return u+(u.indexOf('?')<0?'?':'&')+'k='+encodeURIComponent(K); }
const $=function(id){ return document.getElementById(id); };
const esc=function(s){ return String(s==null?'':s).replace(/[&<>"]/g,function(c){
  return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]; }); };
const renderMin=function(w,h,f,s){ return ETAK*w*h*f*s; };
const rnd=function(m){ if(!isFinite(m)||m<=0) return 0;
  return m<10?Math.max(1,Math.round(m*2)/2):Math.round(m); };
const mins=function(m){ const v=rnd(m);
  return v<1?'under a minute':(v+(v===1?' minute':' minutes')); };
const mmss=function(s){ s=Math.max(0,Math.round(s||0)); const m=Math.floor(s/60);
  return m>=60?(Math.floor(m/60)+'h '+(m%60)+'m'):(m+'m '+('0'+(s%60)).slice(-2)+'s'); };
/* "in about under a minute" is what you get from gluing "about" onto mins()
   without asking first. These two are the only way a duration is spoken. */
const inAbout=function(m){ return rnd(m)<1?'in under a minute':('in about '+mins(m)); };
const leftIn=function(m){ return rnd(m)<1?'under a minute left':('about '+mins(m)+' left'); };

/* ── the composer ───────────────────────────────────────────────────────── */
let PRESET=(PRESETS.filter(function(p){return p.recommended;})[0]||PRESETS[0]).id;
let DUR=(DURS.filter(function(d){return d.recommended;})[0]||DURS[0]).seconds;
const DRAFT_KEY='afs_studio_draft', SEED_KEY='afs_studio_seed', MINE_KEY='afs_studio_mine';
function pre(){ return PRESETS.filter(function(p){return p.id===PRESET;})[0]||PRESETS[0]; }
function dur(){ return DURS.filter(function(d){return d.seconds===DUR;})[0]||DURS[0]; }
function overrides(){
  const num=function(v){ const n=parseInt(String(v||'').replace(/[^0-9]/g,''),10);
    return isFinite(n)&&n>0?n:null; };
  return { w:num($('stW').value), h:num($('stH').value), s:num($('stSteps').value) };
}
function shape(){
  const p=pre(), o=overrides();
  /* the same 32-grid rounding the server applies, so the size and the "about N
     minutes" printed beside the send button are the size and the time that
     will actually run rather than the digits that were typed */
  const g=function(v,hi){ return Math.min(hi,Math.max(256,Math.round(v/32)*32)); };
  return { w:o.w?g(o.w,1536):p.width, h:o.h?g(o.h,1792):p.height,
           steps:o.s?Math.min(60,Math.max(1,o.s)):p.steps, frames:dur().frames };
}
function ownMin(){ const s=shape(); return renderMin(s.w,s.h,s.frames,s.steps); }

/* the clips this browser sent, so the queue and the wall can mark them.
   sessionStorage is literally "this session"; the localStorage copy is what
   survives the reload he will inevitably do on stage. */
function mine(){
  let a=null;
  try{ a=JSON.parse(sessionStorage.getItem(MINE_KEY)||'null'); }catch(e){}
  if(!Array.isArray(a)){ try{ a=JSON.parse(localStorage.getItem(MINE_KEY)||'null'); }catch(e){} }
  return Array.isArray(a)?a:[];
}
function addMine(key){
  const a=mine(); a.unshift(key);
  const cut=a.slice(0,60);
  try{ sessionStorage.setItem(MINE_KEY,JSON.stringify(cut)); }catch(e){}
  try{ localStorage.setItem(MINE_KEY,JSON.stringify(cut)); }catch(e){}
}
function isMine(key){ return !!key && mine().indexOf(key)>=0; }

function saveDraft(){
  try{ localStorage.setItem(DRAFT_KEY,JSON.stringify({
    p:$('stPrompt').value.slice(0,40000), preset:PRESET, dur:DUR,
    label:$('stLabel').value, steps:$('stSteps').value,
    w:$('stW').value, h:$('stH').value })); }catch(e){}
}
function loadDraft(){
  try{
    const d=JSON.parse(localStorage.getItem(DRAFT_KEY)||'null');
    if(!d||typeof d!=='object') return;
    if(typeof d.p==='string') $('stPrompt').value=d.p;
    if(PRESETS.some(function(x){return x.id===d.preset;})) PRESET=d.preset;
    if(DURS.some(function(x){return x.seconds===d.dur;})) DUR=d.dur;
    ['label','steps','w','h'].forEach(function(k){
      const el=$({label:'stLabel',steps:'stSteps',w:'stW',h:'stH'}[k]);
      if(typeof d[k]==='string') el.value=d[k]; });
  }catch(e){}
}

function drawPresets(){
  const f=dur().frames;
  $('stPresets').innerHTML=PRESETS.map(function(p){
    const m=rnd(renderMin(p.width,p.height,f,p.steps));
    return '<button type="button" class="st-opt'+(p.id===PRESET?' on':'')+
      '" data-p="'+esc(p.id)+'" aria-pressed="'+(p.id===PRESET?'true':'false')+'">'+
      '<span class="st-on">'+esc(p.label)+'</span>'+
      '<span class="st-om">'+p.width+'x'+p.height+' &#183; '+p.steps+' steps</span>'+
      '<span class="st-om">about '+m+' min</span>'+
      (p.recommended?'<span class="st-or">recommended</span>':'')+'</button>';
  }).join('');
  each($('stPresets').querySelectorAll('.st-opt'),function(b){
    b.onclick=function(){ PRESET=b.dataset.p; drawPresets(); drawDurs(); summary(); saveDraft(); }; });
}
function drawDurs(){
  const s=shape();
  $('stDurs').innerHTML=DURS.map(function(d){
    const m=rnd(renderMin(s.w,s.h,d.frames,s.steps));
    return '<button type="button" class="st-opt'+(d.seconds===DUR?' on':'')+
      '" data-d="'+d.seconds+'" aria-pressed="'+(d.seconds===DUR?'true':'false')+'">'+
      '<span class="st-on">'+d.seconds+' seconds</span>'+
      '<span class="st-om">'+d.frames+' frames &#183; about '+m+' min</span>'+
      (d.recommended?'<span class="st-or">recommended</span>':'')+
      /* ⚠ the 20 s warning is printed on the control itself, always — a
         warning you have to select the option to see is not a warning */
      (d.warn?'<span class="st-ow">beyond trained range</span>':'')+'</button>';
  }).join('');
  each($('stDurs').querySelectorAll('.st-opt'),function(b){
    b.onclick=function(){ DUR=parseInt(b.dataset.d,10); drawPresets(); drawDurs(); summary(); saveDraft(); }; });
  const d=dur(), n=$('stDurNote');
  if(d.warn){ n.innerHTML='<b>Worth knowing</b><br>'+d.seconds+' seconds is '+d.frames+
    ' frames, '+esc(d.warn)+'.'; n.hidden=false; }
  else n.hidden=true;
}
function each(list,fn){ Array.prototype.forEach.call(list,fn); }
function words(){ const t=$('stPrompt').value.trim(); return t?t.split(/\s+/).length:0; }
function checkBlocks(){
  const t=$('stPrompt').value, w=$('stWarn');
  const miss=BLOCKS.filter(function(b){ return t.indexOf(b)<0; });
  if(!t.trim()||!miss.length){ w.hidden=true; return; }
  w.innerHTML='<b>Worth checking</b><br>This prompt has no '+
    miss.map(function(m){ return '<span class="mono">'+esc(m)+':</span>'; }).join(', ')+
    ' block. It will still render &#8212; H3 just reads the three-block form best. '+
    'Press Insert the three blocks for the skeleton.';
  w.hidden=false;
}
function summary(){
  const s=shape();
  $('stSum').textContent=s.w+'x'+s.h+' · '+s.frames+' frames · '+s.steps+
    ' steps · about '+mins(ownMin()+PROCMIN)+' of machine time';
  $('stChars').textContent=words().toLocaleString()+' words';
}
function msg(text,show){
  const m=$('stMsg');
  if(!show){ m.hidden=true; m.textContent=''; return; }
  m.textContent=text; m.hidden=false;
}

/* ── live state ─────────────────────────────────────────────────────────── */
/* ⚠ QSIG starts at 'init', not ''. An empty queue's real signature IS the
   empty string, so a '' initialiser made the first paint of an idle machine
   take the sig===QSIG early exit before it could write "The queue is empty." -
   the section rendered nothing at all, 1px high, on exactly the screen he
   opens before the demo starts. 'init' is a value no real signature can take
   (a real one is either '' or contains ':'), which is what RSIG='empty'
   already does for the results wall. QFORCE is the same trick for "redraw
   whatever happens": '' would have re-created the bug for an emptied queue. */
var QINIT='init', QFORCE='forced';
let STATE=null, POLLING=false, SENT=null, QSIG=QINIT, RSIG='', SSIG='', FAILS=0;

function gpuBox(d){
  const g=d?d.gpu:null, box=$('stGpu');
  box.classList.remove('st-run','st-ok','st-err');
  const fresh=!!g&&typeof g.age_s==='number'&&g.age_s<=90;
  if(!fresh){
    /* a number from ten minutes ago, presented as "now", is worse than no
       number at all — so the whole box goes to no reading, not half of it */
    $('stGtemp').textContent='no reading';
    $('stGtemp').classList.remove('st-hot');
    $('stGutil').textContent='—'; $('stGmem').textContent='—';
    $('stGpow').textContent='—';
    $('stGage').textContent=(g&&typeof g.age_s==='number')?(mmss(g.age_s)+' old'):'—';
    return;
  }
  const hot=(typeof g.temp_c==='number'&&g.temp_c>=90);
  $('stGtemp').textContent=(g.temp_c==null?'—':g.temp_c+'°C');
  $('stGtemp').classList.toggle('st-hot',hot);
  $('stGutil').textContent=(g.util==null?'—':g.util+'%');
  $('stGmem').textContent=(g.mem_used_mb==null?'—':
    (Math.round(g.mem_used_mb/1024)+' / '+Math.round((g.mem_total_mb||0)/1024)+' GB'));
  $('stGpow').textContent=(g.power_w==null?'—':Math.round(g.power_w)+' W');
  $('stGage').textContent=g.age_s+'s ago';
  if(hot) box.classList.add('st-err');
  else if(d.busy) box.classList.add('st-run');
  else if(d.online) box.classList.add('st-ok');
}
/* ── H3 on the card: load / release ────────────────────────── */
/* ⚠⚠ NOTHING HERE REMEMBERS WHETHER H3 IS LOADED. It is read every poll off
   the VRAM the machine reports — over VRAMMB megabytes means the weights are
   resident — because a stored flag is wrong the first time anything happens
   outside this panel: a clip queued by the python script, a crash, a restart by
   hand, a reboot. GPUPEND is only "I asked for this and the card has not said
   so yet". It settles when the reading agrees, or when the job it queued has
   been gone for a whole telemetry cycle, or after twenty minutes — it never
   becomes the answer. */
var GPUPEND=null, GPUMSG='';
function gpuJobAlive(d,id){
  if(!d||!id) return false;
  if(d.current&&d.current.id===id) return true;
  return (d.queue||[]).some(function(q){ return q.id===id; });
}
function h3Box(d){
  const w=$('stH3'), btn=$('stH3Btn'), note=$('stGnote'), cm=$('stGcomfy');
  const g=d?d.gpu:null;
  const fresh=!!g&&typeof g.age_s==='number'&&g.age_s<=90;
  const loaded=(fresh&&typeof g.h3_loaded==='boolean')?g.h3_loaded:null;
  /* the whole class string every time, for the reason machineBox does it: a
     bare is-run/is-ok/is-idle is a RAIL class that paints a background, and
     only "state" beside it makes a coloured word */
  const say=function(word,cls){ w.className='st-w state '+cls; w.textContent=word; };
  /* the last time the machine actually TOUCHED ComfyUI, with its age. A stale
     yes is not a yes, so the age is never dropped. */
  cm.textContent=(g&&typeof g.comfy_ok==='boolean')
    ? ((g.comfy_ok?'answered':'down')+
       (typeof g.comfy_as_of_s==='number'?' '+mmss(g.comfy_as_of_s)+' ago':''))
    : '\u2014';
  if(GPUPEND){
    if(gpuJobAlive(d,GPUPEND.jobId)) GPUPEND.goneAt=0;
    else if(!GPUPEND.goneAt) GPUPEND.goneAt=Date.now();
    if(loaded!==null&&loaded===GPUPEND.want){ GPUPEND=null; GPUMSG=''; }
    else if(GPUPEND.goneAt&&(Date.now()-GPUPEND.goneAt)>90000) GPUPEND=null;
    else if((Date.now()-GPUPEND.at)>1200000) GPUPEND=null;
  }
  let why='';
  if(GPUPEND){
    say('WORKING','is-run');
    btn.disabled=true; btn.textContent=GPUPEND.doing;
  }else if(loaded===null){
    say('NO READING','is-idle');
    btn.disabled=true; btn.textContent='Waiting for the card';
    why=(d&&!d.online)
      ? 'The render machine is not reporting in, so the card cannot be read.'
      : 'No VRAM reading from the card yet.';
  }else if(loaded){
    say('LOADED','is-run');
    btn.textContent='Free the GPU'; btn.dataset.act='release';
    btn.disabled=(g.can_release===false);
    if(g.can_release===false) why=String(g.release_block||'');
  }else{
    say('FREE','is-ok');
    btn.textContent='Load H3'; btn.dataset.act='load'; btn.disabled=false;
  }
  const line=GPUMSG||why;
  if(line){ note.textContent=line; note.hidden=false; }
  else { note.textContent=''; note.hidden=true; }
}
async function gpuAct(btn,action,doing){
  btn.disabled=true; const was=btn.textContent; btn.textContent='\u2026';
  GPUMSG=''; GPUPEND=null; msg('',false);
  try{
    const r=await fetch(withK('/api/studio/gpu'),{method:'POST',
      headers:{'content-type':'application/json'},body:JSON.stringify({action:action})});
    const j=await r.json().catch(function(){ return {}; });
    if(!r.ok||!j.ok) throw new Error(j.error||('HTTP '+r.status));
    /* a restart comes back holding nothing, so it settles on the same reading a
       release does */
    GPUPEND={want:(action==='load'),at:Date.now(),goneAt:0,
             jobId:(j.job_id||j.render_id||0),doing:doing};
    GPUMSG=j.said||'';
    QSIG=QFORCE;                   /* the queue really did change */
    await poll();
  }catch(e){
    GPUMSG=e.message;
  }finally{
    /* restored HERE for the reason act() does it: the POST can succeed and the
       poll behind it still drop, and poll() swallows the first two consecutive
       failures without redrawing anything */
    if(btn.isConnected){ btn.textContent=was; btn.disabled=false; }
    h3Box(STATE);
  }
}
function machineBox(d){
  const st=$('stState'), note=$('stMachNote');
  /* the whole class string, every time: a bare is-run/is-ok/is-err/is-idle is a
     RAIL class that paints a background, and only "state" beside it turns it
     into a coloured word. Writing both together is what makes that impossible
     to get wrong later. */
  const say=function(word,cls,msg){ st.className='st-w state '+cls;
    st.textContent=word; note.textContent=msg; };
  if(!d) return say('NO ANSWER','is-err','the bridge did not answer the last three checks');
  if(!d.online) return say('OFFLINE','is-idle',(d.last_seen_s==null
      ? 'the render machine has never reported in'
      : 'last heard from the render machine '+mmss(d.last_seen_s)+
        ' ago. Anything sent now waits until it is back.'));
  if(d.busy) return say('RENDERING','is-run',(d.host||'the render machine')+
      ' is working · free '+inAbout(d.free_in_min));
  say('IDLE','is-ok',(d.host||'the render machine')+' is online and waiting for work.');
}
function nowBox(d){
  const box=$('stNow'), nm=$('stNowName'), mt=$('stNowMeta'),
        bw=$('stBarWrap'), fl=$('stFill');
  const c=d?d.current:null;
  if(!c){ box.classList.add('st-off');
    nm.textContent=(d&&d.online)?'nothing':'—';
    mt.textContent=(d&&d.online)?'the next clip sent starts straight away':'';
    bw.hidden=true; return; }
  box.classList.remove('st-off');
  nm.textContent=(c.clip||c.label||('job '+c.id));
  const bits=[];
  if(c.phase==='process') bits.push('writing the finished file');
  else if(c.phase==='cool') bits.push('cooling the card');
  else if(c.stage) bits.push(c.stage);
  if(c.step&&c.max_step) bits.push('step '+c.step+' of '+c.max_step);
  bits.push(mmss(c.elapsed_s)+' in');
  if(c.eta_min!=null) bits.push(leftIn(c.eta_min));
  if(c.eta_basis) bits.push(c.eta_basis);
  mt.textContent=bits.join(' · ');
  if(c.percent!=null){ bw.hidden=false;
    fl.style.width=Math.max(0,Math.min(100,c.percent))+'%'; }
  else bw.hidden=true;
}
function qeta(it){
  const meta=[];
  if(it.seconds) meta.push(it.seconds+'s');
  if(it.width) meta.push(it.width+'x'+it.height);
  if(it.steps) meta.push(it.steps+' steps');
  return (meta.length?meta.join(' · ')+' · ':'')+
    (it.start_min<=0?'starts now':'starts '+inAbout(it.start_min))+
    ' · watchable '+inAbout(it.ready_min);
}
function queueBox(d){
  const box=$('stQueue'), note=$('stQNote');
  if(!d){ box.innerHTML='<p class="st-empty">No answer from the bridge.</p>';
    QSIG=QFORCE; note.textContent=''; return; }
  const q=d.queue||[];
  note.textContent=q.length
    ? (d.counts.clips_waiting+' of these '+(d.counts.clips_waiting===1?'is a clip':'are clips')+
       ' · '+d.counts.jobs_queued+' jobs in all · '+d.eta_note)
    : 'Nothing is waiting.';
  /* ⭐ rebuild only when the SHAPE changes. The countdown moves every tick and
     the buttons must not move with it. */
  const sig=q.map(function(x){ return x.id+':'+x.position+':'+(isMine(x.key)?1:0); }).join(',');
  if(sig===QSIG){
    each(box.querySelectorAll('.st-qrow'),function(row,i){
      const e=row.querySelector('.st-qeta'); if(e&&q[i]) e.textContent=qeta(q[i]); });
    return;
  }
  QSIG=sig;
  if(!q.length){ box.innerHTML='<p class="st-empty">The queue is empty'+
    (d.busy?' behind the clip rendering now.':'.')+'</p>'; return; }
  box.innerHTML=q.map(function(it){
    const m=isMine(it.key);
    return '<div class="st-qrow'+(m?' st-mine':'')+'">'+
      '<span class="st-rail"></span>'+
      '<span class="st-qpos">'+it.position+'</span>'+
      '<span class="st-qmid"><span class="st-qname">'+esc(it.name)+
        (m?' · yours':'')+'</span>'+
      '<span class="st-qeta">'+esc(qeta(it))+'</span></span>'+
      '<span class="st-qact">'+
      (it.position>1?'<button type="button" data-bump="'+it.id+'">Run next</button>':'')+
      '<button type="button" data-cancel="'+it.id+'">Take out</button></span></div>';
  }).join('');
  each(box.querySelectorAll('[data-bump]'),function(b){
    b.onclick=function(){ act(b,'/api/studio/bump',parseInt(b.dataset.bump,10)); }; });
  each(box.querySelectorAll('[data-cancel]'),function(b){
    b.onclick=function(){ act(b,'/api/studio/cancel',parseInt(b.dataset.cancel,10)); }; });
}
async function act(btn,path,id){
  btn.disabled=true; const was=btn.textContent; btn.textContent='…';
  msg('',false);
  try{
    const r=await fetch(withK(path),{method:'POST',
      headers:{'content-type':'application/json'},body:JSON.stringify({id:id})});
    const j=await r.json().catch(function(){ return {}; });
    if(!r.ok) throw new Error(j.error||('HTTP '+r.status));
    QSIG=QFORCE;                   /* the order really did change — force a redraw */
    await poll();
  }catch(e){
    msg('That did not work: '+e.message,true);
  }finally{
    /* ⚠ restored HERE, not only in the catch. The POST can succeed and the
       poll behind it still drop - poll() deliberately swallows the first two
       consecutive failures and returns early WITHOUT redrawing ("one dropped
       poll on conference wifi must not blank the screen"), so the row is never
       rebuilt and the button sat disabled on "…", un-pressable and unexplained,
       until the bridge answered again. isConnected because on the good path the
       redraw has already replaced this node. */
    if(btn.isConnected){ btn.textContent=was; btn.disabled=false; }
  }
}
function tile(v){
  const m=isMine(v.key), ok=(v.state==='ready');
  const meta=[v.seconds?v.seconds+'s':null,v.size,v.preset,'seed '+v.seed]
    .filter(function(x){return !!x;}).join(' · ');
  const dl=ok?(withK(v.stream)+(withK(v.stream).indexOf('?')<0?'?':'&')+'dl=1'):'';
  return '<div class="st-tile'+(m?' st-mine':'')+(ok?'':' st-bad')+'">'+
    (ok
      ? '<div class="st-frame" data-src="'+esc(withK(v.stream))+'">'+
        (v.poster?'<img alt="" loading="lazy" src="'+esc(withK(v.poster))+'">'
                 :'<div class="st-noimg">poster on its way</div>')+
        '<button type="button" class="st-play"><span>Play</span></button></div>'
      : '<div class="st-frame"><div class="st-noimg">'+esc(v.state)+'</div></div>')+
    '<div class="st-tname">'+esc(v.label)+(m?' · yours':'')+'</div>'+
    '<div class="st-tmeta">'+esc(meta)+'</div>'+
    '<div class="st-tmeta"><span class="state '+(ok?'is-ok':'is-err')+'">'+esc(v.state)+'</span>'+
      (v.finished_at?' · '+esc(new Date(v.finished_at*1000).toLocaleString()):'')+'</div>'+
    (ok?'<div class="st-tact"><a href="'+esc(dl)+'" download>Download</a></div>':'')+
    '</div>';
}
function resultsBox(d){
  const box=$('stResults'), note=$('stRNote');
  const r=(d&&d.results)||[];
  if(!r.length){
    if(RSIG!=='empty'){ RSIG='empty'; box.innerHTML=''; }
    note.textContent=d
      ? 'Nothing finished yet. A clip appears here on its own the moment it is ready.'
      : 'No answer from the bridge.';
    return;
  }
  note.textContent=r.length+' most recent · newest first · they appear here on their own';
  /* ⭐ never rebuild an unchanged wall: it would tear down a clip mid-play */
  const sig=r.map(function(x){ return x.key+':'+x.state+':'+(isMine(x.key)?1:0); }).join(',');
  if(sig===RSIG) return;
  RSIG=sig;
  box.innerHTML=r.map(tile).join('');
  each(box.querySelectorAll('.st-play'),function(b){
    b.onclick=function(){
      const f=b.parentNode, src=f.dataset.src;
      /* one at a time — a wall of clips all playing at once is unwatchable */
      each(box.querySelectorAll('video'),function(v){ try{ v.pause(); }catch(e){} });
      f.innerHTML='<video controls autoplay playsinline preload="metadata" src="'+
        esc(src)+'"></video>';
    };
  });
}
function sentBox(s){
  const box=$('stSent');
  let head, sub, big1, cap1, big2, cap2;
  if(s.ready){ head=s.label+' is ready to watch.';
    sub='It is the newest tile under Finished clips.';
    big1='—'; cap1='done'; big2='ready'; cap2='to watch'; }
  else if(s.running){ head=s.label+' is rendering now.';
    sub='Watchable '+inAbout(s.eta_ready_min)+'.';
    big1='now'; cap1='on the machine'; big2=rnd(s.eta_ready_min); cap2='minutes to watch'; }
  else { head=s.label+' is on the machine.';
    sub='It runs in the order shown in the queue.';
    big1=s.position; cap1='in the queue'; big2=rnd(s.eta_ready_min); cap2='minutes to watch'; }
  const sig=[head,sub,big1,big2].join('|');
  box.hidden=false;
  if(sig===SSIG) return;
  SSIG=sig;
  box.innerHTML='<h2>'+esc(head)+'</h2><p class="st-hint">'+esc(sub)+'</p>'+
    '<div class="st-sbig">'+
      '<span class="stat"><b>'+esc(big1)+'</b><span class="cap">'+esc(cap1)+'</span></span>'+
      '<span class="stat"><b>'+esc(big2)+'</b><span class="cap">'+esc(cap2)+'</span></span>'+
      '<span class="stat"><b>'+esc(s.seconds)+'s</b><span class="cap">'+esc(s.preset)+'</span></span>'+
      '<span class="stat"><b>'+esc(s.seed)+'</b><span class="cap">seed</span></span>'+
    '</div>'+
    ((s.warnings&&s.warnings.length)
      ? '<p class="st-hint">Sent with a note: '+esc(s.warnings.join(' · '))+'</p>':'')+
    ((!s.ready&&!s.running&&s.position>1)
      ? '<div class="st-tact"><button type="button" id="stBump">Run this next</button></div>':'');
  const b=$('stBump');
  if(b) b.onclick=function(){ act(b,'/api/studio/bump',s.render_id); };
}

async function poll(){
  if(POLLING) return;
  POLLING=true;
  try{
    const r=await fetch(withK('/api/studio/state'),{cache:'no-store'});
    if(!r.ok) throw new Error('HTTP '+r.status);
    STATE=await r.json(); FAILS=0;
  }catch(e){
    FAILS++;
    /* one dropped poll on conference wifi must not blank the screen; three in
       a row is a real problem and is said out loud */
    if(FAILS<3){ POLLING=false; return; }
    STATE=null;
  }
  POLLING=false;
  gpuBox(STATE); h3Box(STATE); machineBox(STATE); nowBox(STATE); queueBox(STATE); resultsBox(STATE);
  if(SENT&&STATE){
    const q=(STATE.queue||[]).filter(function(x){ return x.key===SENT.key; })[0];
    const done=(STATE.results||[]).filter(function(x){ return x.key===SENT.key; })[0];
    if(q) sentBox(Object.assign({},SENT,{position:q.position,eta_ready_min:q.ready_min}));
    else if(STATE.current&&STATE.current.key===SENT.key)
      sentBox(Object.assign({},SENT,{running:true,
        eta_ready_min:(STATE.current.eta_min||0)+PROCMIN}));
    else if(done&&done.state==='ready') sentBox(Object.assign({},SENT,{ready:true}));
    else if(done) sentBox(Object.assign({},SENT,{running:true,eta_ready_min:PROCMIN}));
  }
}

async function send(){
  const btn=$('stSend'), t=$('stPrompt').value.trim();
  msg('',false);
  if(!t){ msg('Write a prompt first.',true); $('stPrompt').focus(); return; }
  btn.disabled=true; const was=btn.textContent; btn.textContent='Sending…';
  const o=overrides();
  try{
    const r=await fetch(withK('/api/studio/render'),{method:'POST',
      headers:{'content-type':'application/json'},
      body:JSON.stringify({ prompt:t, preset:PRESET, seconds:DUR,
        seed:$('stSeed').value.trim(), steps:o.s, width:o.w, height:o.h,
        label:$('stLabel').value.trim() })});
    const j=await r.json().catch(function(){ return {}; });
    if(!r.ok||!j.ok) throw new Error(j.error||('HTTP '+r.status));
    addMine(j.key);
    try{ localStorage.setItem(SEED_KEY,String(j.seed)); }catch(e){}
    SENT=j; SSIG=''; QSIG=QFORCE; sentBox(j);
    if(!j.online) msg('It is queued, but the render machine is not reporting in right now. '+
      'It starts the moment the machine is back.',true);
    $('stSent').scrollIntoView({block:'nearest'});
    await poll();
  }catch(e){
    msg('It did not go: '+e.message,true);
  }
  btn.textContent=was; btn.disabled=false;
}

/* ── wiring ─────────────────────────────────────────────────────────────── */
loadDraft();
$('stFmt').innerHTML='H3 reads three blocks: '+
  BLOCKS.map(function(b){ return '<span class="mono">'+esc(b)+':</span>'; }).join(', ')+
  '. One paragraph each, plain prose, and the clip is vertical.';
$('stTpl').onclick=function(){
  const el=$('stPrompt');
  if(el.value.trim()&&!confirm('Replace what is in the box with the empty three-block skeleton?')) return;
  el.value=TEMPLATE; el.focus();
  try{ const i=TEMPLATE.indexOf('\n'); el.setSelectionRange(i,i); }catch(e){}
  checkBlocks(); summary(); saveDraft();
};
$('stClear').onclick=function(){
  if(!$('stPrompt').value.trim()) return;
  if(!confirm('Clear the prompt?')) return;
  $('stPrompt').value=''; checkBlocks(); summary(); saveDraft();
};
$('stAdvBtn').onclick=function(){
  const open=$('stAdv').hidden;
  $('stAdv').hidden=!open;
  $('stAdvBtn').setAttribute('aria-expanded',open?'true':'false');
  $('stAdvBtn').textContent=open?'Hide advanced':'Show advanced';
};
$('stReuse').onclick=function(){
  let s=''; try{ s=localStorage.getItem(SEED_KEY)||''; }catch(e){}
  if(!s){ $('stSeed').placeholder='no seed used yet on this device'; return; }
  $('stSeed').value=s;
};
$('stPrompt').addEventListener('input',function(){ checkBlocks(); summary(); saveDraft(); });
['stSteps','stW','stH'].forEach(function(id){
  $(id).addEventListener('input',function(){ drawPresets(); drawDurs(); summary(); saveDraft(); }); });
$('stLabel').addEventListener('input',saveDraft);
$('stSend').onclick=send;
/* one button, whichever way round the card currently is. No confirm on it: the
   server refuses a release while a render is running, and the button is dead
   before the press for the same reason, so the only thing a stray press can do
   is queue a 4-minute warm-up or hand back VRAM that is not in use. */
$('stH3Btn').onclick=function(){
  const a=$('stH3Btn').dataset.act;
  if(a!=='load'&&a!=='release') return;
  gpuAct($('stH3Btn'),a,a==='load'?'Loading\u2026':'Freeing\u2026');
};
$('stGmoreBtn').onclick=function(){
  const open=$('stGmore').hidden;
  $('stGmore').hidden=!open;
  $('stGmoreBtn').setAttribute('aria-expanded',open?'true':'false');
  $('stGmoreBtn').textContent=open?'Less':'More';
};
/* folded away AND it asks — restarting ComfyUI is the one control here that
   can cost somebody else's work */
$('stRestart').onclick=function(){
  if(!confirm('Restart ComfyUI on the render machine? Anything it is doing stops, and it takes a minute or two to come back.')) return;
  gpuAct($('stRestart'),'restart','Restarting\u2026');
};
drawPresets(); drawDurs(); checkBlocks(); summary();
poll(); setInterval(poll,POLL_MS);
/* a phone in a pocket stops its timers; catch up the instant it is back
   rather than showing a frozen queue for five seconds */
document.addEventListener('visibilitychange',function(){ if(!document.hidden) poll(); });
`;

const STUDIO_HTML = (function () {
  const fill = (s, ph, val) => {
    if (!s.includes(ph)) throw new Error("STUDIO_HTML: placeholder missing: " + ph);
    return s.split(ph).join(val);
  };
  let js = STUDIO_JS;
  js = fill(js, "__PRESETS__", JSON.stringify(STUDIO_PRESETS));
  js = fill(js, "__DURS__", JSON.stringify(STUDIO_DURATIONS));
  js = fill(js, "__TEMPLATE__", JSON.stringify(STUDIO_TEMPLATE));
  js = fill(js, "__BLOCKS__", JSON.stringify(STUDIO_BLOCKS));
  js = fill(js, "__ETAK__", String(STUDIO_ETA_K));
  js = fill(js, "__PROCMIN__", String(STUDIO_PROCESS_MIN));
  /* the page prints the threshold it judged by, so "LOADED" can always be
     checked against the megabytes beside it */
  js = fill(js, "__VRAMMB__", String(STUDIO_VRAM_LOADED_MB));
  const html = pageShell({
    activeId: "studio",
    headExtra: '<meta name="robots" content="noindex,nofollow"><style>' + STUDIO_CSS + "</style>",
    body: STUDIO_BODY + "<script>" + js + "<\/script>",
  });
  if (/__[A-Z]+__/.test(html)) throw new Error("STUDIO_HTML: unreplaced placeholder in output");
  if (html.indexOf("${") >= 0) throw new Error("STUDIO_HTML: a template interpolation leaked into the page");
  /* The page JS reaches for every one of these by id. A body edit that dropped
     one used to surface as a TypeError inside a click handler; it dies here. */
  for (const id of ["stGpu", "stGtemp", "stGutil", "stGmem", "stGpow", "stGage",
                    "stPrompt", "stTpl", "stClear", "stChars", "stFmt", "stWarn",
                    "stPresets", "stDurs", "stDurNote", "stAdvBtn", "stAdv",
                    "stLabel", "stSeed", "stReuse", "stSteps", "stW", "stH",
                    "stSend", "stSum", "stMsg", "stSent", "stState", "stMachNote",
                    "stNow", "stNowName", "stNowMeta", "stBarWrap", "stFill",
                    "stQNote", "stQueue", "stRNote", "stResults",
                    "stGcomfy", "stH3", "stH3Btn", "stGmoreBtn", "stGmore",
                    "stRestart", "stGnote"]) {
    if (!html.includes('id="' + id + '"')) throw new Error("STUDIO_HTML: missing #" + id);
  }
  /* Every call the page makes has to carry ?k= like the reads do, or an admin
     link opens the page and then 403s on send — the exact bug already recorded
     on the file pages' /api/asset POST. */
  for (const call of ["withK('/api/studio/state')", "withK('/api/studio/render')",
                      "withK('/api/studio/gpu')", "withK(path)"]) {
    if (js.indexOf(call) < 0) throw new Error("STUDIO_HTML: " + call + " is not routed through withK()");
  }
  /* The 20 s option must carry its warning on the control itself. */
  if (js.indexOf("beyond trained range") < 0) {
    throw new Error("STUDIO_HTML: the past-trained-range warning is missing from the duration control");
  }
  /* The queue and the results wall must stay signature-guarded: without it the
     5 s poll moves a button under a finger and kills a playing clip. */
  if (js.indexOf("if(sig===QSIG)") < 0 || js.indexOf("if(sig===RSIG) return;") < 0) {
    throw new Error("STUDIO_HTML: the redraw guards are gone");
  }
  /* ⭐ SHARED_CSS's bare .is-run/.is-ok/.is-err/.is-idle set a BACKGROUND — they
     are the rail classes — and only ".state.is-*" turns one into coloured text.
     A bare is-err on the GPU temperature painted red type on a red block. So:
     this page styles nothing off a bare .is- selector, and never ADDS one to an
     element unless the same write also puts "state" on it. */
  const cssNoComments = STUDIO_CSS.replace(/\/\*[\s\S]*?\*\//g, "");
  /* ".state.is-*" is the one safe form - it is SHARED_CSS's own coloured-TEXT
     rule - so it is stripped before the search. Anything else built on .is- is
     a rail class that paints a background, and is what this gate is for. */
  if (cssNoComments.replace(/\.state\.is-[a-z]+/g, "").indexOf(".is-") >= 0) {
    throw new Error("STUDIO_HTML: a bare .is- rule in STUDIO_CSS — use a page-scoped st- class");
  }
  /* The "now rendering" progress bar. It shipped as two <span>s against shared
     rules that declare no display, so it was 0x0 px on screen while every
     measurement of the JS said it was correct. Both halves are gated: the track
     must be a block-level <div> like the file's three other .bar call sites,
     and the fill must carry its own display, because the `.bar i` rule that
     covers those three is in DASH's stylesheet and not in this page's. */
  if (STUDIO_BODY.indexOf('<div class="bar" id="stBarWrap"') < 0) {
    throw new Error("STUDIO_HTML: the progress track must be a <div class=\"bar\"> - an inline element has no height");
  }
  if (STUDIO_CSS.indexOf("#stFill{display:block}") < 0) {
    throw new Error("STUDIO_HTML: #stFill needs its own display - SHARED_CSS's .fill declares none");
  }
  if (/classList\.(add|toggle)\(['"]is-/.test(js)) {
    throw new Error("STUDIO_HTML: a bare is- state class is added without 'state' beside it");
  }
  for (const m of (STUDIO_BODY.match(/class="[^"]*\bis-[a-z]+/g) || [])) {
    if (m.indexOf("state") < 0) {
      throw new Error("STUDIO_HTML: " + m + ' carries a bare is- class with no "state"');
    }
  }
  /* ⚠⚠ THE H3 BUTTONS LIVE INSIDE A pointer-events:none OVERLAY at every width
     from 1000px up — that rule is load-bearing and stays, because the fixed
     strip sits over the queue rows. The control cluster has to take its pointer
     events back or the buttons are painted and dead on exactly the machine he
     demos from. Proved able to fail by deleting the declaration. */
  if (!/\.st-gact\{[^}]*pointer-events:auto/.test(STUDIO_CSS)) {
    throw new Error("STUDIO_HTML: .st-gact must set pointer-events:auto - the strip is pointer-events:none at desktop widths");
  }
  /* Restarting ComfyUI is the one control here that can cost somebody else's
     work, so it is folded away AND it asks. */
  if (STUDIO_BODY.indexOf('<span id="stGmore" hidden>') < 0) {
    throw new Error("STUDIO_HTML: the restart control must start folded away behind the overflow");
  }
  if (!/stRestart[\s\S]{0,200}confirm\(/.test(js)) {
    throw new Error("STUDIO_HTML: the restart control must ask before it fires");
  }
  /* The H3 state is DERIVED from the card on every poll. A page that read a
     stored flag would be wrong the first time anything happened off-panel. */
  if (js.indexOf("g.h3_loaded") < 0) {
    throw new Error("STUDIO_HTML: the H3 state must be read from the card's own reading");
  }
  return html;
})();
