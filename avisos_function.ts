// Supabase Edge Function "avisos" — manda notificaciones push (Web Push) al equipo.
// GET  -> { publicKey }  (llave pública para que el celular se suscriba)
// POST { accion: "manana" | "resumen" | "prueba" }  (lo llama el reloj con x-token, o el admin con su sesión)
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const primera = (s?: string) => {
  if (!s) return "";
  try { const o = JSON.parse(s); return typeof o === "string" ? o : Array.isArray(o) ? o[0] : (Object.values(o)[0] as string); } catch { return s; }
};
const SRK = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || primera(Deno.env.get("SUPABASE_SECRET_KEYS"));
const admin = createClient(SB_URL, SRK, { auth: { persistSession: false } });

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-token",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const json = (o: unknown, s = 200) =>
  new Response(JSON.stringify(o), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

const te = new TextEncoder();
const b64u = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (s: string) => {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
};
const concat = (...a: Uint8Array[]) => {
  const out = new Uint8Array(a.reduce((n, x) => n + x.length, 0));
  let i = 0;
  for (const x of a) { out.set(x, i); i += x.length; }
  return out;
};

async function cfg(k: string): Promise<string | null> {
  const { data } = await admin.from("avisos_config").select("v").eq("k", k).maybeSingle();
  return data?.v ?? null;
}

// Llaves VAPID: se crean solas la primera vez y se guardan en avisos_config
async function vapid() {
  let raw = await cfg("vapid");
  if (!raw) {
    const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const jwk = await crypto.subtle.exportKey("jwk", kp.privateKey);
    const pub = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
    await admin.from("avisos_config").upsert({ k: "vapid", v: JSON.stringify({ jwk, pub: b64u(pub) }) }, { onConflict: "k", ignoreDuplicates: true });
    raw = await cfg("vapid");
  }
  const { jwk, pub } = JSON.parse(raw!);
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  return { key, pub: pub as string };
}

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, len: number) {
  const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, k, len * 8));
}

// Cifrado aes128gcm (RFC 8291)
async function cifrar(p256dh: string, authSecret: string, plain: Uint8Array) {
  const uaPub = unb64u(p256dh), auth = unb64u(authSecret);
  const as = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const asPub = new Uint8Array(await crypto.subtle.exportKey("raw", as.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", uaPub, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, as.privateKey, 256));
  const ikm = await hkdf(auth, shared, concat(te.encode("WebPush: info\0"), uaPub, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, te.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, te.encode("Content-Encoding: nonce\0"), 12);
  const k = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, k, concat(plain, new Uint8Array([2]))));
  return concat(salt, new Uint8Array([0, 0, 16, 0]), new Uint8Array([65]), asPub, ct);
}

async function enviar(sub: any, msg: unknown, v: { key: CryptoKey; pub: string }) {
  const aud = new URL(sub.endpoint).origin;
  const h = b64u(te.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const p = b64u(te.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: "mailto:bioker@biokersolutions.com" })));
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, v.key, te.encode(h + "." + p)));
  const body = await cifrar(sub.keys.p256dh, sub.keys.auth, te.encode(JSON.stringify(msg)));
  const r = await fetch(sub.endpoint, {
    method: "POST",
    headers: {
      Authorization: `vapid t=${h}.${p}.${b64u(sig)}, k=${v.pub}`,
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      TTL: "86400",
      Urgency: "high",
    },
    body,
  });
  await r.body?.cancel();
  return r.status;
}

const NOMBRES: Record<string, string> = { kenneth: "Kenneth", carlos: "Carlos", eduwin: "Eduwin", leonte: "Leonte", michael: "Michael", steven: "Steven" };
const hoyPanama = () => new Date(Date.now() - 5 * 3600e3).toISOString().slice(0, 10);

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const v = await vapid();
    if (req.method === "GET") return json({ publicKey: v.pub });

    // ¿Quién llama? El reloj (x-token) o el administrador (su sesión)
    let ok = false;
    const tok = req.headers.get("x-token");
    if (tok && tok === (await cfg("token"))) ok = true;
    if (!ok) {
      const auth = req.headers.get("Authorization");
      const jwt = auth?.replace(/^Bearer\s+/i, "");
      if (jwt) {
        const { data: u } = await admin.auth.getUser(jwt);
        if (u?.user) {
          const { data: p } = await admin.from("personas").select("es_admin").eq("user_id", u.user.id).maybeSingle();
          ok = p?.es_admin === true;
        }
      }
    }
    if (!ok) return json({ error: "no autorizado" }, 401);

    const { accion = "manana", persona } = await req.json().catch(() => ({}));
    const hoy = hoyPanama();
    const { data: pend } = await admin.from("tareas").select("persona,que,prioridad,fecha").eq("estado", "pendiente").lte("fecha", hoy);
    const { data: subs } = await admin.from("suscripciones").select("endpoint,persona,sub");
    const porPersona: Record<string, any[]> = {};
    for (const t of pend ?? []) (porPersona[t.persona] ??= []).push(t);

    const envios: { persona: string; msg: any }[] = [];
    if (accion === "manana") {
      for (const [p, ts] of Object.entries(porPersona)) {
        if (p === "steven" || !ts.length) continue;
        const urg = ts.filter((t) => t.prioridad === "alta").length;
        envios.push({ persona: p, msg: {
          title: `Buenos días, ${NOMBRES[p] ?? p}`,
          body: `Tus tareas de hoy ya están listas: ${ts.length} por hacer${urg ? `, ${urg} urgente${urg > 1 ? "s" : ""}` : ""}. Toca para verlas.`,
          tag: "manana",
        } });
      }
    } else if (accion === "resumen") {
      const lineas = Object.entries(porPersona).filter(([p]) => p !== "steven")
        .map(([p, ts]) => `${NOMBRES[p] ?? p}: ${ts.length} sin marcar (${ts.slice(0, 2).map((t) => t.que).join("; ")}${ts.length > 2 ? "…" : ""})`);
      envios.push({ persona: "steven", msg: {
        title: lineas.length ? "Tareas sin marcar hoy" : "Todos marcaron sus tareas",
        body: lineas.length ? lineas.join("\n") : "No quedó nada pendiente hoy.",
        tag: "resumen",
      } });
    } else if (accion === "prueba") {
      for (const p of persona ? [persona] : Object.keys(NOMBRES)) envios.push({ persona: p, msg: { title: "Prueba de avisos", body: "Si ves esto, los avisos funcionan.", tag: "prueba" } });
    }

    const resultado: any[] = [];
    for (const e of envios) {
      for (const s of (subs ?? []).filter((s) => s.persona === e.persona)) {
        let status = 0;
        try { status = await enviar(s.sub, { ...e.msg, url: "./" }, v); } catch (_) { status = -1; }
        if (status === 404 || status === 410) await admin.from("suscripciones").delete().eq("endpoint", s.endpoint);
        resultado.push({ persona: e.persona, status });
      }
    }
    return json({ accion, avisos: envios.length, entregas: resultado });
  } catch (err) {
    return json({ error: String(err) }, 500);
  }
});
