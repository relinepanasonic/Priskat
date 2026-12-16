/**
 * Weekly sync of Mass schedules (Jadwal Misa) from jadwalmisa.id straight into Supabase.
 * Run by .github/workflows/sync-mass-churches.yml; can also be run by hand:
 *
 *   SUPABASE_URL=https://xxxx.supabase.co SUPABASE_SERVICE_ROLE_KEY=... node scripts/sync_mass_churches.js
 *
 * Upserts by church id (new churches are added, changed times/addresses are updated). It never deletes rows,
 * and it refuses to write anything if the scrape looks incomplete, so a bad run cannot damage existing data.
 */
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
const BASE = "https://jadwalmisa.id";
const SLEEP_MS = 300;
const BATCH = 100;

const SUPABASE_URL = (process.env.SUPABASE_URL || "").replace(/\/$/, "");
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
if (!SUPABASE_URL || !KEY) {
  console.error("Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY");
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(url, asJson = false) {
  const res = await fetch(url, { headers: { "User-Agent": UA } });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return asJson ? res.json() : res.text();
}

async function getBuildId() {
  const html = await get(BASE + "/");
  const m = html.match(/"buildId":"([^"]+)"/);
  if (!m) throw new Error("Could not read buildId from homepage");
  return m[1];
}

async function getRegencyPairs() {
  const xml = await get(BASE + "/gereja-sitemap.xml");
  const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
  const pairs = new Set();
  for (const loc of locs) {
    const parts = loc.replace(BASE + "/cari/", "").split("/");
    if (parts.length >= 3) pairs.add(parts[0] + "/" + parts[1]);
  }
  return [...pairs].sort();
}

function normalizeChurch(c, syncedAt) {
  const province_slug = c.province?.slug || null;
  const regency_slug = c.regency?.slug || null;
  return {
    id: c.id,
    name: c.name,
    slug: c.slug,
    address: c.address || null,
    maps_url: c.maps_url || null,
    image_url: c.image?.file ? `${BASE}/api/file?name=${encodeURIComponent(c.image.file)}` : null,
    time_zone: c.timeZone || null,
    province_slug,
    province_name: c.provinceName || c.province?.name || null,
    regency_slug,
    regency_name: c.regencyName || c.regency?.name || null,
    schedules: (c.schedules || []).map((s) => ({
      title: (s.title || "").trim(),
      times: (s.time || []).map((t) => (t.start || "").trim()).filter(Boolean),
      is_special: !!s.is_special,
    })),
    special_schedules: (c.specialSchedules || []).map((s) => ({
      title: (s.title || "").trim(),
      date: s.date || null,
      times: (s.time || []).map((t) => (t.start || "").trim()).filter(Boolean),
    })),
    source_url: province_slug && regency_slug ? `${BASE}/cari/${province_slug}/${regency_slug}/${c.slug}` : null,
    synced_at: syncedAt,
  };
}

const sb = (path, init = {}) =>
  fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: { apikey: KEY, Authorization: `Bearer ${KEY}`, "Content-Type": "application/json", ...(init.headers || {}) },
  });

async function existingCount() {
  const res = await sb("mass_churches?select=id", { method: "HEAD", headers: { Prefer: "count=exact" } });
  const m = (res.headers.get("content-range") || "").match(/\/(\d+)$/);
  if (!res.ok || !m) throw new Error(`Could not read current church count (HTTP ${res.status})`);
  return Number(m[1]);
}

async function upsert(rows) {
  const res = await sb("mass_churches?on_conflict=id", {
    method: "POST",
    headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify(rows),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
}

async function main() {
  const before = await existingCount();
  console.log("churches in database:", before);

  const syncedAt = new Date().toISOString();
  const buildId = await getBuildId();
  const pairs = await getRegencyPairs();
  console.log("regency pages to fetch:", pairs.length);

  const byId = new Map();
  let failedPages = 0;
  for (let i = 0; i < pairs.length; i++) {
    try {
      const json = await get(`${BASE}/_next/data/${buildId}/cari/${pairs[i]}.json`, true);
      for (const c of json?.pageProps?.data || []) {
        if (c && c.id != null && c.slug && !byId.has(c.id)) byId.set(c.id, normalizeChurch(c, syncedAt));
      }
    } catch (e) {
      failedPages++;
      console.warn("  !", pairs[i], e.message);
    }
    if ((i + 1) % 50 === 0 || i + 1 === pairs.length) console.log(`  ${i + 1}/${pairs.length} — ${byId.size} churches`);
    await sleep(SLEEP_MS);
  }

  const rows = [...byId.values()].filter(
    (r) => r.name && r.province_slug && r.province_name && r.regency_slug && r.regency_name
  );
  console.log(`scraped ${rows.length} valid churches, ${failedPages} failed pages`);

  if (before > 0 && rows.length < before * 0.8) {
    console.error(`Refusing to write: scraped ${rows.length} but the database already has ${before}. The site may have changed.`);
    process.exit(1);
  }

  let written = 0;
  let failed = 0;
  for (let i = 0; i < rows.length; i += BATCH) {
    const chunk = rows.slice(i, i + BATCH);
    try {
      await upsert(chunk);
      written += chunk.length;
    } catch (e) {
      console.warn("  batch failed, retrying row by row:", e.message);
      for (const r of chunk) {
        try {
          await upsert([r]);
          written++;
        } catch (e2) {
          failed++;
          console.warn("   x", r.id, r.name, e2.message);
        }
      }
    }
  }

  const after = await existingCount();
  console.log(`written ${written}, failed ${failed}; churches in database now ${after} (was ${before}, +${after - before} new)`);
  if (failed > rows.length * 0.05) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
