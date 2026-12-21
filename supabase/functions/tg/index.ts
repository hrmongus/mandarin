import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const TOKEN = Deno.env.get("TELEGRAM_BOT_TOKEN") || "";
const TZ_OFFSET_H = 8; // Asia/Makassar, no DST
const PUSH_FROM = 8, PUSH_TO = 22; // local hours, inclusive
const MIN = 60_000, DAY = 86_400_000;
const FC_KEYS = ["fc_zh2en", "fc_en2zh"];
const FC_STEPS = [10 * MIN, DAY, 3 * DAY, 7 * DAY, 21 * DAY, 60 * DAY];
const TOPICS = ["Numbers", "Dates & time", "Food & drink", "Family", "Age & body", "Jobs & work", "Countries & people", "Colors & clothes", "Weather", "Feelings & states", "Greetings & phrases", "Question words"];

const ok = (b: unknown = { ok: true }) => new Response(JSON.stringify(b), { headers: { "Content-Type": "application/json" } });
const esc = (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

async function tg(method: string, body: unknown) {
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return r.json();
}
async function cfg(k: string) { const { data } = await sb.from("config").select("value").eq("key", k).maybeSingle(); return data?.value ?? null; }
async function setCfg(k: string, v: string) { await sb.from("config").upsert({ key: k, value: v }); }
async function state(chat: number) {
  const { data } = await sb.from("bot_state").select("*").eq("chat_id", chat).maybeSingle();
  return data || { chat_id: chat, recent: [], turn: 0, lesson: null, paused: false };
}
async function saveState(s: any) { await sb.from("bot_state").upsert({ ...s, updated_at: new Date().toISOString() }); }

async function allItems(): Promise<any[]> {
  const out: any[] = [];
  for (let from = 0; ; from += 1000) {
    const { data } = await sb.from("items").select("data").range(from, from + 999);
    out.push(...(data || []).map((r: any) => r.data).filter((d: any) => !d.hidden));
    if (!data || data.length < 1000) break;
  }
  return out;
}
const isTopic = (l: string | null) => !!l && l[0] === "§";
const inLesson = (it: any, l: string | null) => !l ? true : isTopic(l) ? (it.topics || []).includes(l.slice(1)) : (it.lesson || "Unsorted") === l;

function newestOrder(items: any[]) {
  const lt = new Map<string, number>();
  for (const it of items) { const l = it.lesson || "Unsorted"; lt.set(l, Math.max(lt.get(l) || 0, it.created || 0)); }
  return (a: any, b: any) => ((lt.get(b.lesson || "Unsorted") || 0) - (lt.get(a.lesson || "Unsorted") || 0)) || ((a.created || 0) - (b.created || 0));
}

// same order as the app's flashcards: every other card is new material (newest lesson first), the rest misses then due reviews
function pick(items: any[], st: any, ahead: boolean) {
  const now = Date.now();
  const pool = items.filter((it) => inLesson(it, st.lesson));
  const win = Math.min(15, Math.max(0, pool.length - 1));
  const recent = new Set((st.recent || []).slice(-win));
  const c: any[] = [];
  for (const it of pool) { if (recent.has(it.id)) continue; for (const sk of FC_KEYS) c.push({ it, sk, s: it.srs?.[sk] }); }
  const ord = newestOrder(items);
  const touched = (it: any) => FC_KEYS.some((k) => it.srs?.[k]) ? 1 : 0;
  // core first: prio 1 = lesson core, 2 = normal, 3 = side material (only once everything else is done; never in hourly pushes)
  const prio = (it: any) => it.prio ?? 2;
  const lt = new Map<string, number>(); for (const it of items) { const l = it.lesson || "Unsorted"; lt.set(l, Math.max(lt.get(l) || 0, it.created || 0)); }
  const lrank = (it: any) => -(lt.get(it.lesson || "Unsorted") || 0);
  // newest lesson first; inside a lesson, core before the rest, then the material's own order
  let fresh = c.filter((x) => !x.s).sort((a, b) => (touched(a.it) - touched(b.it)) || (lrank(a.it) - lrank(b.it)) || (prio(a.it) - prio(b.it)) || ((a.it.created || 0) - (b.it.created || 0)));
  if (!ahead || fresh.some((x) => prio(x.it) < 3)) fresh = fresh.filter((x) => prio(x.it) < 3);
  const missed = c.filter((x) => x.s && x.s.due <= now && !x.s.streak).sort((a, b) => a.s.due - b.s.due);
  const review = c.filter((x) => x.s && x.s.due <= now && x.s.streak).sort((a, b) => ord(a.it, b.it));
  st.turn = (st.turn || 0) + 1;
  const rnd = (a: any[]) => a[Math.floor(Math.random() * a.length)];
  const pickFresh = () => { const top = fresh[0].it.id; return rnd(fresh.filter((x) => x.it.id === top)); };
  if (fresh.length && (st.turn % 2 === 1 || (!missed.length && !review.length))) return pickFresh();
  if (missed.length) return missed[0];
  if (review.length) return review[0];
  if (fresh.length) return pickFresh();
  const soon = c.filter((x) => x.s && x.s.due <= now + 15 * MIN).sort((a, b) => a.s.due - b.s.due);
  if (soon.length) return soon[0];
  if (ahead) { const all = c.filter((x) => x.s).sort((a, b) => (a.s.last || 0) - (b.s.last || 0)); if (all.length) return rnd(all.slice(0, 8)); }
  return null;
}

function fcSchedule(s: any, know: boolean, now = Date.now()) {
  s = s ? { ...s } : { seen: 0, right: 0, lapses: 0, streak: 0 };
  s.seen = (s.seen || 0) + 1; s.last = now;
  if (know) { s.right = (s.right || 0) + 1; s.streak = (s.streak || 0) + 1; const d = FC_STEPS[Math.min(s.streak - 1, FC_STEPS.length - 1)]; s.due = now + d; s.ivl = d / DAY; }
  else { s.lapses = (s.lapses || 0) + 1; s.streak = 0; s.due = now + 5 * MIN; s.ivl = 0; }
  return s;
}
function fmtIvl(ms: number) { const m = ms / MIN; if (m < 60) return Math.round(m) + " min"; const h = m / 60; if (h < 24) return Math.round(h) + " h"; const d = h / 24; if (d < 45) return Math.round(d) + " d"; return Math.round(d / 30) + " mo"; }

const zhBlock = (it: any) => `<b>${esc(it.py)}</b>\n${esc(it.zh)}`;
const gloss = (it: any) => Array.isArray(it.gloss) && it.gloss.length > 1 ? "\n\n" + it.gloss.map((g: any) => `${esc(g.py)} = ${esc(g.en)}`).join(" · ") : "";
let FOCUS: string | null = null;
const tag = (it: any) => `<i>${esc(it.lesson || "")}</i>` + (FOCUS ? `\n🎯 only ${esc(FOCUS.replace("§", ""))} · /lesson to change` : "");
function front(it: any, sk: string) { return sk === "fc_zh2en" ? `${zhBlock(it)}\n\n${tag(it)}` : `<b>${esc(it.en)}</b>\n\n${tag(it)}`; }
function back(it: any, sk: string) { return sk === "fc_zh2en" ? `${zhBlock(it)}\n\n→ <b>${esc(it.en)}</b>${gloss(it)}` : `<b>${esc(it.en)}</b>\n\n→ ${zhBlock(it)}${gloss(it)}`; }

async function sendCard(chat: number, opts: { ahead: boolean; quietIfNone?: boolean; prefix?: string }) {
  const st = await state(chat);
  const items = await allItems();
  if (!items.length) { if (!opts.quietIfNone) await tg("sendMessage", { chat_id: chat, text: "No cards yet. Send me your mandarin-backup.json file to import them." }); return false; }
  const p = pick(items, st, opts.ahead);
  if (!p) {
    if (!opts.quietIfNone) await tg("sendMessage", { chat_id: chat, text: "All caught up — nothing due right now. Send /more to keep going anyway." });
    await saveState(st); return false;
  }
  st.recent = [...(st.recent || []), p.it.id].slice(-20);
  if (st.open_msg) { await tg("deleteMessage", { chat_id: chat, message_id: st.open_msg }); st.open_msg = null; }
  FOCUS = st.lesson;
  const sent = await tg("sendMessage", {
    chat_id: chat, parse_mode: "HTML", text: (opts.prefix || "") + front(p.it, p.sk),
    reply_markup: { inline_keyboard: [[{ text: "Show answer", callback_data: `f|${p.it.id}|${p.sk}` }]] },
  });
  st.open_msg = sent?.result?.message_id || null;
  await saveState(st);
  return true;
}

async function getItem(id: string) { const { data } = await sb.from("items").select("data").eq("id", id).maybeSingle(); return data?.data || null; }

async function onCallback(q: any, owner: number) {
  const chat = q.message?.chat?.id; const mid = q.message?.message_id;
  if (chat !== owner) { await tg("answerCallbackQuery", { callback_query_id: q.id }); return; }
  const [kind, id, sk] = String(q.data || "").split("|");
  if (kind === "L") {
    const st = await state(chat); st.lesson = id === "*" ? null : decodeURIComponent(id); st.recent = []; await saveState(st);
    await tg("answerCallbackQuery", { callback_query_id: q.id, text: st.lesson ? "Only: " + st.lesson.replace("§", "") : "All lessons" });
    await tg("editMessageText", { chat_id: chat, message_id: mid, text: "Practising: " + (st.lesson ? st.lesson.replace("§", "") : "all lessons") });
    await sendCard(chat, { ahead: true }); return;
  }
  const it = await getItem(id);
  if (!it) { await tg("answerCallbackQuery", { callback_query_id: q.id, text: "That card was deleted." }); return; }
  if (kind === "f") {
    await tg("answerCallbackQuery", { callback_query_id: q.id });
    await tg("editMessageText", {
      chat_id: chat, message_id: mid, parse_mode: "HTML", text: back(it, sk),
      reply_markup: { inline_keyboard: [[{ text: "✅ Know", callback_data: `y|${id}|${sk}` }, { text: "❌ Don't know", callback_data: `n|${id}|${sk}` }]] },
    });
    return;
  }
  if (kind === "y" || kind === "n") {
    const know = kind === "y";
    { const st = await state(chat); if (st.open_msg === mid) { st.open_msg = null; await saveState(st); } }
    const s = fcSchedule(it.srs?.[sk], know);
    it.srs = { ...(it.srs || {}), [sk]: s };
    await sb.from("items").update({ data: it, updated_at: new Date().toISOString() }).eq("id", id);
    await tg("answerCallbackQuery", { callback_query_id: q.id });
    await tg("editMessageText", {
      chat_id: chat, message_id: mid, parse_mode: "HTML",
      text: back(it, sk) + `\n\n${know ? "✅ Knew it · again in " + fmtIvl(s.due - Date.now()) : "❌ Comes back in a few cards"}`,
    });
    await sendCard(chat, { ahead: true });
  }
}

function lessonKeyboard(items: any[]) {
  const lt = new Map<string, number>();
  for (const it of items) { const l = it.lesson || "Unsorted"; lt.set(l, Math.max(lt.get(l) || 0, it.created || 0)); }
  const lessons = [...lt.entries()].sort((a, b) => b[1] - a[1]).map((x) => x[0]);
  const tc = new Map<string, number>(); for (const it of items) for (const t of it.topics || []) tc.set(t, (tc.get(t) || 0) + 1);
  const topics = TOPICS.filter((t) => (tc.get(t) || 0) >= 3);
  const btn = (label: string, val: string) => ({ text: label, callback_data: ("L|" + encodeURIComponent(val)).slice(0, 64) });
  const rows: any[] = [[btn("All lessons", "*")]];
  for (let i = 0; i < topics.length; i += 2) rows.push(topics.slice(i, i + 2).map((t) => btn("🏷 " + t, "§" + t)));
  for (let i = 0; i < lessons.length; i += 2) rows.push(lessons.slice(i, i + 2).map((l) => btn(l, l)));
  return { inline_keyboard: rows };
}

async function stats(chat: number) {
  const items = await allItems(); const now = Date.now();
  let due = 0, fresh = 0, known = 0, today = 0;
  const sod = new Date(now + TZ_OFFSET_H * 3600_000); sod.setUTCHours(0, 0, 0, 0); const sodMs = sod.getTime() - TZ_OFFSET_H * 3600_000;
  for (const it of items) {
    const ss = FC_KEYS.map((k) => it.srs?.[k]);
    if (ss.every((s) => !s)) fresh++;
    if (ss.some((s) => s && s.due <= now)) due++;
    if (ss.every((s) => s && (s.ivl || 0) >= 7)) known++;
    if (Object.values(it.srs || {}).some((s: any) => (s?.last || 0) >= sodMs)) today++;
  }
  await tg("sendMessage", { chat_id: chat, text: `${items.length} cards\n• due now: ${due}\n• never seen: ${fresh}\n• known (7+ days): ${known}\n• practised today: ${today}` });
}

Deno.serve(async (req) => {
  const url = new URL(req.url);
  const secret = await cfg("tg_secret");
  if (!TOKEN) return ok({ ok: false, error: "TELEGRAM_BOT_TOKEN not set" });

  // admin: hourly push and webhook setup, called from pg_cron / SQL with the shared secret
  if (url.searchParams.has("push") || url.searchParams.has("setup")) {
    if (req.headers.get("x-cron") !== secret) return new Response("no", { status: 401 });
    if (url.searchParams.has("setup")) {
      const self = `${Deno.env.get("SUPABASE_URL")}/functions/v1/tg`;
      const a = await tg("setWebhook", { url: self, secret_token: secret, allowed_updates: ["message", "callback_query"], drop_pending_updates: true });
      const b = await tg("setMyCommands", { commands: [
        { command: "next", description: "Next flashcard" }, { command: "more", description: "Keep going even if nothing is due" },
        { command: "lesson", description: "Pick a lesson or topic" }, { command: "stats", description: "Progress" },
        { command: "stop", description: "Pause hourly cards" }, { command: "start", description: "Resume hourly cards" }] });
      const me = await tg("getMe", {});
      return ok({ webhook: a, commands: b, me });
    }
    const owner = Number(await cfg("owner_chat")); if (!owner) return ok({ skipped: "no owner" });
    const h = (new Date().getUTCHours() + TZ_OFFSET_H) % 24;
    if (h < PUSH_FROM || h > PUSH_TO) return ok({ skipped: "quiet hours", h });
    const st = await state(owner); if (st.paused) return ok({ skipped: "paused" });
    const sent = await sendCard(owner, { ahead: false, quietIfNone: true });
    return ok({ sent });
  }

  if (req.headers.get("x-telegram-bot-api-secret-token") !== secret) return new Response("no", { status: 401 });
  const u = await req.json().catch(() => ({}));
  let owner = Number(await cfg("owner_chat")) || 0;
  try {
    if (u.callback_query) { await onCallback(u.callback_query, owner); return ok(); }
    const m = u.message; if (!m?.chat?.id) return ok();
    const chat = m.chat.id; const text = String(m.text || "").trim();
    if (!owner && text.startsWith("/start")) { owner = chat; await setCfg("owner_chat", String(chat)); }
    if (chat !== owner) { await tg("sendMessage", { chat_id: chat, text: "This is a private bot." }); return ok(); }
    if (m.document && /\.json$/i.test(m.document.file_name || "")) {
      const f = await tg("getFile", { file_id: m.document.file_id });
      const raw = await (await fetch(`https://api.telegram.org/file/bot${TOKEN}/${f.result.file_path}`)).json();
      const list = (Array.isArray(raw) ? raw : raw.items || []).filter((x: any) => x && x.id && x.zh);
      const { data: cur } = await sb.from("items").select("id,data");
      const old = new Map((cur || []).map((r: any) => [r.id, r.data]));
      const rows = list.map((it: any) => {
        const o = old.get(it.id); if (o) { const s = { ...(o.srs || {}) }; for (const [k, v] of Object.entries(it.srs || {})) if (!s[k] || ((v as any)?.last || 0) > (s[k]?.last || 0)) s[k] = v; it = { ...it, srs: s }; }
        return { id: it.id, data: it, updated_at: new Date().toISOString() };
      });
      for (let i = 0; i < rows.length; i += 200) { const { error } = await sb.from("items").upsert(rows.slice(i, i + 200)); if (error) throw error; }
      await tg("sendMessage", { chat_id: chat, text: `Imported ${rows.length} cards. Send /next to start.` });
      return ok();
    }
    const cmd = text.split(/[\s@]/)[0].toLowerCase();
    if (cmd === "/start") {
      const st = await state(chat); st.paused = false; await saveState(st);
      await tg("sendMessage", { chat_id: chat, text: `你好! I'll send you a flashcard every hour from ${PUSH_FROM}:00 to ${PUSH_TO}:00. Answer one and the next comes right away.\n\n/lesson to focus on one lesson or topic · /stop to pause` });
      await sendCard(chat, { ahead: true });
    } else if (cmd === "/stop") {
      const st = await state(chat); st.paused = true; await saveState(st);
      await tg("sendMessage", { chat_id: chat, text: "Paused. No hourly cards until you send /start. /next still works." });
    } else if (cmd === "/lesson" || cmd === "/topic") {
      await tg("sendMessage", { chat_id: chat, text: "What do you want to practise?", reply_markup: lessonKeyboard(await allItems()) });
    } else if (cmd === "/stats") {
      await stats(chat);
    } else if (cmd === "/more") {
      await sendCard(chat, { ahead: true });
    } else {
      await sendCard(chat, { ahead: true });
    }
  } catch (e) { console.error(e); }
  return ok();
});
