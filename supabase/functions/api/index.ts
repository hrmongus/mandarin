import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, x-app-key, x-tg-init",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });

let appKey: string | null = null;
async function key() {
  if (!appKey) { const { data } = await sb.from("config").select("value").eq("key", "app_key").single(); appKey = data?.value ?? null; }
  return appKey;
}

// keep whichever record of each srs key was answered last, so bot answers and app answers never overwrite each other
function mergeSrs(oldSrs: Record<string, any> = {}, newSrs: Record<string, any> = {}) {
  const out: Record<string, any> = { ...oldSrs };
  for (const [k, v] of Object.entries(newSrs || {})) { const o = out[k]; if (!o || (v?.last || 0) >= (o?.last || 0)) out[k] = v; }
  return out;
}

async function upsertMany(list: any[], merge: boolean) {
  if (!list.length) return;
  let rows = list;
  if (merge) {
    const { data: cur } = await sb.from("items").select("id,data").in("id", list.map((x) => x.id));
    const m = new Map((cur || []).map((r: any) => [r.id, r.data]));
    rows = list.map((it) => { const o = m.get(it.id); return o ? { ...it, srs: mergeSrs(o.srs, it.srs) } : it; });
  }
  for (let i = 0; i < rows.length; i += 200) {
    const { error } = await sb.from("items").upsert(rows.slice(i, i + 200).map((it) => ({ id: it.id, data: it, updated_at: new Date().toISOString() })));
    if (error) throw error;
  }
}

async function sample(body: any) {
  const k = Deno.env.get("ANTHROPIC_API_KEY");
  if (!k) return json({ error: "not_granted" }, 400);
  const content: any[] = [];
  for (const im of body.images || []) content.push({ type: "image", source: { type: "base64", media_type: im.media_type, data: im.data } });
  content.push({ type: "text", text: body.prompt + "\n\nReply with only valid JSON, no prose and no code fences." });
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": k, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: Deno.env.get("ANTHROPIC_MODEL") || "claude-sonnet-5-5", max_tokens: 16000, messages: [{ role: "user", content }] }),
  });
  if (r.status === 429 || r.status === 529) return json({ error: "rate_limited" }, 429);
  if (!r.ok) return json({ error: "error", detail: (await r.text()).slice(0, 500) }, 502);
  const d = await r.json();
  const text = (d.content || []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("");
  const s = text.replace(/^[\s\S]*?(?=[\[{])/, "").replace(/```[\s\S]*$/, "").trim();
  try { return json({ result: JSON.parse(s) }); }
  catch { const m = s.match(/[\[{][\s\S]*[\]}]/); try { return json({ result: JSON.parse(m ? m[0] : "") }); } catch { return json({ error: "invalid_json" }, 502); } }
}

// class decks live in a private Storage bucket; the app gets short-lived signed links
const BUCKET = "decks";
let bucketOk = false;
async function ensureBucket() {
  if (bucketOk) return;
  const { data } = await sb.storage.getBucket(BUCKET);
  if (!data) { const { error } = await sb.storage.createBucket(BUCKET, { public: false, fileSizeLimit: "50MB" }); if (error && !/exists/i.test(error.message)) throw error; }
  bucketOk = true;
}

// Telegram Mini App login: initData is signed with the bot token; only the bot owner gets in
const enc = new TextEncoder();
async function hmac(keyBytes: Uint8Array, msg: string) {
  const k = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(msg)));
}
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
async function tgOk(init: string) {
  const token = Deno.env.get("TELEGRAM_BOT_TOKEN"); if (!init || !token) return false;
  const p = new URLSearchParams(init); const hash = p.get("hash"); if (!hash) return false; p.delete("hash");
  const dcs = [...p.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([k, v]) => `${k}=${v}`).join("\n");
  const secret = await hmac(enc.encode("WebAppData"), token);
  if (hex(await hmac(secret, dcs)) !== hash) return false;
  if (Date.now() / 1000 - Number(p.get("auth_date") || 0) > 30 * 86400) return false;
  const { data } = await sb.from("config").select("value").eq("key", "owner_chat").maybeSingle();
  try { return String(JSON.parse(p.get("user") || "{}").id) === String(data?.value); } catch { return false; }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const authed = req.headers.get("x-app-key") === (await key()) || await tgOk(req.headers.get("x-tg-init") || "");
  if (!authed) return json({ error: "unauthorized" }, 401);
  let body: any = {};
  try { body = await req.json(); } catch { return json({ error: "bad_request" }, 400); }
  try {
    switch (body.op) {
      case "list": {
        const out: any[] = [];
        for (let from = 0; ; from += 1000) {
          const { data, error } = await sb.from("items").select("data").range(from, from + 999);
          if (error) throw error;
          out.push(...data.map((r: any) => r.data).filter((d: any) => !d.hidden));
          if (data.length < 1000) break;
        }
        return json({ items: out });
      }
      case "put": await upsertMany([body.item], true); return json({ ok: true });
      case "bulk": await upsertMany(body.items || [], !!body.merge); return json({ ok: true, n: (body.items || []).length });
      case "del": { const { error } = await sb.from("items").delete().eq("id", body.id); if (error) throw error; return json({ ok: true }); }
      case "sample": return await sample(body);
      case "deck_upload": {
        await ensureBucket();
        const lesson = String(body.lesson || "Unsorted").slice(0, 80);
        const safe = String(body.name || "file").replace(/[^\w.\- ]+/g, "_").slice(-120);
        const path = `${encodeURIComponent(lesson)}/${Date.now()}-${safe}`;
        const { data, error } = await sb.storage.from(BUCKET).createSignedUploadUrl(path);
        if (error) throw error;
        return json({ path, signedUrl: data.signedUrl });
      }
      case "deck_list": {
        await ensureBucket();
        const { data: dirs, error } = await sb.storage.from(BUCKET).list("", { limit: 1000 });
        if (error) throw error;
        const files: any[] = [];
        for (const d of dirs || []) {
          if (d.id) continue; // folders only
          const { data: fl } = await sb.storage.from(BUCKET).list(d.name, { limit: 1000, sortBy: { column: "created_at", order: "desc" } });
          for (const f of fl || []) if (f.id) files.push({ path: `${d.name}/${f.name}`, lesson: decodeURIComponent(d.name), name: f.name.replace(/^\d+-/, ""), size: f.metadata?.size || 0, created: f.created_at });
        }
        return json({ files });
      }
      case "deck_url": {
        const { data, error } = await sb.storage.from(BUCKET).createSignedUrl(String(body.path), 3600);
        if (error) throw error;
        return json({ url: data.signedUrl });
      }
      case "deck_del": {
        const { error } = await sb.storage.from(BUCKET).remove([String(body.path)]);
        if (error) throw error;
        return json({ ok: true });
      }
      case "status": return json({ ok: true, ai: !!Deno.env.get("ANTHROPIC_API_KEY") });
      default: return json({ error: "bad_op" }, 400);
    }
  } catch (e) { return json({ error: "error", detail: String((e as any)?.message || e) }, 500); }
});
