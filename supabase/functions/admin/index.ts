// Edge Function: admin  (сессии, настройки расписания, участники, ручная выдача мест, журнал проблем)
import { createClient } from "npm:@supabase/supabase-js@2";

const env = (k: string) => Deno.env.get(k) ?? "";
const sb = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"));
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "content-type, authorization, apikey", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" } });
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const sha256 = async (s: string) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
const newToken = () => { const b = crypto.getRandomValues(new Uint8Array(32)); return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); };
const same = (a: string, b: string) => { if (!a || !b || a.length !== b.length) return false; let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0; };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const int = (v: unknown, min: number, max: number) => { const n = Math.round(Number(v)); return Number.isFinite(n) && n >= min && n <= max ? n : null; };
const txt = (v: unknown, max: number) => String(v ?? "").slice(0, max);

function label(min: number) { const s = min < 0 ? "-" : "+", a = Math.abs(min), h = Math.floor(a / 60), m = a % 60; return "GMT" + s + h + (m ? ":" + String(m).padStart(2, "0") : ""); }
function fmt(ev: any, lang: string) {
  const d = new Date(new Date(ev.start_at).getTime() + ev.utc_offset_minutes * 60000);
  return new Intl.DateTimeFormat(lang === "ru" ? "ru-RU" : "en-GB", { timeZone: "UTC", weekday: "long", day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }).format(d) + ` (${label(ev.utc_offset_minutes)})`;
}
async function sendMail(to: string, link: string, ev: any) {
  const mins = Math.round((new Date(ev.start_at).getTime() - new Date(ev.access_opens_at).getTime()) / 60000);
  const body =
`Вы в игре!
Ваше место на ${ev.title} забронировано.

Когда: ${fmt(ev, "ru")}
Ваша личная ссылка: ${link}

На странице будут дата, обратный отсчёт и кнопка «Подключиться». Она станет активной за ${mins} минут до начала.
Ссылка личная, пожалуйста, не пересылайте её.

— — —

You're in!
Your seat at ${ev.title} is booked.

When: ${fmt(ev, "en")}
Your personal link: ${link}

The page shows the date, a countdown and a "Join" button. It becomes active ${mins} minutes before the start.
The link is personal, please don't share it.`;
  const r = await fetch(env("MAIL_WEBHOOK_URL"), { method: "POST", body: new URLSearchParams({ action: "send_access", secret: env("MAIL_SECRET"), to, subject: `${ev.title}: ваша ссылка на игру / your game link`, body }) });
  const t = (await r.text()).trim();
  if (t !== "sent") throw new Error("mail failed: status " + r.status + " body " + t.replace(/\s+/g, " ").slice(0, 160));
}
// Выпускает новую ссылку для участника (старая перестаёт работать) и пытается отправить письмо
async function deliver(p: any, ev: any) {
  const token = newToken();
  await sb.from("participants").update({ access_token_hash: await sha256(token) }).eq("id", p.id);
  const link = `${env("SITE_URL")}/game/?token=${token}`;
  let mailed = true;
  try { await sendMail(p.email, link, ev); await sb.from("participants").update({ emailed_at: new Date().toISOString() }).eq("id", p.id); }
  catch (e) { mailed = false; console.error("MAILERR " + String((e as Error)?.message ?? e)); }
  return { link, mailed };
}

// Время из полей формы (дата, время, сдвиг пояса) -> момент UTC
function startFrom(b: any, off: number) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(b.date)), t = /^(\d{2}):(\d{2})$/.exec(String(b.time));
  if (!m || !t) return null;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +t[1], +t[2]) - off * 60000;
}
// Запись открывается 25-го (настройка) предыдущего месяца в 00:00 по поясу игры
function bookingOpens(startMs: number, off: number, day: number) {
  const local = new Date(startMs + off * 60000);
  return Date.UTC(local.getUTCFullYear(), local.getUTCMonth() - 1, day) - off * 60000;
}

const PROBLEM = /unassigned_fallback|overbooked|checkout_error|check_manually|nothing_to_revoke|_no_match|api_not_paid|payment_no_event|error:/;

async function counts(ids: string[]) {
  const nowIso = new Date().toISOString();
  const [{ data: parts }, { data: holds }] = await Promise.all([
    ids.length ? sb.from("participants").select("event_id,payment_status").in("event_id", ids).is("access_revoked_at", null) : Promise.resolve({ data: [] as any[] }),
    ids.length ? sb.from("checkouts").select("event_id").in("event_id", ids).eq("status", "pending").gt("expires_at", nowIso) : Promise.resolve({ data: [] as any[] }),
  ]);
  const c: Record<string, { paid: number; manual: number; held: number }> = {};
  for (const id of ids) c[id] = { paid: 0, manual: 0, held: 0 };
  for (const p of parts ?? []) if (c[p.event_id] && (p.payment_status === "paid" || p.payment_status === "manual")) c[p.event_id][p.payment_status as "paid" | "manual"]++;
  for (const h of holds ?? []) if (c[h.event_id]) c[h.event_id].held++;
  return c;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });
  if (req.method !== "POST") return json({ ok: false }, 405);
  let b: any = {};
  try { b = await req.json(); } catch { /* пусто */ }
  if (!same(String(b.password ?? ""), env("ADMIN_PASSWORD"))) { await sleep(800); return json({ ok: false, error: "auth" }, 401); }

  // ---------- Совместимость со старой страницей админки (до публикации новой) ----------
  if (b.action === "get") {
    const { data: ev } = await sb.from("events").select("*").order("created_at", { ascending: true }).limit(1).maybeSingle();
    if (!ev) return json({ ok: false, error: "no_event" }, 500);
    const { data: parts } = await sb.from("participants").select("id,email,payment_status,created_at,access_revoked_at,emailed_at").eq("event_id", ev.id).order("created_at", { ascending: false });
    return json({ ok: true, event: ev, participants: parts ?? [] });
  }
  if (b.action === "issue" && !b.event_id) {
    const { data: first } = await sb.from("events").select("id").order("created_at", { ascending: true }).limit(1).maybeSingle();
    b.event_id = first?.id;
  }

  // ---------- Обзор: сессии, настройки, проблемы ----------
  if (b.action === "overview") {
    const since = new Date(Date.now() - 14 * 86400_000).toISOString();
    const { data: events } = await sb.from("events").select("*").gt("end_at", since).order("start_at", { ascending: true });
    const c = await counts((events ?? []).map((e: any) => e.id));
    const { data: settings } = await sb.from("schedule_settings").select("*").eq("id", 1).maybeSingle();
    const { data: logs } = await sb.from("gumroad_log").select("*").gte("received_at", new Date(Date.now() - 30 * 86400_000).toISOString()).order("received_at", { ascending: false }).limit(300);
    const problems = (logs ?? []).filter((l: any) => PROBLEM.test(String(l.result ?? "")));
    const ids = problems.map((l: any) => l.sale_id).filter((x: string) => x && !x.startsWith("checkout:"));
    const { data: who } = ids.length ? await sb.from("participants").select("gumroad_sale_id,email,event_id").in("gumroad_sale_id", ids) : { data: [] as any[] };
    const coIds = problems.map((l: any) => String(l.sale_id ?? "")).filter((x: string) => x.startsWith("checkout:")).map((x: string) => x.slice(9)).filter((x: string) => UUID.test(x));
    const { data: cos } = coIds.length ? await sb.from("checkouts").select("id,email,event_id").in("id", coIds) : { data: [] as any[] };
    const enrich = problems.map((l: any) => {
      const p = (who ?? []).find((w: any) => w.gumroad_sale_id === l.sale_id);
      const co = (cos ?? []).find((x: any) => "checkout:" + x.id === l.sale_id);
      return { at: l.received_at, result: l.result, email: p?.email ?? co?.email ?? null, event_id: p?.event_id ?? co?.event_id ?? null };
    });
    return json({ ok: true, events: (events ?? []).map((e: any) => ({ ...e, counts: c[e.id] })), settings, problems: enrich });
  }

  // ---------- Одна сессия с участниками ----------
  if (b.action === "event") {
    if (!UUID.test(String(b.id))) return json({ ok: false, error: "bad_id" }, 400);
    const { data: ev } = await sb.from("events").select("*").eq("id", b.id).maybeSingle();
    if (!ev) return json({ ok: false, error: "not_found" }, 404);
    const { data: parts } = await sb.from("participants").select("id,email,payment_status,created_at,access_revoked_at,emailed_at").eq("event_id", ev.id).order("created_at", { ascending: false });
    const c = await counts([ev.id]);
    return json({ ok: true, event: { ...ev, counts: c[ev.id] }, participants: parts ?? [] });
  }

  // ---------- Сохранить сессию / создать разовую ----------
  if (b.action === "save_event" || b.action === "create_event") {
    const off = int(b.utc_offset_minutes, -720, 840), dur = int(b.duration_minutes, 15, 24 * 60), acc = int(b.access_minutes, 0, 24 * 60);
    const cap = int(b.capacity, 1, 1000), close = int(b.sales_close_minutes, 0, 7 * 24 * 60);
    if (off === null || dur === null || acc === null || cap === null || close === null) return json({ ok: false, error: "bad_input" }, 400);
    const startMs = startFrom(b, off);
    if (startMs === null) return json({ ok: false, error: "bad_input" }, 400);
    const row: any = {
      title: txt(b.title, 120) || "Black Bar",
      description: txt(b.description, 2000), description_en: txt(b.description_en, 2000),
      start_at: new Date(startMs).toISOString(), access_opens_at: new Date(startMs - acc * 60000).toISOString(),
      end_at: new Date(startMs + dur * 60000).toISOString(), utc_offset_minutes: off,
      meeting_url: txt(b.meeting_url, 500).trim(), capacity: cap, sales_close_at: new Date(startMs - close * 60000).toISOString(),
      status: ["scheduled", "rescheduled", "cancelled"].includes(b.status) ? b.status : "scheduled",
      booking_closed: b.booking_closed === true,
      updated_at: new Date().toISOString(),
    };
    if (b.action === "create_event") {
      const { data: s } = await sb.from("schedule_settings").select("booking_open_day").eq("id", 1).maybeSingle();
      row.booking_opens_at = new Date(Math.min(Date.now(), bookingOpens(startMs, off, s?.booking_open_day ?? 25))).toISOString();
      const { data, error } = await sb.from("events").insert(row).select("id").single();
      if (error) return json({ ok: false, error: error.code === "23505" ? "duplicate_time" : "db" }, error.code === "23505" ? 409 : 500);
      return json({ ok: true, id: data.id });
    }
    if (!UUID.test(String(b.id))) return json({ ok: false, error: "bad_id" }, 400);
    const { error } = await sb.from("events").update(row).eq("id", b.id);
    if (error) return json({ ok: false, error: error.code === "23505" ? "duplicate_time" : "db" }, error.code === "23505" ? 409 : 500);
    return json({ ok: true });
  }

  // ---------- Настройки расписания ----------
  if (b.action === "save_settings") {
    const off = int(b.utc_offset_minutes, -720, 840), dur = int(b.duration_minutes, 15, 24 * 60), door = int(b.door_minutes, 0, 24 * 60);
    const cap = int(b.capacity, 1, 1000), close = int(b.sales_close_minutes, 0, 7 * 24 * 60), wd = int(b.weekday, 0, 6), day = int(b.booking_open_day, 1, 28);
    const t = /^(\d{2}):(\d{2})$/.exec(String(b.local_time));
    if ([off, dur, door, cap, close, wd, day].some((x) => x === null) || !t) return json({ ok: false, error: "bad_input" }, 400);
    const upd = {
      weekday: wd, local_time: t[0], utc_offset_minutes: off, duration_minutes: dur, door_minutes: door, capacity: cap,
      sales_close_minutes: close, booking_open_day: day, title: txt(b.title, 120) || "Black Bar",
      description: txt(b.description, 2000), description_en: txt(b.description_en, 2000), meeting_url: txt(b.meeting_url, 500).trim(),
      updated_at: new Date().toISOString(),
    };
    const { error } = await sb.from("schedule_settings").update(upd).eq("id", 1);
    if (error) return json({ ok: false, error: "db" }, 500);
    let applied = 0;
    if (b.apply_future === true) {
      // Только текст и ссылка Zoom; время и места будущих сессий не трогаем
      const { data, error: e2 } = await sb.from("events").update({ title: upd.title, description: upd.description, description_en: upd.description_en, meeting_url: upd.meeting_url, updated_at: upd.updated_at })
        .gt("start_at", new Date().toISOString()).neq("status", "cancelled").select("id");
      if (e2) return json({ ok: false, error: "db" }, 500);
      applied = (data ?? []).length;
    }
    const { data: added } = await sb.rpc("ensure_weekly_events");
    return json({ ok: true, applied, added: added ?? 0 });
  }

  // ---------- Участники ----------
  if (b.action === "issue") {
    if (!UUID.test(String(b.event_id))) return json({ ok: false, error: "bad_id" }, 400);
    const { data: ev } = await sb.from("events").select("*").eq("id", b.event_id).maybeSingle();
    if (!ev) return json({ ok: false, error: "not_found" }, 404);
    const email = String(b.email ?? "").trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json({ ok: false, error: "bad_email" }, 400);
    const { data: p, error } = await sb.from("participants").insert({
      event_id: ev.id, email, gumroad_sale_id: "manual-" + crypto.randomUUID(), payment_status: "manual", access_token_hash: await sha256(newToken()),
    }).select().single();
    if (error || !p) return json({ ok: false, error: "db" }, 500);
    const d = await deliver(p, ev);
    return json({ ok: true, link: d.link, mailed: d.mailed });
  }

  if (b.action === "resend") {
    const { data: p } = await sb.from("participants").select("*").eq("id", b.id).maybeSingle();
    if (!p || p.access_revoked_at) return json({ ok: false, error: "not_found" }, 404);
    const { data: ev } = await sb.from("events").select("*").eq("id", p.event_id).maybeSingle();
    if (!ev) return json({ ok: false, error: "not_found" }, 404);
    const d = await deliver(p, ev);
    return json({ ok: true, link: d.link, mailed: d.mailed });
  }

  if (b.action === "revoke") {
    await sb.from("participants").update({ access_revoked_at: new Date().toISOString() }).eq("id", b.id);
    return json({ ok: true });
  }

  // Перенести участника на другую сессию (ссылка остаётся прежней, письмо с новой датой — по кнопке «Новая ссылка»)
  if (b.action === "move") {
    if (!UUID.test(String(b.id)) || !UUID.test(String(b.event_id))) return json({ ok: false, error: "bad_id" }, 400);
    const { error } = await sb.from("participants").update({ event_id: b.event_id }).eq("id", b.id);
    return error ? json({ ok: false, error: "db" }, 500) : json({ ok: true });
  }

  // ---------- Все записи по всем сессиям (для общей таблицы и выгрузки) ----------
  if (b.action === "registrations") {
    const { data, error } = await sb.from("participants")
      .select("id,email,payment_status,created_at,access_revoked_at,emailed_at,events!inner(id,start_at,utc_offset_minutes,status)")
      .order("created_at", { ascending: false }).limit(5000);
    if (error) return json({ ok: false, error: "db" }, 500);
    const rows = (data ?? []).map((p: any) => ({
      id: p.id, email: p.email, payment_status: p.payment_status, created_at: p.created_at,
      revoked: !!p.access_revoked_at, emailed: !!p.emailed_at,
      event_id: p.events.id, start_at: p.events.start_at, utc_offset_minutes: p.events.utc_offset_minutes, event_status: p.events.status,
    }));
    return json({ ok: true, rows });
  }

  // Тестовое письмо организатору: проверяет секрет ADMIN_EMAIL и отправку почты
  if (b.action === "test_alert") {
    const to = env("ADMIN_EMAIL");
    if (!to) return json({ ok: false, error: "no_admin_email" });
    const r = await fetch(env("MAIL_WEBHOOK_URL"), { method: "POST", body: new URLSearchParams({ action: "send_access", secret: env("MAIL_SECRET"), to,
      subject: "Black Bar: тестовое уведомление", body: "Уведомления о спорных оплатах будут приходить на этот адрес.\n\nАдминка: " + env("SITE_URL") + "/admin/" }) });
    const t = (await r.text()).trim();
    const masked = to.replace(/^(.{2}).*(@.*)$/, "$1…$2");
    return json(t === "sent" ? { ok: true, to: masked } : { ok: false, error: "mail_failed", to: masked });
  }

  return json({ ok: false, error: "unknown_action" }, 400);
});
