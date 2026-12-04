// Edge Function: checkout  (бронь места на выбранную дату + счёт в LavaTop)
// POST {event_id, email, lang, consent} -> {ok, url}
// GET ?health=1 -> проверка настроек LavaTop (без секретов)
import { createClient } from "npm:@supabase/supabase-js@2";

const env = (k: string) => Deno.env.get(k) ?? "";
const sb = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"));
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "content-type, authorization, apikey", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" };
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" } });
const log = (id: string, result: string) => sb.from("gumroad_log").insert({ sale_id: id, result: result.slice(0, 300) });

const LAVA = "https://gate.lava.top";
const DEFAULT_PRODUCT = "0a896d32-4ac5-4143-8b34-0baaf413378a";
const HOLD_MINUTES = 30;

// Письмо организатору о спорных ситуациях (если задан секрет ADMIN_EMAIL)
async function alertAdmin(subject: string, body: string) {
  const to = env("ADMIN_EMAIL");
  if (!to || !env("MAIL_WEBHOOK_URL")) return;
  try {
    await fetch(env("MAIL_WEBHOOK_URL"), { method: "POST", body: new URLSearchParams({ action: "send_access", secret: env("MAIL_SECRET"), to, subject: "Black Bar: " + subject,
      body: body + "\n\nПодробности — в админке, раздел «Требует внимания»: " + env("SITE_URL") + "/admin/" }) });
  } catch { /* письмо организатору не критично */ }
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL = /^[^@\s]{1,64}@[^@\s]{1,190}\.[^@\s]{2,24}$/;

// Простое ограничение частоты в пределах одного экземпляра функции
const hits = new Map<string, number[]>();
function limited(ip: string) {
  const t = Date.now(), arr = (hits.get(ip) ?? []).filter((x) => t - x < 60_000);
  arr.push(t); hits.set(ip, arr);
  return arr.length > 5;
}

type Offer = { id: string; name: string | null; prices: { amount: number; currency: string; periodicity?: string }[] };
let offerCache: { at: number; offer: Offer | null } | null = null;

// Оффер: из секрета LAVA_OFFER_ID или первый оффер товара LAVA_PRODUCT_ID (по умолчанию — текущий товар Black Bar)
async function getOffer(): Promise<Offer | null> {
  if (offerCache && Date.now() - offerCache.at < 10 * 60_000) return offerCache.offer;
  const want = env("LAVA_OFFER_ID"), product = env("LAVA_PRODUCT_ID") || DEFAULT_PRODUCT;
  let next: string | null = `${LAVA}/api/v2/products?feedVisibility=ALL`;
  let found: Offer | null = null;
  for (let page = 0; next && page < 10 && !found; page++) {
    const r: Response = await fetch(next, { headers: { "X-Api-Key": env("LAVA_API_KEY"), Accept: "application/json" } });
    if (!r.ok) throw new Error("lava_products_" + r.status);
    const j: any = await r.json();
    for (const it of j.items ?? []) {
      const d = it.data ?? it; // в ответе LavaTop товар лежит прямо в элементе списка
      for (const o of d.offers ?? []) {
        if ((want && o.id === want) || (!want && d.id === product)) { found = o; break; }
      }
      if (found) break;
    }
    next = j.nextPage ? (String(j.nextPage).startsWith("http") ? j.nextPage : `${LAVA}/api/v2/products?feedVisibility=ALL&page=${encodeURIComponent(j.nextPage)}`) : null;
  }
  offerCache = { at: Date.now(), offer: found };
  return found;
}

// Решение владельца (2 дек 2026): все платят в евро; банк покупателя сам пересчитывает валюту карты
const CURRENCY = "EUR";
function pickCurrency(offer: Offer, lang: string) {
  const forced = env("LAVA_CURRENCY") || CURRENCY;
  const have = (offer.prices ?? []).map((p) => p.currency);
  if (forced && have.includes(forced)) return forced;
  const pref = lang === "ru" ? ["RUB", "EUR", "USD"] : ["EUR", "USD", "RUB"];
  return pref.find((c) => have.includes(c)) ?? have[0] ?? "RUB";
}

async function createInvoice(email: string, offerId: string, currency: string, lang: string) {
  const site = env("SITE_URL").replace(/\/+$/, "");
  const back = site.startsWith("https://") ? {
    successful_return_url: `${site}/?paid=1`,
    failure_return_url: `${site}/?pay=failed#join`,
    cancel_return_url: `${site}/?pay=cancel#join`,
  } : {};
  const headers = { "X-Api-Key": env("LAVA_API_KEY"), Accept: "application/json", "Content-Type": "application/json" };
  const base = { email, offerId, currency, buyerLanguage: lang === "ru" ? "RU" : "EN", ...back };
  // v3 — актуальный метод; v2 — запасной (помечен устаревшим, но работает с обычными офферами)
  const attempts = [
    { url: `${LAVA}/api/v3/invoice`, body: base },
    { url: `${LAVA}/api/v2/invoice`, body: { ...base, periodicity: "ONE_TIME" } },
  ];
  const errors: string[] = [];
  for (const a of attempts) {
    const r = await fetch(a.url, { method: "POST", headers, body: JSON.stringify(a.body) });
    const txt = await r.text();
    if (r.ok) {
      let j: any = {}; try { j = JSON.parse(txt); } catch { /* пусто */ }
      const id = j.id ?? j.contractId ?? j.invoiceId, payUrl = j.paymentUrl ?? j.url;
      if (id && payUrl) return { id: String(id), url: String(payUrl) };
      errors.push(`${a.url.split("/api/")[1]} ok_without_url`);
    } else errors.push(`${a.url.split("/api/")[1]} ${r.status} ${txt.replace(/\s+/g, " ").slice(0, 120)}`);
  }
  throw new Error(errors.join(" | "));
}

function stateOf(ev: any, seats: number, now = Date.now()) {
  if (ev.status === "cancelled") return "cancelled";
  if (ev.booking_closed) return "soldout"; // организатор закрыл запись вручную
  if (now >= Date.parse(ev.sales_close_at)) return "closed";
  if (now < Date.parse(ev.booking_opens_at)) return "locked";
  return seats <= 0 ? "soldout" : "open";
}

async function seatsLeft(ev: any) {
  const [{ count: paid }, { count: held }] = await Promise.all([
    sb.from("participants").select("id", { count: "exact", head: true }).eq("event_id", ev.id).in("payment_status", ["paid", "manual"]).is("access_revoked_at", null),
    sb.from("checkouts").select("id", { count: "exact", head: true }).eq("event_id", ev.id).eq("status", "pending").gt("expires_at", new Date().toISOString()),
  ]);
  return ev.capacity - (paid ?? 0) - (held ?? 0);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });

  if (req.method === "GET") {
    if (new URL(req.url).searchParams.get("health") !== "1") return json({ ok: false }, 404);
    const out: any = { api_key: !!env("LAVA_API_KEY"), site_url: env("SITE_URL") || null };
    try {
      const o = out.api_key ? await getOffer() : null;
      out.offer = o ? { id: o.id, name: o.name, prices: o.prices } : null;
    } catch (e) { out.error = String((e as Error).message ?? e); }
    return json(out);
  }
  if (req.method !== "POST") return json({ ok: false, error: "method" }, 405);

  const ip = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || "?";
  if (limited(ip)) return json({ ok: false, error: "too_many" }, 429);

  let b: any = {};
  try { b = await req.json(); } catch { /* пусто */ }
  const eventId = String(b.event_id ?? ""), email = String(b.email ?? "").trim().toLowerCase();
  const lang = b.lang === "en" ? "en" : "ru";
  if (!UUID.test(eventId)) return json({ ok: false, error: "bad_event" }, 400);
  if (!EMAIL.test(email)) return json({ ok: false, error: "bad_email" }, 400);
  if (b.consent !== true) return json({ ok: false, error: "no_consent" }, 400);

  const { data: ev } = await sb.from("events").select("*").eq("id", eventId).maybeSingle();
  if (!ev) return json({ ok: false, error: "bad_event" }, 404);

  // Повторное нажатие: отдаём уже созданный счёт, а не бронируем второе место
  const { data: prev } = await sb.from("checkouts").select("*").eq("event_id", ev.id).eq("email", email)
    .eq("status", "pending").gt("expires_at", new Date(Date.now() + 5 * 60_000).toISOString())
    .not("payment_url", "is", null).order("created_at", { ascending: false }).limit(1).maybeSingle();
  if (prev) return json({ ok: true, url: prev.payment_url });

  const state = stateOf(ev, await seatsLeft(ev));
  if (state !== "open") return json({ ok: false, error: state }, 409);

  const { data: co, error: insErr } = await sb.from("checkouts").insert({
    event_id: ev.id, email, lang, expires_at: new Date(Date.now() + HOLD_MINUTES * 60_000).toISOString(),
  }).select().single();
  if (insErr || !co) return json({ ok: false, error: "db" }, 500);

  try {
    if (!env("LAVA_API_KEY")) throw new Error("no LAVA_API_KEY");
    const offer = await getOffer();
    if (!offer) throw new Error("offer_not_found");
    const inv = await createInvoice(email, offer.id, pickCurrency(offer, lang), lang);
    await sb.from("checkouts").update({ lava_contract_id: inv.id, payment_url: inv.url }).eq("id", co.id);
    return json({ ok: true, url: inv.url });
  } catch (e) {
    await sb.from("checkouts").update({ status: "failed" }).eq("id", co.id);
    const msg = String((e as Error).message ?? e);
    // LavaTop не принимает некоторые email (например, email самого продавца) — это ошибка покупателя, не сбой
    if (/Incorrect email/i.test(msg)) {
      await log("checkout:" + co.id, "checkout_email_rejected");
      return json({ ok: false, error: "email_rejected" }, 400);
    }
    await log("checkout:" + co.id, "checkout_error " + msg);
    await alertAdmin("сбой оплаты на сайте", `Посетитель (${email}) не смог перейти к оплате: ${msg.slice(0, 200)}`);
    return json({ ok: false, error: "payment_unavailable" }, 502);
  }
});
