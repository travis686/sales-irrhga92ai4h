// MV Dashboard PIN + data gate. PIN is hashed here (PBKDF2-SHA256) and only the
// salted hash is stored. The PIN is never logged. Session tokens are HMAC-signed
// in Postgres and last 30 days. verify_jwt is off; this function does its own auth.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient, type SupabaseClient } from "jsr:@supabase/supabase-js@2";

const ITERATIONS = 210_000;
const PIN_RE = /^\d{4,8}$/;
// Average daily operating cost across all three sites (an average, not actual expenses).
const AVG_DAILY_COST = 10191.80;
const UNIT_HOLDERS: Record<string, number> = { Kris: 0.75, Ziad: 0.25 };
const APP_VERSION = "mv-dashboard-v9";
const cents = (n: number) => Math.round(n * 100) / 100;

type PaceCurve = { by_dow?: { dow: number; hour_share: number[] }[] };

function torontoClock(d = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Toronto",
    weekday: "short",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
    hourCycle: "h23",
  }).formatToParts(d);
  const n = (t: string) => Number(parts.find((p) => p.type === t)?.value || 0);
  const wd = parts.find((p) => p.type === "weekday")?.value || "";
  const dowMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return { dow: dowMap[wd], hour: n("hour"), minute: n("minute"), second: n("second") };
}

function typicalShareByMinute(pace: PaceCurve | null | undefined, d = new Date()): number | null {
  if (!pace || !Array.isArray(pace.by_dow)) return null;
  const c = torontoClock(d);
  const row = pace.by_dow.find((x) => Number(x.dow) === c.dow);
  const shares = row && row.hour_share;
  if (!shares || shares.length !== 24 || c.dow == null) return null;
  let cum = 0;
  for (let i = 0; i < c.hour; i++) cum += Number(shares[i]) || 0;
  const within = (c.minute * 60 + c.second) / 3600;
  return Math.min(1, Math.max(0, cum + within * (Number(shares[c.hour]) || 0)));
}

function costPerLitre(fuelCost: any[], site: string, grade: string): number | null {
  const rows = (fuelCost || []).filter((r) => r.site === site && r.grade === grade && Number(r.litres) > 0 && Number(r.cost) > 0);
  return rows.length ? Number(rows[0].cost) / Number(rows[0].litres) : null;
}

function liveGrossProfit(today: string, sites: any[], grades: any[], fuelCost: any[]): number {
  let total = 0;
  for (const code of ["MV", "Ban", "FCG"]) {
    const r = (sites || []).find((x) => x.site === code);
    if (!r || r.business_date !== today) continue;
    let fuelGp = 0;
    for (const g of (grades || []).filter((x) => x.site === code)) {
      const amt = Number(g.amount) || 0, lit = Number(g.litres) || 0, cost = Number(g.cost) || 0, zc = Number(g.zero_cost_sales) || 0;
      if (cost > 0 && zc < 0.005) fuelGp += amt - cost;
      else {
        const c = costPerLitre(fuelCost, code, g.grade);
        if (c != null) fuelGp += amt - c * lit;
      }
    }
    const instoreGp = code === "FCG" ? 0 : (Number(r.instore_gp) || 0);
    total += fuelGp + instoreGp;
  }
  return total;
}

function finishRunRate(priorDays: number, priorStart: string | null, priorEnd: string | null, priorGp: number, todayGp: number, todayShare: number, asOf: string) {
  const n = priorDays;
  if (n < 1 && todayShare <= 0) return null;
  const priorCosts = AVG_DAILY_COST * n;
  const priorNet = priorGp - priorCosts;
  const todayCost = AVG_DAILY_COST * todayShare;
  const todayNet = todayGp - todayCost;
  const denom = n + todayShare;
  const windowNet = priorNet + todayNet;
  const mrr = denom > 0.001 ? cents((windowNet / denom) * 30) : cents(windowNet);
  const arr = cents(mrr * 12);
  return {
    mrr,
    arr,
    kris_mrr: cents(mrr * UNIT_HOLDERS.Kris),
    ziad_mrr: cents(mrr * UNIT_HOLDERS.Ziad),
    kris_arr: cents(arr * UNIT_HOLDERS.Kris),
    ziad_arr: cents(arr * UNIT_HOLDERS.Ziad),
    prior_days: n,
    prior_start: priorStart,
    prior_end: priorEnd,
    prior_gp: cents(priorGp),
    prior_costs: cents(priorCosts),
    prior_net: cents(priorNet),
    today_gp: cents(todayGp),
    today_share: Math.round(todayShare * 1e8) / 1e8,
    today_cost: cents(todayCost),
    today_net: cents(todayNet),
    window_days: Math.round(denom * 1e6) / 1e6,
    window_net: cents(windowNet),
    includes_today: true,
    method: "rolling_29_plus_today_paced",
    arr_method: "mrr_times_12",
    as_of: asOf,
  };
}

// Fresh on every call — no cache. 29 complete days + today live GP and paced cost, scaled to a 30-day month.
async function computeRunRate(
  sb: SupabaseClient,
  ctx?: { today?: string; site?: any[]; grade?: any[]; fuelCost?: any[]; pace?: PaceCurve | null },
): Promise<Record<string, unknown> | null> {
  const today = ctx?.today || torontoToday();
  const yesterday = addDays(today, -1);
  const lookbackStart = addDays(yesterday, -89);
  const { data, error } = await sb
    .from("sales_app_day")
    .select("date,fuel_gp,instore_gp")
    .lte("date", yesterday)
    .gte("date", lookbackStart);
  if (error || !data) return null;
  const byDate = new Map<string, number>();
  for (const r of data as { date: string; fuel_gp: number | null; instore_gp: number | null }[]) {
    const gp = (Number(r.fuel_gp) || 0) + (Number(r.instore_gp) || 0);
    byDate.set(r.date, (byDate.get(r.date) || 0) + gp);
  }
  // Most recent 29 complete days through yesterday (or fewer if history is short).
  const windowStart = addDays(yesterday, -28);
  const inWindow = [...byDate.keys()].filter((d) => d >= windowStart && d <= yesterday).sort();
  const n = inWindow.length;
  const priorGp = inWindow.reduce((t, d) => t + (byDate.get(d) || 0), 0);
  const priorStart = inWindow[0] || null;
  const priorEnd = inWindow[inWindow.length - 1] || null;

  let site = ctx?.site, grade = ctx?.grade, fuelCost = ctx?.fuelCost, pace = ctx?.pace ?? null;
  if (!site || !grade || !fuelCost || !pace) {
    const fuelFrom = addDays(today, -10);
    const [siteRes, gradeRes, fuelRes, paceRes] = await Promise.all([
      site ? { data: site } : sb.from("sales_live_site").select("*"),
      grade ? { data: grade } : sb.from("sales_live_fuel_grade").select("*"),
      fuelCost ? { data: fuelCost } : sb.from("sales_app_fuel_day").select("date,site,grade,litres,cost").gte("date", fuelFrom).order("date", { ascending: false }),
      pace ? { data: pace, error: null } : sb.rpc("sales_dash_pace_curve"),
    ]);
    site = site || siteRes.data || [];
    grade = grade || gradeRes.data || [];
    fuelCost = fuelCost || fuelRes.data || [];
    pace = pace || ((paceRes as any).error ? null : (paceRes as any).data);
  }
  const todayGp = liveGrossProfit(today, site, grade, fuelCost);
  const todayShare = typicalShareByMinute(pace) ?? 0;
  const asOf = new Date().toISOString();
  return finishRunRate(n, priorStart, priorEnd, priorGp, todayGp, todayShare, asOf);
}

// Projected MRR/ARR: rest of today plus the next 29 days, scaled to a 30-day month.
// Weekday GP is the average of up to 8 well-costed same weekdays in the last 12 weeks
// (fuel known sales at least 80%, so missing fuel costs do not pull the forecast down),
// then nudged by last-4-weeks vs prior-4-weeks average daily GP, capped at ±15%.
// Rest of today uses today's live GP extended by the typical remaining weekday share
// (or the weekday forecast if it is too early to extrapolate). ARR is projected MRR × 12
// until there is a full year of history for seasonality.
const PROJ_COVERAGE_MIN = 0.80;
const PROJ_WEEKDAY_WEEKS = 12;
const PROJ_WEEKDAY_SAMPLES = 8;
const PROJ_TREND_DAYS = 28;
const PROJ_TREND_CAP = 0.15;
const PROJ_TREND_MIN_DAYS = 14;
const PROJ_TOO_EARLY = 0.05;
const PROJ_ARR_YEAR_DAYS = 360;

function isoDow(iso: string): number {
  return new Date(iso + "T12:00:00Z").getUTCDay();
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

function finishProjection(
  today: string,
  todayGp: number,
  todayShare: number,
  weekdayAvg: number[],
  weekdayN: number[],
  weekdayFrom: (string | null)[],
  weekdayTo: (string | null)[],
  trendRaw: number | null,
  trendFactor: number,
  trendLast4: number | null,
  trendPrior4: number | null,
  trendNLast: number,
  trendNPrior: number,
  historyStart: string | null,
  historyEnd: string | null,
  historyDays: number,
  asOf: string,
) {
  const weekdayForecast = weekdayAvg.map((g) => (g != null && isFinite(g) ? cents(g * trendFactor) : 0));
  const remainingShare = clamp(1 - todayShare, 0, 1);
  const tooEarly = todayShare < PROJ_TOO_EARLY;
  const todayDow = isoDow(today);
  const remainingGp = (!tooEarly && todayShare > 0.001)
    ? todayGp * remainingShare / todayShare
    : (weekdayForecast[todayDow] || 0) * remainingShare;
  const remainingCost = AVG_DAILY_COST * remainingShare;
  const remainingNet = remainingGp - remainingCost;
  let next29Gp = 0;
  let next29Start: string | null = null;
  let next29End: string | null = null;
  for (let i = 1; i <= 29; i++) {
    const d = addDays(today, i);
    if (!next29Start) next29Start = d;
    next29End = d;
    next29Gp += weekdayForecast[isoDow(d)] || 0;
  }
  const next29Cost = AVG_DAILY_COST * 29;
  const next29Net = next29Gp - next29Cost;
  const windowDays = remainingShare + 29;
  const windowGp = remainingGp + next29Gp;
  const windowCost = remainingCost + next29Cost;
  const windowNet = remainingNet + next29Net;
  const mrr = windowDays > 0.001 ? cents((windowNet / windowDays) * 30) : cents(windowNet);
  const arrMethod = historyDays >= PROJ_ARR_YEAR_DAYS ? "twelve_month_forward" : "projected_mrr_times_12";
  const arr = cents(mrr * 12);
  return {
    projected_mrr: mrr,
    projected_arr: arr,
    kris_projected_mrr: cents(mrr * UNIT_HOLDERS.Kris),
    ziad_projected_mrr: cents(mrr * UNIT_HOLDERS.Ziad),
    kris_projected_arr: cents(arr * UNIT_HOLDERS.Kris),
    ziad_projected_arr: cents(arr * UNIT_HOLDERS.Ziad),
    trend_factor: Math.round(trendFactor * 1e6) / 1e6,
    trend_raw: trendRaw != null ? Math.round(trendRaw * 1e6) / 1e6 : null,
    trend_cap: PROJ_TREND_CAP,
    trend_last4_avg: trendLast4 != null ? cents(trendLast4) : null,
    trend_prior4_avg: trendPrior4 != null ? cents(trendPrior4) : null,
    trend_n_last: trendNLast,
    trend_n_prior: trendNPrior,
    weekday_avg_gp: weekdayAvg.map((g) => cents(g)),
    weekday_forecast_gp: weekdayForecast,
    weekday_n: weekdayN,
    weekday_from: weekdayFrom,
    weekday_to: weekdayTo,
    coverage_min: PROJ_COVERAGE_MIN,
    weekday_weeks: PROJ_WEEKDAY_WEEKS,
    weekday_samples: PROJ_WEEKDAY_SAMPLES,
    next_29_start: next29Start,
    next_29_end: next29End,
    next_29_gp: cents(next29Gp),
    next_29_cost: cents(next29Cost),
    next_29_net: cents(next29Net),
    remaining_share: Math.round(remainingShare * 1e8) / 1e8,
    remaining_gp: cents(remainingGp),
    remaining_cost: cents(remainingCost),
    remaining_net: cents(remainingNet),
    today_gp: cents(todayGp),
    today_share: Math.round(todayShare * 1e8) / 1e8,
    too_early: tooEarly,
    too_early_below: PROJ_TOO_EARLY,
    window_days: Math.round(windowDays * 1e6) / 1e6,
    window_gp: cents(windowGp),
    window_cost: cents(windowCost),
    window_net: cents(windowNet),
    method: "rest_of_today_implied_plus_29_weekday_avg_trend_scaled_30",
    arr_method: arrMethod,
    history_start: historyStart,
    history_end: historyEnd,
    history_days: historyDays,
    as_of: asOf,
  };
}

async function computeProjectedRunRate(
  sb: SupabaseClient,
  ctx?: { today?: string; site?: any[]; grade?: any[]; fuelCost?: any[]; pace?: PaceCurve | null },
): Promise<Record<string, unknown> | null> {
  const today = ctx?.today || torontoToday();
  const yesterday = addDays(today, -1);
  const { data, error } = await sb
    .from("sales_app_day")
    .select("date,fuel_gp,instore_gp,fuel_sales,fuel_known_sales")
    .lte("date", yesterday);
  if (error || !data) return null;

  const byDate = new Map<string, { gp: number; sales: number; known: number }>();
  for (const r of data as { date: string; fuel_gp: number | null; instore_gp: number | null; fuel_sales: number | null; fuel_known_sales: number | null }[]) {
    const rec = byDate.get(r.date) || { gp: 0, sales: 0, known: 0 };
    rec.gp += (Number(r.fuel_gp) || 0) + (Number(r.instore_gp) || 0);
    rec.sales += Number(r.fuel_sales) || 0;
    rec.known += Number(r.fuel_known_sales) || 0;
    byDate.set(r.date, rec);
  }
  const dates = [...byDate.keys()].sort();
  const historyStart = dates[0] || null;
  const historyEnd = dates[dates.length - 1] || null;
  const historyDays = dates.length;

  const covered: { date: string; dow: number; gp: number }[] = [];
  for (const d of dates) {
    const rec = byDate.get(d)!;
    const ok = rec.sales <= 0 || rec.known / rec.sales >= PROJ_COVERAGE_MIN;
    if (ok) covered.push({ date: d, dow: isoDow(d), gp: rec.gp });
  }

  const weekdayCutoff = addDays(yesterday, -(PROJ_WEEKDAY_WEEKS * 7 - 1));
  const weekdayAvg = Array(7).fill(0) as number[];
  const weekdayN = Array(7).fill(0) as number[];
  const weekdayFrom: (string | null)[] = Array(7).fill(null);
  const weekdayTo: (string | null)[] = Array(7).fill(null);
  for (let dow = 0; dow < 7; dow++) {
    const samples = covered
      .filter((x) => x.dow === dow && x.date >= weekdayCutoff)
      .sort((a, b) => b.date.localeCompare(a.date))
      .slice(0, PROJ_WEEKDAY_SAMPLES);
    weekdayN[dow] = samples.length;
    if (samples.length) {
      weekdayAvg[dow] = samples.reduce((t, s) => t + s.gp, 0) / samples.length;
      weekdayFrom[dow] = samples[samples.length - 1].date;
      weekdayTo[dow] = samples[0].date;
    }
  }
  const present = weekdayAvg.filter((_, i) => weekdayN[i] > 0);
  const fallback = present.length ? present.reduce((a, b) => a + b, 0) / present.length : 0;
  for (let dow = 0; dow < 7; dow++) if (!weekdayN[dow]) weekdayAvg[dow] = fallback;

  const lastStart = addDays(yesterday, -(PROJ_TREND_DAYS - 1));
  const priorEnd = addDays(lastStart, -1);
  const priorStart = addDays(priorEnd, -(PROJ_TREND_DAYS - 1));
  const lastSet = covered.filter((x) => x.date >= lastStart && x.date <= yesterday);
  const priorSet = covered.filter((x) => x.date >= priorStart && x.date <= priorEnd);
  const mean = (a: { gp: number }[]) => a.length ? a.reduce((t, x) => t + x.gp, 0) / a.length : 0;
  const trendLast4 = lastSet.length ? mean(lastSet) : null;
  const trendPrior4 = priorSet.length ? mean(priorSet) : null;
  let trendRaw: number | null = null;
  let trendFactor = 1;
  if (
    trendLast4 != null && trendPrior4 != null && trendPrior4 > 0 &&
    lastSet.length >= PROJ_TREND_MIN_DAYS && priorSet.length >= PROJ_TREND_MIN_DAYS
  ) {
    trendRaw = trendLast4 / trendPrior4;
    trendFactor = clamp(trendRaw, 1 - PROJ_TREND_CAP, 1 + PROJ_TREND_CAP);
  }

  let site = ctx?.site, grade = ctx?.grade, fuelCost = ctx?.fuelCost, pace = ctx?.pace ?? null;
  if (!site || !grade || !fuelCost || !pace) {
    const fuelFrom = addDays(today, -10);
    const [siteRes, gradeRes, fuelRes, paceRes] = await Promise.all([
      site ? { data: site } : sb.from("sales_live_site").select("*"),
      grade ? { data: grade } : sb.from("sales_live_fuel_grade").select("*"),
      fuelCost ? { data: fuelCost } : sb.from("sales_app_fuel_day").select("date,site,grade,litres,cost").gte("date", fuelFrom).order("date", { ascending: false }),
      pace ? { data: pace, error: null } : sb.rpc("sales_dash_pace_curve"),
    ]);
    site = site || siteRes.data || [];
    grade = grade || gradeRes.data || [];
    fuelCost = fuelCost || fuelRes.data || [];
    pace = pace || ((paceRes as any).error ? null : (paceRes as any).data);
  }
  const todayGp = liveGrossProfit(today, site, grade, fuelCost);
  const todayShare = typicalShareByMinute(pace) ?? 0;
  const asOf = new Date().toISOString();
  return finishProjection(
    today, todayGp, todayShare, weekdayAvg, weekdayN, weekdayFrom, weekdayTo,
    trendRaw, trendFactor, trendLast4, trendPrior4, lastSet.length, priorSet.length,
    historyStart, historyEnd, historyDays, asOf,
  );
}


const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-sales-dash-session, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", Connection: "keep-alive", ...CORS },
  });
}

function torontoToday(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Toronto",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function addDays(iso: string, n: number): string {
  const d = new Date(iso + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function b64url(u8: Uint8Array): string {
  let s = "";
  for (const b of u8) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(s: string): Uint8Array {
  const b = s.replace(/-/g, "+").replace(/_/g, "/");
  const pad = b + "=".repeat((4 - (b.length % 4)) % 4);
  return Uint8Array.from(atob(pad), (c) => c.charCodeAt(0));
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let x = 0;
  for (let i = 0; i < a.length; i++) x |= a[i] ^ b[i];
  return x === 0;
}

async function pbkdf2(pin: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(pin), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    key,
    256,
  );
  return new Uint8Array(bits);
}

async function makeHash(pin: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await pbkdf2(pin, salt, ITERATIONS);
  return `pbkdf2-sha256$${ITERATIONS}$${b64url(salt)}$${b64url(hash)}`;
}

async function verifyHash(pin: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2-sha256") return false;
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations < 10000 || iterations > 5_000_000) return false;
  let salt: Uint8Array, expect: Uint8Array;
  try {
    salt = fromB64url(parts[2]);
    expect = fromB64url(parts[3]);
  } catch {
    return false;
  }
  if (salt.length < 8 || expect.length < 16) return false;
  const got = await pbkdf2(pin, salt, iterations);
  return timingSafeEqual(got, expect);
}

function client(): SupabaseClient | Response {
  const url = Deno.env.get("SUPABASE_URL") || "";
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  if (!url || !key) return json(500, { ok: false, error: "server_misconfigured" });
  return createClient(url, key);
}

function sessionOf(req: Request): string {
  return (req.headers.get("x-sales-dash-session") || "").trim();
}

async function requireSession(sb: SupabaseClient, req: Request): Promise<true | Response> {
  const token = sessionOf(req);
  if (!token) return json(401, { ok: false, error: "no_session" });
  const { data, error } = await sb.rpc("sales_dash_session_ok", { p_token: token });
  if (error || data !== true) return json(401, { ok: false, error: "bad_token" });
  return true;
}

async function issueToken(sb: SupabaseClient): Promise<string | Response> {
  const { data, error } = await sb.rpc("sales_dash_issue_session");
  if (error || typeof data !== "string" || !data.startsWith("v1.")) {
    return json(500, { ok: false, error: "session_failed" });
  }
  return data;
}

async function handleStatus(sb: SupabaseClient): Promise<Response> {
  const { data, error } = await sb.rpc("sales_dash_pin_meta");
  if (error || !data) return json(500, { ok: false, error: "status_failed" });
  return json(200, {
    ok: true,
    pin_set: data.pin_set === true,
    locked_until: data.locked_until ?? null,
    app_version: APP_VERSION,
  });
}

async function handleSet(sb: SupabaseClient, body: Record<string, unknown>): Promise<Response> {
  const pin = typeof body.pin === "string" ? body.pin : "";
  const confirm = typeof body.confirm === "string" ? body.confirm : pin;
  if (!PIN_RE.test(pin)) return json(400, { ok: false, error: "bad_pin_format" });
  if (pin !== confirm) return json(400, { ok: false, error: "mismatch" });
  const { data: meta, error: mErr } = await sb.rpc("sales_dash_pin_meta");
  if (mErr || !meta) return json(500, { ok: false, error: "status_failed" });
  if (meta.pin_set === true) return json(409, { ok: false, error: "already_set" });
  const hash = await makeHash(pin);
  const { data, error } = await sb.rpc("sales_dash_set_pin_hash", { p_hash: hash });
  if (error) return json(500, { ok: false, error: "set_failed" });
  if (!data?.ok) {
    const err = data?.error === "already_set" ? "already_set" : "set_failed";
    return json(err === "already_set" ? 409 : 500, { ok: false, error: err });
  }
  const tok = await issueToken(sb);
  if (tok instanceof Response) return tok;
  return json(200, { ok: true, token: tok });
}

async function handleUnlock(sb: SupabaseClient, body: Record<string, unknown>): Promise<Response> {
  const pin = typeof body.pin === "string" ? body.pin : "";
  const { data: meta, error: mErr } = await sb.rpc("sales_dash_pin_meta");
  if (mErr || !meta) return json(500, { ok: false, error: "status_failed" });
  if (meta.pin_set !== true) return json(409, { ok: false, error: "no_pin" });
  if (meta.locked_until) {
    return json(429, { ok: false, error: "locked", locked_until: meta.locked_until, remaining: 0 });
  }
  if (!PIN_RE.test(pin)) {
    const rec = await sb.rpc("sales_dash_record_pin_attempt", { p_ok: false });
    const info = rec.data || {};
    if (info.locked) return json(429, { ok: false, error: "locked", locked_until: info.locked_until, remaining: 0 });
    return json(401, { ok: false, error: "bad_pin", remaining: info.remaining ?? null });
  }
  const { data: stored, error: hErr } = await sb.rpc("sales_dash_get_pin_hash");
  if (hErr || typeof stored !== "string" || !stored) return json(500, { ok: false, error: "unlock_failed" });
  const good = await verifyHash(pin, stored);
  const rec = await sb.rpc("sales_dash_record_pin_attempt", { p_ok: good });
  const info = rec.data || {};
  if (!good) {
    if (info.locked) return json(429, { ok: false, error: "locked", locked_until: info.locked_until, remaining: 0 });
    return json(401, { ok: false, error: "bad_pin", remaining: info.remaining ?? null });
  }
  const tok = await issueToken(sb);
  if (tok instanceof Response) return tok;
  return json(200, { ok: true, token: tok });
}

async function sel(sb: SupabaseClient, table: string, query: (q: ReturnType<SupabaseClient["from"]>) => any) {
  const { data, error } = await query(sb.from(table));
  if (error) throw new Error(table + "_read_failed");
  return data || [];
}

async function handleLive(sb: SupabaseClient): Promise<Response> {
  const today = torontoToday();
  const recentFrom = addDays(today, -8);
  const fuelFrom = addDays(today, -10);
  try {
    const [site, dept, grade, hour, top, recent, fuelCost] = await Promise.all([
      sel(sb, "sales_live_site", (q) => q.select("*")),
      sel(sb, "sales_live_dept", (q) => q.select("*")),
      sel(sb, "sales_live_fuel_grade", (q) => q.select("*")),
      sel(sb, "sales_live_hour", (q) => q.select("*")),
      sel(sb, "sales_live_top_item", (q) => q.select("*").order("rank")),
      sel(sb, "sales_app_day", (q) => q.select("*").gte("date", recentFrom).order("date")),
      sel(sb, "sales_app_fuel_day", (q) =>
        q.select("date,site,grade,litres,cost").gte("date", fuelFrom).order("date", { ascending: false })),
    ]);
    const paceRes = await sb.rpc("sales_dash_pace_curve");
    const pace = paceRes.error ? null : paceRes.data;
    const [run_rate, projection] = await Promise.all([
      computeRunRate(sb, { today, site, grade, fuelCost, pace }),
      computeProjectedRunRate(sb, { today, site, grade, fuelCost, pace }),
    ]);
    return json(200, { ok: true, today, site, dept, grade, hour, top, recent, fuelCost, avg_daily_cost: AVG_DAILY_COST, unit_holders: UNIT_HOLDERS, pace, run_rate, projection, app_version: APP_VERSION });
  } catch {
    return json(500, { ok: false, error: "live_failed" });
  }
}

async function handleHist(sb: SupabaseClient): Promise<Response> {
  const today = torontoToday();
  const monthStart = today.slice(0, 8) + "01";
  const d = new Date(monthStart + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() - 75);
  const m3 = d.toISOString().slice(0, 8) + "01";
  try {
    const [day, dept, fuel] = await Promise.all([
      sel(sb, "sales_app_day", (q) => q.select("*").order("date")),
      sel(sb, "sales_app_dept_month", (q) => q.select("*").gte("month", m3)),
      sel(sb, "sales_app_fuel_month", (q) => q.select("*").order("month")),
    ]);
    const [run_rate, projection] = await Promise.all([computeRunRate(sb), computeProjectedRunRate(sb)]);
    return json(200, { ok: true, today, day, dept, fuel, avg_daily_cost: AVG_DAILY_COST, unit_holders: UNIT_HOLDERS, run_rate, projection, app_version: APP_VERSION });
  } catch {
    return json(500, { ok: false, error: "hist_failed" });
  }
}

async function handleCheck(sb: SupabaseClient): Promise<Response> {
  try {
    const sites = await sel(sb, "sales_live_site", (q) => q.select("site,updated_at,net_sales"));
    return json(200, { ok: true, sites, app_version: APP_VERSION });
  } catch {
    return json(500, { ok: false, error: "check_failed" });
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "POST") return json(405, { ok: false, error: "method" });
  const sbOr = client();
  if (sbOr instanceof Response) return sbOr;
  const sb = sbOr;
  let body: Record<string, unknown> = {};
  try {
    body = await req.json();
  } catch {
    return json(400, { ok: false, error: "invalid_json" });
  }
  const action = typeof body.action === "string" ? body.action : "";
  try {
    if (action === "status") return await handleStatus(sb);
    if (action === "set") return await handleSet(sb, body);
    if (action === "unlock") return await handleUnlock(sb, body);
    if (action === "live" || action === "hist" || action === "check") {
      const auth = await requireSession(sb, req);
      if (auth instanceof Response) return auth;
      if (action === "live") return await handleLive(sb);
      if (action === "hist") return await handleHist(sb);
      return await handleCheck(sb);
    }
    return json(400, { ok: false, error: "bad_action" });
  } catch {
    return json(500, { ok: false, error: "server" });
  }
});
