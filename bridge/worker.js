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
      const job = await env.DB.prepare(
        `SELECT id,label,kind,command,timeout_s FROM jobs
          WHERE status='queued' AND (agent_id IS NULL OR agent_id=?1)
          ORDER BY id LIMIT 1`
      ).bind(id).first();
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
      return json({ ok: true });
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
      const r = await env.DB.prepare(
        `INSERT INTO jobs (agent_id,label,kind,command,status,created_at,timeout_s)
         VALUES (?1,?2,?3,?4,'queued',?5,?6)`
      ).bind(b.agent_id || null, b.label || "", b.kind || "shell", b.command, now(), b.timeout_s || 900).run();
      return json({ ok: true, id: r.meta.last_row_id });
    }

    if (p === "/api/cancel" && request.method === "POST") {
      if (!adminOK(request, env, url)) return json({ error: "forbidden" }, 403);
      const b = await request.json().catch(() => ({}));
      const ids = b.ids || (b.id ? [b.id] : []);
      if (!ids.length) return json({ error: "id or ids required" }, 400);
      let n = 0;
      for (const id of ids) {
        const r = await env.DB.prepare(
          `UPDATE jobs SET status='cancelled' WHERE id=?1 AND status='queued'`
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
                       mtime: mt[x.path.replace(/^videos\//i, "").replace(/\.mp4$/i, ".jpg")] || null }))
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
      return json({ videos, agent_last_seen: now() - row.last_seen, thumb_sweep: sweep });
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
    if (p === "/api/images") {
      if (!(await authed(request, env, url))) return json({ error: "forbidden" }, 403);
      const row = await env.DB.prepare(
        `SELECT inbox_url, last_seen FROM agents WHERE inbox_url IS NOT NULL AND inbox_url != ''
          ORDER BY last_seen DESC LIMIT 1`).first();
      if (!row || !row.inbox_url) return json({ images: [], error: "no inbox url reported yet" });
      // ⚠⚠ THE UPLOADER'S /api/outputs CAPS AT 200 ITEMS SORTED BY SIZE DESCENDING. Measured with
      // 92 videos plus the older project folders in the way, 14 of 31 stills fell below the cutoff
      // and the page silently showed 17 — which looks exactly like "only 17 exist". So the manifest
      // written beside the stills is the authority, and the capped listing is only a fallback.
      let items = [];
      let viaManifest = false;
      try {
        // no cacheTtl: the VA needs the list to be live, and a manifest is a few hundred bytes
        const man = await fetch(row.inbox_url + "/get/stills/_index.json?t=" +
                                encodeURIComponent(env.UPLOAD_TOKEN), { cache: "no-store" });
        if (man.ok) {
          const m = await man.json();
          items = (m.stills || []).map((x) => ({ path: "stills/" + x.name, bytes: x.bytes, mtime: x.mtime }));
          viaManifest = true;
        }
      } catch (e) { /* fall through to the capped listing */ }
      if (!viaManifest) {
        try {
          const r = await fetch(row.inbox_url + "/api/outputs?t=" + encodeURIComponent(env.UPLOAD_TOKEN),
                                { cf: { cacheTtl: 20 } });
          if (!r.ok) {
            const body = (await r.text()).slice(0, 200);
            return json({ images: [], error: `render machine returned ${r.status}: ${body}` });
          }
          items = await r.json();
        } catch (e) { return json({ images: [], error: String(e) }); }
      }
      const images = items
        .filter((x) => /\.jpg$/i.test(x.path) && /^stills\//i.test(x.path) && !/_index/.test(x.path))
        .map((x) => ({ name: x.path.replace(/^stills\//i, ""), bytes: x.bytes, mtime: x.mtime || null }))
        .map((x) => ({ ...x, n: parseInt((x.name.match(/(\d+)\.jpg$/) || [0, 0])[1], 10) }))
        .sort((a, b) => b.n - a.n);
      return json({ images, agent_last_seen: now() - row.last_seen,
                     source: viaManifest ? "manifest" : "capped-listing (may be incomplete)" });
    }

    // 420px preview for the images grid. Same edge-cache shape as /i/, but a fraction of the bytes.
    if (p.startsWith("/is/")) {
      if (!(await authed(request, env, url))) return new Response("forbidden", { status: 403 });
      const name = decodeURIComponent(p.slice(4));
      if (!/^[A-Za-z0-9._-]+\.jpg$/.test(name)) return new Response("bad name", { status: 400 });
      const ver = url.searchParams.get("v") || "";
      const clean = new URL("/is/" + encodeURIComponent(name) + (ver ? "?v=" + ver : ""), url.origin).toString();
      const cache = caches.default;
      const hit = await cache.match(new Request(clean));
      if (hit) return hit;
      const row = await env.DB.prepare(
        `SELECT inbox_url FROM agents WHERE inbox_url IS NOT NULL AND inbox_url != ''
          ORDER BY last_seen DESC LIMIT 1`).first();
      if (!row || !row.inbox_url) return new Response("offline", { status: 503 });
      const origin = await fetch(row.inbox_url + "/get/sthumbs/" + encodeURIComponent(name) +
                                "?t=" + encodeURIComponent(env.UPLOAD_TOKEN));
      // A preview may not exist yet for an image rendered since the last sweep. Serve the FULL
      // file for that one card rather than redirecting — a redirect can still land on a 404 and
      // show a broken tile, and a broken tile reads as "the bridge is down".
      if (!origin.ok) {
        const full = await fetch(row.inbox_url + "/get/stills/" + encodeURIComponent(name) +
                                 "?t=" + encodeURIComponent(env.UPLOAD_TOKEN));
        if (!full.ok) return new Response("not found", { status: 404, headers: { "cache-control": "no-store" } });
        return new Response(full.body, { headers: { "content-type": "image/jpeg",
                                                    "cache-control": "public, max-age=30" } });
      }
      const resp = new Response(origin.body, { headers: { "content-type": "image/jpeg",
        "cache-control": ver ? "public, max-age=31536000, immutable" : "public, max-age=30" } });
      if (ver) ctx.waitUntil(cache.put(new Request(clean), resp.clone()));
      return resp;
    }

    if (p.startsWith("/i/")) {
      if (!(await authed(request, env, url))) return new Response("forbidden", { status: 403 });
      const name = decodeURIComponent(p.slice(3));
      if (!/^[A-Za-z0-9._-]+\.jpg$/.test(name)) return new Response("bad name", { status: 400 });
      // version tag from the manifest: a regenerated file has a different size, so a different key
      const ver = url.searchParams.get("v") || "";
      const clean = new URL("/i/" + encodeURIComponent(name) + (ver ? "?v=" + ver : ""),
                            url.origin).toString();
      const cache = caches.default;
      const wantsDownload = !!url.searchParams.get("dl");
      const asDownload = (r) => {
        if (!wantsDownload) return r;
        const dh = new Headers(r.headers);
        dh.set("content-disposition", `attachment; filename="${name}"`);
        return new Response(r.body, { status: r.status, headers: dh });
      };
      const hit = await cache.match(new Request(clean));
      if (hit) return asDownload(hit);
      const row = await env.DB.prepare(
        `SELECT inbox_url FROM agents WHERE inbox_url IS NOT NULL AND inbox_url != ''
          ORDER BY last_seen DESC LIMIT 1`).first();
      if (!row || !row.inbox_url) return new Response("render machine offline", { status: 503 });
      const origin = await fetch(
        row.inbox_url + "/get/stills/" + encodeURIComponent(name) +
        "?t=" + encodeURIComponent(env.UPLOAD_TOKEN));
      if (!origin.ok) return new Response("not found", { status: origin.status });
      const resp = new Response(origin.body, {
        headers: {
          "content-type": "image/jpeg",
          // Only a versioned URL may be cached hard. Without ?v the content behind this name can
          // change, so it gets a short ttl and stays fresh.
          "cache-control": ver ? "public, max-age=31536000, immutable" : "public, max-age=30",
        },
      });
      if (ver) ctx.waitUntil(cache.put(new Request(clean), resp.clone()));
      return asDownload(resp);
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

    if (p === "/gallery") {
      if (!(await authed(request, env, url))) {
        return new Response(null, { status: 302, headers: {
          location: "/login?next=" + encodeURIComponent(p), "cache-control": "no-store" } });
      }
      return new Response(GALLERY_HTML, {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      });
    }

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

const DASH = String.raw`<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>AI Film Studio — bridge</title>
<link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'><rect width='32' height='32' fill='%2306080A'/><rect x='5' y='9' width='13' height='14' fill='%23D89B4E'/><path d='M20 13l7-3v12l-7-3z' fill='%235EA8C9'/></svg>">
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Big+Shoulders+Display:wght@600;800&family=JetBrains+Mono:wght@400;500;700&family=Instrument+Sans:wght@400;500;600&display=swap" rel="stylesheet">
<style>
:root{
--ink:#EEF2F7;--ink-2:#FFFFFF;--surface:#FFFFFF;--surface-2:#E6ECF3;--line:#CFD9E4;
--bone:#141D28;--bone-dim:#415264;--bone-faint:#68798D;
--sodium:#C2410C;--sodium-hi:#9A3412;--steel:#0B6FA4;--alarm:#B4231D;--ok:#136F36;
--well:#F5F8FB;--wellink:#2A3644;--btnink:#FFFFFF;
--live-bg:linear-gradient(180deg,#FFF6EC,#FFFFFF);--shadow:0 1px 2px rgba(16,32,48,.07),0 4px 14px rgba(16,32,48,.05);
--tint-q:#E7ECF2;--tint-r:#FDEBD2;--tint-d:#DFF1E4;--tint-f:#FBE0DD;
--display:"Big Shoulders Display",Impact,sans-serif;--body:"Instrument Sans",system-ui,sans-serif;--mono:"JetBrains Mono",ui-monospace,monospace}
html[data-theme="dark"]{
--ink:#161C24;--ink-2:#1E2630;--surface:#232C38;--surface-2:#2B3543;--line:#3A4757;
--bone:#EDF1F6;--bone-dim:#AAB7C5;--bone-faint:#8393A5;
--sodium:#F0A94A;--sodium-hi:#FFC97A;--steel:#5FBDEE;--alarm:#F07B62;--ok:#5CC98A;
--well:#111721;--wellink:#AFBCC7;--btnink:#1A1002;
--live-bg:linear-gradient(180deg,#2A2113,#232C38);--shadow:0 1px 2px rgba(0,0,0,.3),0 4px 16px rgba(0,0,0,.22);
--tint-q:#2A3341;--tint-r:#40320F;--tint-d:#17321F;--tint-f:#3A1A14}
*{box-sizing:border-box}
body{margin:0;background:var(--ink);color:var(--bone);font:14px/1.5 var(--body);-webkit-font-smoothing:antialiased}
.wrap{max-width:none;width:100%;margin:0;padding:0 clamp(16px,2.2vw,32px) 90px}
header{padding:26px 0 18px;border-bottom:1px solid var(--line);margin-bottom:26px;display:flex;flex-wrap:wrap;gap:14px;align-items:baseline;justify-content:space-between}
h1{font:800 clamp(30px,5vw,46px)/0.9 var(--display);letter-spacing:.01em;text-transform:uppercase;margin:0}
h1 em{font-style:normal;color:var(--sodium)}
.sub{font:500 11px/1 var(--mono);letter-spacing:.16em;text-transform:uppercase;color:var(--bone-faint)}
h2{font:600 12px/1 var(--mono);letter-spacing:.16em;text-transform:uppercase;color:var(--bone-faint);margin:34px 0 12px;padding-bottom:8px;border-bottom:1px solid var(--line)}
.gate{max-width:430px;margin:14vh auto;padding:26px;background:var(--surface);border:1px solid var(--line)}
input,textarea,select,button{font:400 13px var(--mono);color:var(--bone);background:var(--ink-2);border:1px solid var(--line);padding:9px 11px;border-radius:0}
input,textarea{width:100%}
textarea{min-height:74px;resize:vertical}
button{background:var(--sodium);color:var(--btnink);border:0;font-weight:700;cursor:pointer;letter-spacing:.06em;text-transform:uppercase;padding:10px 16px}
button:hover{background:var(--sodium-hi)}
button.ghost{background:transparent;color:var(--bone-dim);border:1px solid var(--line);font-weight:500;text-transform:none;letter-spacing:0}
button.ghost:hover{color:var(--bone);border-color:var(--bone-faint)}
.livebox{border:1px solid var(--sodium);background:var(--live-bg);box-shadow:var(--shadow);padding:20px 22px;margin-bottom:8px;border-radius:10px}
.livebox.idle{border-color:var(--line);background:var(--surface)}
.live-top{display:flex;align-items:baseline;gap:12px;flex-wrap:wrap}
.dot{width:9px;height:9px;border-radius:50%;background:var(--ok);display:inline-block;animation:pulse 1.4s infinite}
.dot.off{background:var(--bone-faint);animation:none}
@keyframes pulse{0%,100%{opacity:1}50%{opacity:.25}}
.live-what{font:800 clamp(19px,2.6vw,27px)/1.15 var(--display);text-transform:uppercase;letter-spacing:.01em;color:var(--bone)}
.live-sub{font:400 12px/1.55 var(--mono);color:var(--bone-dim);margin-top:8px;word-break:break-all}
.live-sub b{color:var(--sodium-hi)}
.live-sub .k{color:var(--bone-faint);display:inline-block;min-width:82px}
.pbar{height:22px;background:var(--well);border:1px solid var(--line);border-radius:6px;margin-top:14px;overflow:hidden;position:relative}
.pbar i{display:block;height:100%;background:linear-gradient(90deg,var(--sodium),var(--sodium-hi));transition:width .6s ease;position:relative;overflow:hidden}
.pbar i:after{content:'';position:absolute;inset:0;background:repeating-linear-gradient(115deg,rgba(255,255,255,.22) 0 12px,transparent 12px 26px);animation:slide 1.1s linear infinite}
@keyframes slide{to{transform:translateX(26px)}}
.pbar .plabel{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font:700 11.5px var(--mono);color:var(--bone);letter-spacing:.06em;text-shadow:0 1px 0 rgba(255,255,255,.35)}
.pnum{display:flex;justify-content:space-between;font:500 11px var(--mono);color:var(--bone-dim);margin-top:6px}
.pnum b{color:var(--bone)}
.modelhero{margin:0 0 26px;background:var(--surface);border:1px solid var(--line);border-radius:11px;
  box-shadow:var(--shadow);overflow:hidden}
.mh-badge{display:flex;flex-wrap:wrap;align-items:baseline;gap:9px 14px;padding:15px 20px;
  background:linear-gradient(90deg,var(--surface-2),transparent);border-bottom:1px solid var(--line)}
.mh-tag{font:600 10px/1 var(--mono);letter-spacing:.18em;text-transform:uppercase;color:var(--bone-faint)}
.mh-name{font:800 30px/1 var(--display);letter-spacing:.01em;text-transform:uppercase;color:var(--sodium)}
.mh-note{font:400 12px/1.4 var(--body);color:var(--bone-dim)}
.mh-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:1px;background:var(--line)}
.mh-i{background:var(--surface);padding:12px 18px}
.mh-k{font:600 9.5px/1 var(--mono);letter-spacing:.15em;text-transform:uppercase;color:var(--bone-faint)}
.mh-v{font:600 12.5px/1.45 var(--mono);color:var(--bone);margin-top:6px;word-break:break-all}
.mh-v span{color:var(--bone-faint);font-weight:400}
.drawer{margin:34px 0 0;border:1px solid var(--line);background:var(--surface)}
.drawer>summary{cursor:pointer;padding:13px 16px;font:600 12px/1.5 var(--mono);letter-spacing:.14em;text-transform:uppercase;color:var(--bone-dim);list-style:none}
.drawer>summary::-webkit-details-marker{display:none}
.drawer>summary:before{content:"▸ ";color:var(--sodium)}
.drawer[open]>summary:before{content:"▾ "}
.drawer>summary:hover{color:var(--bone)}
.drawer .hint{font:400 11px/1.5 var(--body);letter-spacing:0;text-transform:none;color:var(--bone-faint)}
.drawer .scroll{padding:0 16px 16px}
.pgrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin-top:14px}
.pcell{background:var(--surface-2);border:1px solid var(--line);border-radius:7px;padding:11px 13px}
.pcell .pk{font:500 10px/1 var(--mono);letter-spacing:.12em;text-transform:uppercase;color:var(--bone-faint)}
.pcell .pv{font:700 17px/1.25 var(--mono);color:var(--bone);margin-top:5px;word-break:break-word}
.pcell .pv.sm{font-size:12.5px;font-weight:500;line-height:1.45}
.pcell .pv em{font-style:normal;color:var(--sodium-hi)}
.stepdots{display:flex;gap:3px;margin-top:9px;flex-wrap:wrap}
.stepdots i{width:11px;height:11px;border-radius:2px;background:var(--well);border:1px solid var(--line);display:block}
.stepdots i.on{background:var(--sodium);border-color:var(--sodium)}
.tail{margin-top:14px;background:var(--well);border:1px solid var(--line);padding:11px 13px;max-height:190px;overflow:auto;
 font:400 11.5px/1.6 var(--mono);color:var(--wellink);white-space:pre-wrap;word-break:break-word}
.gpuchips{display:flex;gap:8px;flex-wrap:wrap;margin-top:12px}
.chip{font:500 11px var(--mono);border:1px solid var(--line);border-radius:20px;padding:5px 11px;color:var(--bone-dim);background:var(--ink-2)}
.chip b{color:var(--steel)}
button.ghost[disabled]{opacity:.5;cursor:default}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(168px,1fr));gap:12px}
.card{background:var(--surface);border:1px solid var(--line);border-radius:9px;box-shadow:var(--shadow);padding:15px 16px}
.card .k{font:500 10px/1 var(--mono);letter-spacing:.14em;text-transform:uppercase;color:var(--bone-faint)}
.card .v{font:800 30px/1.05 var(--display);margin-top:9px;color:var(--bone)}
.card .v.small{font:500 15px/1.3 var(--mono)}
.card .n{font:400 11px/1.4 var(--mono);color:var(--bone-faint);margin-top:5px}
table{width:100%;border-collapse:collapse;font:400 12px/1.45 var(--mono)}
th{text-align:left;font-weight:500;font-size:10px;letter-spacing:.13em;text-transform:uppercase;color:var(--bone-faint);padding:8px 10px;border-bottom:1px solid var(--line)}
td{padding:8px 10px;border-bottom:1px solid var(--line);vertical-align:top}
tr:hover td{background:var(--surface)}
.scroll{overflow-x:auto;border:1px solid var(--line);border-radius:9px;background:var(--ink-2)}
.pill{display:inline-block;padding:2px 7px;font:700 10px/1.5 var(--mono);letter-spacing:.08em;text-transform:uppercase}
.queued{background:var(--tint-q);color:var(--bone-dim)}.running{background:var(--tint-r);color:var(--sodium-hi)}
.done{background:var(--tint-d);color:var(--ok)}.failed{background:var(--tint-f);color:var(--alarm)}
.on{color:var(--ok)}.off{color:var(--alarm)}
.bar{height:6px;background:var(--well);border-radius:3px;margin-top:7px;overflow:hidden}
.bar i{display:block;height:100%;background:var(--steel)}
.row{display:flex;gap:9px;flex-wrap:wrap;align-items:center;margin:12px 0}
pre{margin:0;padding:13px;background:var(--well);border:1px solid var(--line);border-radius:8px;overflow:auto;max-height:440px;font:400 12px/1.55 var(--mono);color:var(--wellink);white-space:pre-wrap;word-break:break-word}
a{color:var(--steel)}
.muted{color:var(--bone-faint)}
.err{color:var(--alarm);font:400 12px var(--mono)}
.quick{display:flex;gap:7px;flex-wrap:wrap;margin-bottom:10px}
.quick button{background:transparent;border:1px solid var(--line);color:var(--bone-dim);font:400 11px var(--mono);text-transform:none;letter-spacing:0;padding:6px 10px}
.quick button:hover{color:var(--sodium);border-color:var(--sodium)}
@media(max-width:640px){.card .v{font-size:24px}}
</style></head><body>

<div id="gate" class="gate">
  <div class="sub" style="margin-bottom:12px">AI Film Studio — bridge</div>
  <p class="muted" style="font:400 13px var(--body);margin:0 0 14px">Admin token required.</p>
  <input id="tok" type="password" placeholder="admin token" autocomplete="off">
  <div class="row"><button onclick="unlock()">Open</button><span id="gerr" class="err"></span></div>
</div>

<div class="wrap" id="app" style="display:none">
<header>
  <div>
    <h1>Bridge <em>online</em></h1>
    <div class="sub" id="stamp">—</div>
  </div>
  <div class="row" style="margin:0">
    <button class="ghost" onclick="openGallery()">Gallery</button>
    <button class="ghost" onclick="openImages()">Images</button>
    <button class="ghost" id="themeBtn" onclick="toggleTheme()">Dark</button>
    <button class="ghost" id="refreshBtn" onclick="manualRefresh()">Refresh</button>
    <a class="ghost" href="/logout" style="text-decoration:none;display:inline-block">Sign out</a>
  </div>
</header>

<section class="modelhero">
  <div class="mh-badge"><span class="mh-tag">Generating with</span><span class="mh-name">MiniMax&nbsp;H3</span>
    <span class="mh-note">open weights · video + native stereo audio in one pass</span></div>
  <div class="mh-grid">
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

<h2>Live — what the machine is doing right now</h2>
<div id="livebox" class="livebox idle">
  <div class="live-top"><span class="dot off" id="livedot"></span><span class="live-what" id="livewhat">connecting…</span></div>
  <div class="live-sub" id="livesub"></div>
  <div id="livebar" style="display:none"><div class="pbar"><i id="livefill" style="width:0%"></i><span class="plabel" id="livepct">0%</span></div>
    <div class="pnum"><span id="livedone"></span><span id="liverate"></span><span id="liveeta"></span></div></div>
  <div class="gpuchips" id="livegpu"></div>
  <div class="tail" id="livetail" style="display:none"></div>
</div>

<h2>Machine</h2>
<div class="cards" id="machine"></div>

<h2>Render ledger — measured, not estimated</h2>
<div class="cards" id="rstats"></div>
<div class="scroll" style="margin-top:12px"><table id="rtab"><thead><tr>
<th>#</th><th>Shot</th><th>Model</th><th>Res</th><th>Video s</th><th>GPU s</th><th>s/video-s</th><th>Peak VRAM</th><th>Kept</th></tr></thead><tbody></tbody></table></div>

<h2>Jobs</h2>
<div class="scroll"><table id="jtab"><thead><tr>
<th>#</th><th>Label</th><th>Status</th><th>Exit</th><th>Took</th><th>Command</th><th></th></tr></thead><tbody></tbody></table></div>
<div id="out" style="margin-top:14px"></div>

<details class="drawer">
<summary>Claim ledger <span class="hint">— every performance number we quote, and whether it has actually been measured on this machine yet (vs carried over from someone else's card). Open it when you want to check a figure.</span></summary>
<div class="scroll"><table id="ltab"><thead><tr>
<th>Topic</th><th>Claim</th><th>Value</th><th>Status</th><th>Source</th></tr></thead><tbody></tbody></table></div>
</details>
</div>

<script>
const BUILD='2026-08-04.3';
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

function toggleTheme(){applyTheme((localStorage.getItem('afs_theme')||'light')==='light'?'dark':'light')}
applyTheme(localStorage.getItem('afs_theme')||'light');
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
}

function jobs(j){
  document.querySelector('#jtab tbody').innerHTML=j.jobs.map(x=>{
    const took=(x.finished_at&&x.started_at)?(x.finished_at-x.started_at)+'s':(x.status==='running'?'…':'—');
    return '<tr><td>'+x.id+'</td><td>'+esc(x.label||'')+'</td><td><span class="pill '+x.status+'">'+x.status+'</span></td>'
    +'<td>'+(x.exit_code==null?'—':x.exit_code)+'</td><td>'+took+'</td>'
    +'<td class="muted">'+esc((x.command||'').slice(0,90))+'</td>'
    +'<td>'+(x.status==='done'||x.status==='failed'?'<button class="ghost" onclick="peek('+x.id+')">output</button>':'')+'</td></tr>';
  }).join('')||'<tr><td colspan="7" class="muted">no jobs yet</td></tr>';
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

const GALLERY_HTML = `<!doctype html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>Videos — AI Film Bridge</title>
<style>
 :root{--bg:#0b0d10;--card:#14181d;--card2:#171c22;--line:#232a32;--ink:#e8edf2;--dim:#8b97a6;
       --acc:#5eead4;--sel:#1b3a3a}
 *{box-sizing:border-box}
 body{margin:0;background:var(--bg);color:var(--ink);
      font:14px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
 header{position:sticky;top:0;z-index:20;background:rgba(11,13,16,.94);backdrop-filter:blur(10px);
   border-bottom:1px solid var(--line);padding:11px 18px;display:flex;gap:10px;align-items:center;flex-wrap:wrap}
 h1{font-size:16px;margin:0 14px 0 0;font-weight:650;letter-spacing:-.01em}
 a.btn,button{background:var(--card);color:var(--ink);border:1px solid var(--line);border-radius:7px;
   padding:6px 12px;font-size:13px;text-decoration:none;cursor:pointer;font-family:inherit}
 a.btn:hover,button:hover:not(:disabled){border-color:var(--acc)}
 button:disabled{opacity:.45;cursor:default}
 #meta{color:var(--dim);font-size:12.5px;margin-left:auto}
 #msg{padding:30px 20px;color:var(--dim)}
 .seg{display:inline-flex;border:1px solid var(--line);border-radius:7px;overflow:hidden}
 .seg button{border:0;border-radius:0;padding:6px 11px;background:transparent;color:var(--dim)}
 .seg button.on{background:var(--acc);color:#06231f;font-weight:650}
 .seg button+button{border-left:1px solid var(--line)}
 .srt{display:inline-flex;align-items:center;gap:6px;color:var(--dim);font-size:12.5px}
 .srt select{background:var(--card);color:var(--ink);border:1px solid var(--line);border-radius:7px;
   padding:6px 8px;font-size:13px;font-family:inherit}
 .srt button{padding:6px 9px;min-width:32px}
 .dl{color:var(--dim);font-size:15px;text-decoration:none;line-height:1;padding:2px 4px;border-radius:5px}
 .dl:hover{color:var(--acc);background:#1b2228}
 .card{background:var(--card);border:1px solid var(--line);position:relative;cursor:pointer}
 .card:hover{border-color:#31424e}
 .card.sel{background:var(--sel);border-color:var(--acc)}
 .thumb{position:relative;background:#05070a;overflow:hidden;flex:none}
 .thumb img{width:100%;height:100%;object-fit:cover;display:block}
 .cue{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;
   color:#fff;text-shadow:0 2px 12px rgba(0,0,0,.8);pointer-events:none;opacity:.9}
 .pick{position:absolute;top:6px;left:6px;z-index:3;width:17px;height:17px;accent-color:var(--acc);
   cursor:pointer;opacity:0;transition:opacity .12s}
 .card:hover .pick,.card.sel .pick,body.anysel .pick{opacity:1}
 .name{font-size:12.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
   font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
 body.v-icons #grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));
   gap:14px;padding:18px}
 body.v-icons .card{border-radius:10px;overflow:hidden;display:flex;flex-direction:column}
 body.v-icons .thumb{width:100%;aspect-ratio:9/16}
 body.v-icons .cue{font-size:34px}
 body.v-icons .info{padding:9px 11px 10px;border-top:1px solid var(--line);min-width:0}
 body.v-icons .name{display:block;margin-bottom:3px}
 body.v-icons .sub{display:flex;gap:8px;align-items:center;color:var(--dim);font-size:11px}
 body.v-icons .sub .dl{margin-left:auto}
 body.v-icons .col-size{margin-left:auto}
 body.v-icons .col-date{display:none}
 body.v-icons #head{display:none}
 body.v-list #grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(270px,1fr));
   gap:2px;padding:14px 18px}
 body.v-list .card{border-radius:6px;display:flex;align-items:center;gap:9px;padding:4px 8px;
   border-color:transparent}
 body.v-list .card:hover{border-color:var(--line);background:var(--card2)}
 body.v-list .thumb{width:30px;height:30px;border-radius:4px}
 body.v-list .cue{font-size:12px}
 body.v-list .pick{position:static;opacity:1;flex:none}
 body.v-list .info{min-width:0;flex:1}
 body.v-list .sub{display:none}
 body.v-list #head{display:none}
 /* ONE column definition, shared by the header and every row, so they cannot drift */
 body.v-det{--cols:22px 34px minmax(0,1fr) 168px 62px 92px 108px}
 body.v-det #head{display:grid;position:sticky;top:52px;z-index:10;background:var(--bg);
   grid-template-columns:var(--cols);gap:10px;align-items:center;
   padding:9px 26px;color:var(--dim);font-size:11px;font-weight:600;letter-spacing:.04em;
   text-transform:uppercase;border-bottom:1px solid var(--line)}
 body.v-det #head span{cursor:pointer;user-select:none;display:flex;align-items:center;gap:4px}
 body.v-det #head span.nosort{cursor:default}
 body.v-det #head span:not(.nosort):hover{color:var(--ink)}
 body.v-det #head .arrow{font-size:9px;opacity:0}
 body.v-det #head span.act .arrow{opacity:1}
 body.v-det #head span.act{color:var(--acc)}
 body.v-det #grid{display:block;padding:0 18px 24px}
 body.v-det .card{display:grid;grid-template-columns:var(--cols);gap:10px;
   align-items:center;padding:5px 8px;border:0;border-bottom:1px solid #1a2027;background:transparent}
 body.v-det .card:hover{background:var(--card2)}
 body.v-det .card.sel{background:var(--sel)}
 body.v-det .thumb{width:34px;height:34px;border-radius:4px}
 body.v-det .cue{font-size:13px}
 body.v-det .pick{position:static;opacity:1}
 body.v-det .info{display:contents}
 body.v-det .sub{display:contents}
 body.v-det .col-date,body.v-det .col-type,body.v-det .col-size{
   color:var(--dim);font-size:12px;white-space:nowrap}
 body.v-det .col-size{text-align:right}
 #lb{position:fixed;inset:0;background:rgba(0,0,0,.93);display:none;align-items:center;
   justify-content:center;z-index:60;padding:24px}
 #lb.on{display:flex}
 #lb video,#lb img{max-width:100%;max-height:100%;object-fit:contain;background:#000}
 #lbx{position:absolute;top:14px;right:18px;font-size:26px;color:#fff;cursor:pointer;
   background:none;border:0;padding:6px 10px}
</style></head><body>
<header>
  <h1>Videos</h1>
  <a class="btn" href="/">Bridge</a>
  <a class="btn" href="/images">Images</a>
  <span class="seg"><button data-v="icons" class="on">Large icons</button><button data-v="list">List</button><button data-v="det">Details</button></span>
  <label class="srt">Sort    <select id="sortBy"><option value="date">Date</option><option value="name">Name</option><option value="size">Size</option><option value="type">Type</option></select>    <button id="sortDir" title="Ascending / descending">&#8595;</button>  </label>
  <button id="reload">Reload</button>
  <button id="selAll">Select all</button>
  <button id="dlSel" disabled>Download selected</button>
  <span id="meta"></span>
</header>
<div id="msg">Loading…</div>
<div id="head"><span class="nosort"></span><span class="nosort"></span><span data-s="name">Name<i class="arrow"></i></span><span data-s="date">Date modified<i class="arrow"></i></span><span data-s="type">Type<i class="arrow"></i></span><span class="nosort"></span><span data-s="size" style="justify-content:flex-end">Size<i class="arrow"></i></span></div>
<div id="grid"></div>
<div id="lb"><button id="lbx">&times;</button><div class="slot"></div></div>
<script>
const DL=(n)=>"/v/"+encodeURIComponent(n)+"?dl=1";

const grid=document.getElementById('grid'),msg=document.getElementById('msg'),
      meta=document.getElementById('meta'),lb=document.getElementById('lb');
const kb=(n)=>n>=1048576?(n/1048576).toFixed(1)+' MB':Math.round(n/1024)+' KB';
const when=(t)=>{ if(!t) return '—';
  const d=new Date(t*1000);
  return d.toLocaleDateString(undefined,{day:'2-digit',month:'short',year:'numeric'})
       +' '+d.toLocaleTimeString(undefined,{hour:'2-digit',minute:'2-digit'}); };
function setView(v){
  document.body.classList.remove('v-icons','v-list','v-det');
  document.body.classList.add('v-'+v);
  document.querySelectorAll('.seg button').forEach(b=>b.classList.toggle('on',b.dataset.v===v));
  try{localStorage.setItem('afs_view',v);}catch(e){} }
document.querySelectorAll('.seg button').forEach(b=>b.onclick=()=>setView(b.dataset.v));
setView((()=>{try{return localStorage.getItem('afs_view')||'icons';}catch(e){return 'icons';}})());
let ITEMS=[], SORT={by:'date',dir:-1};
function applySort(){
  const by=SORT.by,d=SORT.dir;
  const key=(x)=> by==='name'?x.name.toLowerCase()
                 : by==='size'?x.bytes
                 : by==='type'?(x.name.split('.').pop()||'')
                 : (x.mtime||0);
  return [...ITEMS].sort((a,b)=>{const A=key(a),B=key(b);
    return (A<B?-1:A>B?1:0)*d || (a.name<b.name?-1:1); });
}
function markHead(){
  document.querySelectorAll('#head span[data-s]').forEach(h=>{
    const on=h.dataset.s===SORT.by;
    h.classList.toggle('act',on);
    h.querySelector('.arrow').textContent = SORT.dir<0?'\u25BC':'\u25B2'; });
  const b=document.getElementById('sortDir'); if(b) b.innerHTML=SORT.dir<0?'&#8595;':'&#8593;';
  const sel=document.getElementById('sortBy'); if(sel) sel.value=SORT.by;
  try{localStorage.setItem('afs_sort',JSON.stringify(SORT));}catch(e){}
}
function setSort(by,dir){
  SORT.by=by; SORT.dir=dir!==undefined?dir:(SORT.by===by?-SORT.dir:-1);
  markHead(); draw();
}
try{const sv=JSON.parse(localStorage.getItem('afs_sort')||'null'); if(sv&&sv.by)SORT=sv;}catch(e){}
const _sb=document.getElementById('sortBy'), _sd=document.getElementById('sortDir');
if(_sb) _sb.onchange=(e)=>setSort(e.target.value,SORT.dir);
if(_sd) _sd.onclick=()=>{SORT.dir=-SORT.dir;markHead();draw();};
document.querySelectorAll('#head span[data-s]').forEach(h=>
  h.onclick=()=>setSort(h.dataset.s, h.dataset.s===SORT.by?-SORT.dir:-1));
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
function card(v,opts){
  const c=document.createElement('div');c.className='card';c.title=v.name;
  const th=document.createElement('div');th.className='thumb';
  const im=document.createElement('img');im.loading='lazy';im.alt='';im.src=opts.thumb(v);
  im.onerror=()=>{im.style.visibility='hidden';};
  const cue=document.createElement('span');cue.className='cue';cue.textContent=opts.cue;
  th.append(im,cue);
  const pk=document.createElement('input');pk.type='checkbox';pk.className='pick';pk.dataset.name=v.name;
  pk.onclick=(e)=>{e.stopPropagation();c.classList.toggle('sel',pk.checked);sync();};
  const info=document.createElement('div');info.className='info';
  const nm=document.createElement('span');nm.className='name';nm.textContent=v.name;
  const sub=document.createElement('div');sub.className='sub';
  const dt=document.createElement('span');dt.className='col-date';dt.textContent=when(v.mtime);
  const ty=document.createElement('span');ty.className='col-type';ty.textContent=opts.type;
  const sz=document.createElement('span');sz.className='col-size';sz.textContent=kb(v.bytes);
  const dl=document.createElement('a');dl.className='dl';dl.textContent='\u2913';
  dl.title='Download '+v.name; dl.setAttribute('aria-label','Download '+v.name);
  dl.href=DL(v.name);dl.setAttribute('download',v.name);
  dl.onclick=(e)=>e.stopPropagation();
  sub.append(dt,ty,dl,sz);info.append(nm,sub);
  c.append(pk,th,info);
  c.onclick=()=>opts.open(v);
  return c; }
function closeLb(){lb.classList.remove('on');lb.querySelector('.slot').innerHTML='';}
lb.onclick=(e)=>{if(e.target===lb||e.target.id==='lbx')closeLb();};
document.addEventListener('keydown',(e)=>{if(e.key==='Escape')closeLb();});
let lastSig="";
async function load(){
  msg.textContent="Loading\u2026";grid.innerHTML="";
  let d;try{d=await (await fetch("/api/gallery",{cache:"no-store"})).json();}
  catch(e){msg.textContent="Could not reach the bridge: "+e;return;}
  const items=d.videos||[];
  if(d.error&&!items.length){msg.textContent=d.error;return;}
  if(!items.length){msg.textContent="Nothing on the render machine yet.";return;}
  msg.textContent="";
  lastSig=items.map(x=>x.name+":"+x.bytes).join("|");
  meta.textContent=items.length+" items \u00b7 agent seen "+(d.agent_last_seen??"?")+"s ago";
  ITEMS=items; markHead(); draw();
}
function draw(){
  grid.innerHTML="";
  for(const v of applySort()) grid.appendChild(card(v,{
    thumb:(x)=>"/t/"+encodeURIComponent(x.name.replace(/\\.mp4$/i,".jpg"))+"?v="+x.bytes, cue:"\u25B6", type:"MP4",
    open:(x)=>{const el=document.createElement("video");el.controls=true;el.autoplay=true;el.src="/v/"+encodeURIComponent(x.name);lb.querySelector(".slot").replaceChildren(el);lb.classList.add("on");}
  }));
  sync();
}
document.getElementById("dlSel").onclick=(e)=>runDownloads(chosen(),e.target,1500);
document.getElementById("reload").onclick=load;
load();
</script></body></html>`;

const IMAGES_HTML = `<!doctype html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>Images — AI Film Bridge</title>
<style>
 :root{--bg:#0b0d10;--card:#14181d;--card2:#171c22;--line:#232a32;--ink:#e8edf2;--dim:#8b97a6;
       --acc:#5eead4;--sel:#1b3a3a}
 *{box-sizing:border-box}
 body{margin:0;background:var(--bg);color:var(--ink);
      font:14px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
 header{position:sticky;top:0;z-index:20;background:rgba(11,13,16,.94);backdrop-filter:blur(10px);
   border-bottom:1px solid var(--line);padding:11px 18px;display:flex;gap:10px;align-items:center;flex-wrap:wrap}
 h1{font-size:16px;margin:0 14px 0 0;font-weight:650;letter-spacing:-.01em}
 a.btn,button{background:var(--card);color:var(--ink);border:1px solid var(--line);border-radius:7px;
   padding:6px 12px;font-size:13px;text-decoration:none;cursor:pointer;font-family:inherit}
 a.btn:hover,button:hover:not(:disabled){border-color:var(--acc)}
 button:disabled{opacity:.45;cursor:default}
 #meta{color:var(--dim);font-size:12.5px;margin-left:auto}
 #msg{padding:30px 20px;color:var(--dim)}
 .seg{display:inline-flex;border:1px solid var(--line);border-radius:7px;overflow:hidden}
 .seg button{border:0;border-radius:0;padding:6px 11px;background:transparent;color:var(--dim)}
 .seg button.on{background:var(--acc);color:#06231f;font-weight:650}
 .seg button+button{border-left:1px solid var(--line)}
 .srt{display:inline-flex;align-items:center;gap:6px;color:var(--dim);font-size:12.5px}
 .srt select{background:var(--card);color:var(--ink);border:1px solid var(--line);border-radius:7px;
   padding:6px 8px;font-size:13px;font-family:inherit}
 .srt button{padding:6px 9px;min-width:32px}
 .dl{color:var(--dim);font-size:15px;text-decoration:none;line-height:1;padding:2px 4px;border-radius:5px}
 .dl:hover{color:var(--acc);background:#1b2228}
 .card{background:var(--card);border:1px solid var(--line);position:relative;cursor:pointer}
 .card:hover{border-color:#31424e}
 .card.sel{background:var(--sel);border-color:var(--acc)}
 .thumb{position:relative;background:#05070a;overflow:hidden;flex:none}
 .thumb img{width:100%;height:100%;object-fit:cover;display:block}
 .cue{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;
   color:#fff;text-shadow:0 2px 12px rgba(0,0,0,.8);pointer-events:none;opacity:.9}
 .pick{position:absolute;top:6px;left:6px;z-index:3;width:17px;height:17px;accent-color:var(--acc);
   cursor:pointer;opacity:0;transition:opacity .12s}
 .card:hover .pick,.card.sel .pick,body.anysel .pick{opacity:1}
 .name{font-size:12.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
   font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
 body.v-icons #grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));
   gap:14px;padding:18px}
 body.v-icons .card{border-radius:10px;overflow:hidden;display:flex;flex-direction:column}
 body.v-icons .thumb{width:100%;aspect-ratio:1/1}
 body.v-icons .cue{font-size:34px}
 body.v-icons .info{padding:9px 11px 10px;border-top:1px solid var(--line);min-width:0}
 body.v-icons .name{display:block;margin-bottom:3px}
 body.v-icons .sub{display:flex;gap:8px;align-items:center;color:var(--dim);font-size:11px}
 body.v-icons .sub .dl{margin-left:auto}
 body.v-icons .col-size{margin-left:auto}
 body.v-icons .col-date{display:none}
 body.v-icons #head{display:none}
 body.v-list #grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(270px,1fr));
   gap:2px;padding:14px 18px}
 body.v-list .card{border-radius:6px;display:flex;align-items:center;gap:9px;padding:4px 8px;
   border-color:transparent}
 body.v-list .card:hover{border-color:var(--line);background:var(--card2)}
 body.v-list .thumb{width:30px;height:30px;border-radius:4px}
 body.v-list .cue{font-size:12px}
 body.v-list .pick{position:static;opacity:1;flex:none}
 body.v-list .info{min-width:0;flex:1}
 body.v-list .sub{display:none}
 body.v-list #head{display:none}
 /* ONE column definition, shared by the header and every row, so they cannot drift */
 body.v-det{--cols:22px 34px minmax(0,1fr) 168px 62px 92px 108px}
 body.v-det #head{display:grid;position:sticky;top:52px;z-index:10;background:var(--bg);
   grid-template-columns:var(--cols);gap:10px;align-items:center;
   padding:9px 26px;color:var(--dim);font-size:11px;font-weight:600;letter-spacing:.04em;
   text-transform:uppercase;border-bottom:1px solid var(--line)}
 body.v-det #head span{cursor:pointer;user-select:none;display:flex;align-items:center;gap:4px}
 body.v-det #head span.nosort{cursor:default}
 body.v-det #head span:not(.nosort):hover{color:var(--ink)}
 body.v-det #head .arrow{font-size:9px;opacity:0}
 body.v-det #head span.act .arrow{opacity:1}
 body.v-det #head span.act{color:var(--acc)}
 body.v-det #grid{display:block;padding:0 18px 24px}
 body.v-det .card{display:grid;grid-template-columns:var(--cols);gap:10px;
   align-items:center;padding:5px 8px;border:0;border-bottom:1px solid #1a2027;background:transparent}
 body.v-det .card:hover{background:var(--card2)}
 body.v-det .card.sel{background:var(--sel)}
 body.v-det .thumb{width:34px;height:34px;border-radius:4px}
 body.v-det .cue{font-size:13px}
 body.v-det .pick{position:static;opacity:1}
 body.v-det .info{display:contents}
 body.v-det .sub{display:contents}
 body.v-det .col-date,body.v-det .col-type,body.v-det .col-size{
   color:var(--dim);font-size:12px;white-space:nowrap}
 body.v-det .col-size{text-align:right}
 #lb{position:fixed;inset:0;background:rgba(0,0,0,.93);display:none;align-items:center;
   justify-content:center;z-index:60;padding:24px}
 #lb.on{display:flex}
 #lb video,#lb img{max-width:100%;max-height:100%;object-fit:contain;background:#000}
 #lbx{position:absolute;top:14px;right:18px;font-size:26px;color:#fff;cursor:pointer;
   background:none;border:0;padding:6px 10px}
</style></head><body>
<header>
  <h1>Images</h1>
  <a class="btn" href="/">Bridge</a>
  <a class="btn" href="/gallery">Videos</a>
  <span class="seg"><button data-v="icons" class="on">Large icons</button><button data-v="list">List</button><button data-v="det">Details</button></span>
  <label class="srt">Sort    <select id="sortBy"><option value="date">Date</option><option value="name">Name</option><option value="size">Size</option><option value="type">Type</option></select>    <button id="sortDir" title="Ascending / descending">&#8595;</button>  </label>
  <button id="reload">Reload</button>
  <button id="selAll">Select all</button>
  <button id="dlSel" disabled>Download selected</button>
  <span id="meta"></span>
</header>
<div id="msg">Loading…</div>
<div id="head"><span class="nosort"></span><span class="nosort"></span><span data-s="name">Name<i class="arrow"></i></span><span data-s="date">Date modified<i class="arrow"></i></span><span data-s="type">Type<i class="arrow"></i></span><span class="nosort"></span><span data-s="size" style="justify-content:flex-end">Size<i class="arrow"></i></span></div>
<div id="grid"></div>
<div id="lb"><button id="lbx">&times;</button><div class="slot"></div></div>
<script>
const DL=(n)=>"/i/"+encodeURIComponent(n)+"?dl=1";

const grid=document.getElementById('grid'),msg=document.getElementById('msg'),
      meta=document.getElementById('meta'),lb=document.getElementById('lb');
const kb=(n)=>n>=1048576?(n/1048576).toFixed(1)+' MB':Math.round(n/1024)+' KB';
const when=(t)=>{ if(!t) return '—';
  const d=new Date(t*1000);
  return d.toLocaleDateString(undefined,{day:'2-digit',month:'short',year:'numeric'})
       +' '+d.toLocaleTimeString(undefined,{hour:'2-digit',minute:'2-digit'}); };
function setView(v){
  document.body.classList.remove('v-icons','v-list','v-det');
  document.body.classList.add('v-'+v);
  document.querySelectorAll('.seg button').forEach(b=>b.classList.toggle('on',b.dataset.v===v));
  try{localStorage.setItem('afs_view',v);}catch(e){} }
document.querySelectorAll('.seg button').forEach(b=>b.onclick=()=>setView(b.dataset.v));
setView((()=>{try{return localStorage.getItem('afs_view')||'icons';}catch(e){return 'icons';}})());
let ITEMS=[], SORT={by:'date',dir:-1};
function applySort(){
  const by=SORT.by,d=SORT.dir;
  const key=(x)=> by==='name'?x.name.toLowerCase()
                 : by==='size'?x.bytes
                 : by==='type'?(x.name.split('.').pop()||'')
                 : (x.mtime||0);
  return [...ITEMS].sort((a,b)=>{const A=key(a),B=key(b);
    return (A<B?-1:A>B?1:0)*d || (a.name<b.name?-1:1); });
}
function markHead(){
  document.querySelectorAll('#head span[data-s]').forEach(h=>{
    const on=h.dataset.s===SORT.by;
    h.classList.toggle('act',on);
    h.querySelector('.arrow').textContent = SORT.dir<0?'\u25BC':'\u25B2'; });
  const b=document.getElementById('sortDir'); if(b) b.innerHTML=SORT.dir<0?'&#8595;':'&#8593;';
  const sel=document.getElementById('sortBy'); if(sel) sel.value=SORT.by;
  try{localStorage.setItem('afs_sort',JSON.stringify(SORT));}catch(e){}
}
function setSort(by,dir){
  SORT.by=by; SORT.dir=dir!==undefined?dir:(SORT.by===by?-SORT.dir:-1);
  markHead(); draw();
}
try{const sv=JSON.parse(localStorage.getItem('afs_sort')||'null'); if(sv&&sv.by)SORT=sv;}catch(e){}
const _sb=document.getElementById('sortBy'), _sd=document.getElementById('sortDir');
if(_sb) _sb.onchange=(e)=>setSort(e.target.value,SORT.dir);
if(_sd) _sd.onclick=()=>{SORT.dir=-SORT.dir;markHead();draw();};
document.querySelectorAll('#head span[data-s]').forEach(h=>
  h.onclick=()=>setSort(h.dataset.s, h.dataset.s===SORT.by?-SORT.dir:-1));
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
function card(v,opts){
  const c=document.createElement('div');c.className='card';c.title=v.name;
  const th=document.createElement('div');th.className='thumb';
  const im=document.createElement('img');im.loading='lazy';im.alt='';im.src=opts.thumb(v);
  im.onerror=()=>{im.style.visibility='hidden';};
  const cue=document.createElement('span');cue.className='cue';cue.textContent=opts.cue;
  th.append(im,cue);
  const pk=document.createElement('input');pk.type='checkbox';pk.className='pick';pk.dataset.name=v.name;
  pk.onclick=(e)=>{e.stopPropagation();c.classList.toggle('sel',pk.checked);sync();};
  const info=document.createElement('div');info.className='info';
  const nm=document.createElement('span');nm.className='name';nm.textContent=v.name;
  const sub=document.createElement('div');sub.className='sub';
  const dt=document.createElement('span');dt.className='col-date';dt.textContent=when(v.mtime);
  const ty=document.createElement('span');ty.className='col-type';ty.textContent=opts.type;
  const sz=document.createElement('span');sz.className='col-size';sz.textContent=kb(v.bytes);
  const dl=document.createElement('a');dl.className='dl';dl.textContent='\u2913';
  dl.title='Download '+v.name; dl.setAttribute('aria-label','Download '+v.name);
  dl.href=DL(v.name);dl.setAttribute('download',v.name);
  dl.onclick=(e)=>e.stopPropagation();
  sub.append(dt,ty,dl,sz);info.append(nm,sub);
  c.append(pk,th,info);
  c.onclick=()=>opts.open(v);
  return c; }
function closeLb(){lb.classList.remove('on');lb.querySelector('.slot').innerHTML='';}
lb.onclick=(e)=>{if(e.target===lb||e.target.id==='lbx')closeLb();};
document.addEventListener('keydown',(e)=>{if(e.key==='Escape')closeLb();});
let lastSig="";
async function load(){
  msg.textContent="Loading\u2026";grid.innerHTML="";
  let d;try{d=await (await fetch("/api/images",{cache:"no-store"})).json();}
  catch(e){msg.textContent="Could not reach the bridge: "+e;return;}
  const items=d.images||[];
  if(d.error&&!items.length){msg.textContent=d.error;return;}
  if(!items.length){msg.textContent="Nothing on the render machine yet.";return;}
  msg.textContent="";
  lastSig=items.map(x=>x.name+":"+x.bytes).join("|");
  meta.textContent=items.length+" items \u00b7 agent seen "+(d.agent_last_seen??"?")+"s ago";
  ITEMS=items; markHead(); draw();
}
function draw(){
  grid.innerHTML="";
  for(const v of applySort()) grid.appendChild(card(v,{
    thumb:(x)=>"/is/"+encodeURIComponent(x.name)+"?v="+x.bytes, cue:"", type:"JPG",
    open:(x)=>{const el=document.createElement("img");el.src="/i/"+encodeURIComponent(x.name)+"?v="+x.bytes;lb.querySelector(".slot").replaceChildren(el);lb.classList.add("on");}
  }));
  sync();
}
document.getElementById("dlSel").onclick=(e)=>runDownloads(chosen(),e.target,700);
setInterval(async()=>{if(document.hidden)return;
  try{const d=await (await fetch("/api/images",{cache:"no-store"})).json();
    const sig=(d.images||[]).map(x=>x.name+":"+x.bytes).join("|");
    if(sig&&sig!==lastSig)load();}catch(e){}
},20000);
document.getElementById("reload").onclick=load;
load();
</script></body></html>`;

const LOGIN_HTML = `<!doctype html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>Sign in — AI Film Bridge</title>
<style>
 :root{--bg:#0b0d10;--card:#14181d;--line:#232a32;--ink:#e8edf2;--dim:#8b97a6;--acc:#5eead4}
 *{box-sizing:border-box}
 body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
   background:radial-gradient(1200px 600px at 50% -10%,#16203a 0%,var(--bg) 60%);
   color:var(--ink);font:15px/1.5 ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
 .box{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:34px 30px;
   width:min(400px,92vw);box-shadow:0 24px 60px rgba(0,0,0,.5)}
 h1{margin:0 0 4px;font-size:20px;letter-spacing:-.02em}
 .sub{color:var(--dim);font-size:13px;margin:0 0 22px}
 label{display:block;font-size:12px;color:var(--dim);margin:0 0 7px}
 input{width:100%;background:#0e1216;border:1px solid var(--line);border-radius:10px;
   padding:12px 13px;color:var(--ink);font-size:15px}
 input:focus{outline:none;border-color:var(--acc)}
 button{width:100%;margin-top:16px;background:var(--acc);color:#06231f;border:0;border-radius:10px;
   padding:12px;font-size:15px;font-weight:650;cursor:pointer}
 button:hover{filter:brightness(1.08)}
 .err{color:#fca5a5;font-size:13px;margin:14px 0 0}
 .note{color:var(--dim);font-size:11.5px;margin:18px 0 0;line-height:1.5}
</style></head><body>
<form class="box" method="POST" action="/login">
  <h1>AI Film Bridge</h1>
  <p class="sub">Sign in to reach the videos and images.</p>
  <label for="pw">Access key</label>
  <input id="pw" name="password" type="password" autocomplete="current-password" autofocus required>
  <input type="hidden" name="next" id="next" value="/">
  <button type="submit">Sign in</button>
  <!--ERR-->
  <p class="note">Stays signed in on this device for 14 days. The key is never put in the address
  bar and is never readable by the page itself.</p>
</form>
<script>
  // carry the page the user was actually trying to reach through the login
  const q = new URLSearchParams(location.search).get('next');
  if (q && q.startsWith('/') && !q.startsWith('//')) document.getElementById('next').value = q;
</script>
</body></html>`;
