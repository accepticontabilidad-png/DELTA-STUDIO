// Radar de competencia: busca en la Biblioteca de anuncios de Meta los anuncios que la competencia de
// cada cliente lleva 90 días o más pagando (si un anuncio sigue prendido tanto tiempo es porque le deja
// dinero), le pide a Claude que explique por qué funciona y cómo adaptarlo, y los guarda en un tablero
// por cliente.
//
// Por qué Apify: la API oficial de la Biblioteca de anuncios de Meta solo da anuncios de la Unión Europea
// o de política. Para México se usa el actor oficial de Apify "Facebook Ads Library Scraper"
// (apify/facebook-ads-scraper), que lee la Biblioteca pública. Cobra por anuncio (≈ USD 0.006).
// La llave va en Railway como APIFY_TOKEN.
//
// Cómo corre una búsqueda:
//  1) Se arranca el actor en Apify (no se espera: puede tardar varios minutos).
//  2) Un vigilante pregunta cada 15 s si ya terminó; si el servidor se reinicia, retoma las pendientes.
//  3) Al terminar: se quedan solo los anuncios activos con 90+ días, uno por creativo, los más viejos
//     primero; se bajan sus miniaturas (los links de Facebook caducan) y Claude los explica.
// Nada se publica ni se toca en Meta: solo se lee la Biblioteca pública.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import Anthropic from "@anthropic-ai/sdk";
import { db, DATA_DIR } from "./db.js";
import * as agencia from "./agencia.js";

db.exec(`
CREATE TABLE IF NOT EXISTS radar_competidores (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cliente_id INTEGER NOT NULL REFERENCES clientes(id),
  fuente TEXT NOT NULL,               -- link de la página de Facebook, link de la Biblioteca o palabras a buscar
  creado TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (cliente_id, fuente)
);
CREATE TABLE IF NOT EXISTS radar_busquedas (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cliente_id INTEGER NOT NULL REFERENCES clientes(id),
  estado TEXT NOT NULL,               -- buscando | analizando | lista | error
  run_id TEXT,
  fuentes TEXT,                       -- JSON: lo que se buscó
  encontrados INTEGER,                -- anuncios que regresó Apify
  aprobados INTEGER,                  -- los que llevan 90+ días
  patrones TEXT,                      -- JSON: lo que se repite entre los que funcionan
  costo_usd REAL,
  error TEXT,
  creado TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  terminado TEXT
);
CREATE TABLE IF NOT EXISTS radar_anuncios (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cliente_id INTEGER NOT NULL REFERENCES clientes(id),
  busqueda_id INTEGER REFERENCES radar_busquedas(id),
  ad_id TEXT NOT NULL,                -- id en la Biblioteca de anuncios
  pagina TEXT,
  inicio TEXT,                        -- cuándo empezó a correr (ISO)
  activo INTEGER NOT NULL DEFAULT 1,
  variantes INTEGER,                  -- cuántas versiones del mismo anuncio corren (señal de que lo escalaron)
  formato TEXT,                       -- imagen | video | carrusel
  titulo TEXT,
  texto TEXT,
  cta TEXT,
  link TEXT,
  plataformas TEXT,                   -- JSON
  imagen_url TEXT,
  video_url TEXT,
  miniatura TEXT,                     -- archivo en datos/radar
  analisis TEXT,                      -- JSON de Claude
  guardado INTEGER NOT NULL DEFAULT 0, -- 1 = está en el tablero del cliente
  visto TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  creado TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (cliente_id, ad_id)
);
`);

const CARPETA = path.join(DATA_DIR, "radar");
fs.mkdirSync(CARPETA, { recursive: true, mode: 0o700 });

export const DIAS_MINIMOS = 90;
export const MAX_COMPETIDORES = 8;
const POR_FUENTE = 25;        // anuncios que se le piden a Apify por competidor
const MAX_POR_BUSQUEDA = 12;  // los que se guardan y explica Claude en cada búsqueda
const MAX_POR_PAGINA = 4;     // para que un solo competidor no llene todo
const PRECIO_ANUNCIO = 0.0058;
const ACTOR = "apify~facebook-ads-scraper";
const APIFY = "https://api.apify.com/v2";
const MODELO = () => process.env.DELTA_MODELO_ANALISIS || process.env.DELTA_MODELO_DEPTOS || "claude-sonnet-5-5";

// Para pruebas: Apify y Claude de mentira.
let apifyFalso = null;
let explicarFalso = null;
let bajarFalso = null;
export const _dePrueba = ({ apify, explicar, bajar } = {}) => { apifyFalso = apify || null; explicarFalso = explicar || null; bajarFalso = bajar || null; };

const json = (t, d) => { try { return JSON.parse(t) ?? d; } catch { return d; } };
const texto = (x, max) => String(x ?? "").replace(/\s+\n/g, "\n").trim().slice(0, max);
const token = () => String(process.env.APIFY_TOKEN || process.env.APIFY_API_TOKEN || "").trim();
/** Una llave de Apify completa es "apify_api_" + unas 36 letras y números, sin espacios ni puntos. */
export const llaveRara = (t = token()) => Boolean(t) && !/^apify_api_[A-Za-z0-9]{20,}$/.test(t);
const AVISO_LLAVE_RARA = "La llave de Apify que está en Railway está incompleta o mal pegada (debe empezar con apify_api_ y no llevar puntos ni espacios). Cópiala de nuevo completa en Apify → Settings → API & Integrations y reemplázala en Railway (APIFY_TOKEN).";
const ahora = () => new Date().toISOString();

// =====================================================================
//  Competidores de cada cliente
// =====================================================================

/** Acepta el link de la página de Facebook, un link de la Biblioteca o palabras (nombre o tema). */
export function limpiarFuente(x) {
  let s = texto(x, 400).replace(/\s+/g, " ");
  if (!s) throw new Error("Escribe el link de Facebook del competidor o su nombre");
  if (/^(www\.)?(facebook|fb)\.com\//i.test(s)) s = `https://${s}`;
  if (/^https?:\/\//i.test(s)) {
    let u;
    try { u = new URL(s); } catch { throw new Error("Ese link no se ve bien"); }
    if (/(^|\.)instagram\.com$/i.test(u.hostname)) {
      // La Biblioteca se busca por página de Facebook: se usa el usuario de Instagram como palabra.
      const usuario = u.pathname.split("/").filter(Boolean)[0];
      if (!usuario) throw new Error("Ese link de Instagram no trae el usuario");
      return usuario;
    }
    if (!/(^|\.)(facebook|fb)\.com$/i.test(u.hostname)) throw new Error("Usa el link de su página de Facebook (o escribe su nombre)");
    u.hash = "";
    return u.toString().slice(0, 400);
  }
  return s.replace(/^@/, "").slice(0, 120);
}

/** Lo que se le manda a Apify por cada competidor. */
export function urlBusqueda(fuente) {
  if (/^https?:\/\//.test(fuente)) return fuente;
  const q = encodeURIComponent(fuente);
  return `https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=MX&q=${q}&search_type=keyword_unordered&media_type=all`;
}

export function competidores(cliente) {
  const c = agencia.clienteRequerido(cliente);
  return db.prepare("SELECT id, fuente, creado FROM radar_competidores WHERE cliente_id = ? ORDER BY id").all(c.id)
    .map((f) => ({ ...f, tipo: /^https?:\/\//.test(f.fuente) ? "pagina" : "palabras" }));
}

export function agregarCompetidor({ cliente, fuente }) {
  const c = agencia.clienteRequerido(cliente);
  const f = limpiarFuente(fuente);
  const n = db.prepare("SELECT COUNT(*) n FROM radar_competidores WHERE cliente_id = ?").get(c.id).n;
  if (n >= MAX_COMPETIDORES) throw new Error(`Máximo ${MAX_COMPETIDORES} competidores por cliente`);
  db.prepare("INSERT OR IGNORE INTO radar_competidores (cliente_id, fuente) VALUES (?, ?)").run(c.id, f);
  return competidores(c.id);
}

export function quitarCompetidor(id) {
  const f = db.prepare("SELECT cliente_id FROM radar_competidores WHERE id = ?").get(Number(id));
  if (!f) throw new Error("Ese competidor ya no está");
  db.prepare("DELETE FROM radar_competidores WHERE id = ?").run(Number(id));
  return competidores(f.cliente_id);
}

// =====================================================================
//  Apify
// =====================================================================

async function llamarApify(ruta, opciones = {}) {
  if (apifyFalso) return apifyFalso(ruta, opciones);
  const r = await fetch(`${APIFY}${ruta}`, {
    ...opciones,
    headers: { Authorization: `Bearer ${token()}`, "Content-Type": "application/json", ...(opciones.headers || {}) },
    signal: AbortSignal.timeout(60e3),
  });
  const cuerpo = await r.json().catch(() => ({}));
  if (!r.ok) {
    const tipo = cuerpo?.error?.type || "";
    console.error("[radar] apify", r.status, tipo, cuerpo?.error?.message);
    if (r.status === 401) throw new Error(llaveRara() ? AVISO_LLAVE_RARA : "Apify no reconoce la llave que está en Railway (APIFY_TOKEN). Si la cambiaste en Apify, cópiala de nuevo y reemplázala en Railway.");
    if (r.status === 402 || /usage|credit|limit|payment/i.test(tipo)) throw new Error("Tu cuenta de Apify se quedó sin crédito. Recárgala en apify.com → Billing y vuelve a buscar.");
    throw new Error("Apify no respondió bien. Intenta en unos minutos.");
  }
  return cuerpo;
}

const fechaCorte = (dias = DIAS_MINIMOS) => new Date(Date.now() - dias * 864e5).toISOString().slice(0, 10);

// =====================================================================
//  Leer lo que regresa el actor (viene a veces en camelCase y a veces con guion bajo)
// =====================================================================
const camel = (k) => k.replace(/_([a-z])/g, (_, l) => l.toUpperCase());
const campo = (o, ...ks) => {
  for (const k of ks) {
    const v = o?.[k] ?? o?.[camel(k)];
    if (v !== undefined && v !== null && v !== "") return v;
  }
  return null;
};
const sinHtml = (s) => String(s || "").replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'");
const esPlantilla = (s) => /\{\{.*\}\}/.test(String(s || "")); // los catálogos traen {{product.name}}

/** Convierte un renglón de Apify en un anuncio de DELTA (o null si no sirve). */
export function leerAnuncio(it, hoy = Date.now()) {
  if (!it || it.error) return null;
  const id = String(campo(it, "ad_archive_id", "adArchiveID") || "").replace(/\D/g, "");
  if (!id) return null;
  let inicio = campo(it, "start_date");
  inicio = typeof inicio === "number" ? new Date(inicio * 1000) : new Date(campo(it, "start_date_formatted") || inicio || NaN);
  if (Number.isNaN(inicio.getTime())) return null;
  const sn = it.snapshot || {};
  const card = (campo(sn, "cards") || []).find((c) => c && !esPlantilla(campo(c, "body"))) || null;
  const cuerpo = campo(sn, "body");
  let txt = typeof cuerpo === "string" ? cuerpo : campo(cuerpo || {}, "text") || sinHtml(cuerpo?.markup?.__html);
  if (!txt || esPlantilla(txt)) txt = card ? campo(card, "body") : "";
  const img = (campo(sn, "images") || [])[0] || {};
  const vid = (campo(sn, "videos") || [])[0] || {};
  const imagen_url = campo(img, "original_image_url", "resized_image_url")
    || campo(vid, "video_preview_image_url")
    || (card && campo(card, "original_image_url", "resized_image_url", "video_preview_image_url"))
    || null;
  const video_url = campo(vid, "video_hd_url", "video_sd_url") || (card && campo(card, "video_hd_url", "video_sd_url")) || null;
  const fmt = String(campo(sn, "display_format") || "").toUpperCase();
  const formato = fmt.includes("VIDEO") || (video_url && !fmt) ? "video" : fmt.includes("CAROUSEL") || fmt === "DCO" || fmt === "DPA" ? "carrusel" : "imagen";
  const activo = campo(it, "is_active");
  return {
    ad_id: id,
    pagina: texto(campo(it, "page_name") || campo(sn, "page_name"), 120) || "Sin nombre",
    inicio: inicio.toISOString(),
    dias: Math.floor((hoy - inicio.getTime()) / 864e5),
    activo: activo === false ? 0 : 1,
    variantes: Number(campo(it, "collation_count")) || 1,
    coleccion: String(campo(it, "collation_id") || id),
    formato,
    titulo: texto(sinHtml(campo(sn, "title") || (card && campo(card, "title"))), 200),
    texto: texto(sinHtml(txt), 2000),
    cta: texto(campo(sn, "cta_text") || (card && campo(card, "cta_text")), 60),
    link: texto(campo(sn, "link_url") || (card && campo(card, "link_url")), 500),
    plataformas: (campo(it, "publisher_platform") || []).map((p) => String(p).toLowerCase()).slice(0, 6),
    imagen_url: /^https:\/\//.test(imagen_url || "") ? imagen_url : null,
    video_url: /^https:\/\//.test(video_url || "") ? video_url : null,
  };
}

/** De todo lo que regresó Apify, los que llevan 90+ días activos: uno por creativo, los más viejos primero. */
export function elegir(items, { hoy = Date.now(), max = MAX_POR_BUSQUEDA, porPagina = MAX_POR_PAGINA } = {}) {
  const vistos = new Map();
  for (const it of items || []) {
    const a = leerAnuncio(it, hoy);
    if (!a || !a.activo || a.dias < DIAS_MINIMOS) continue;
    const prev = vistos.get(a.coleccion);
    if (!prev || a.dias > prev.dias) vistos.set(a.coleccion, { ...a, variantes: Math.max(a.variantes, prev?.variantes || 1) });
  }
  const orden = [...vistos.values()].sort((a, b) => b.dias - a.dias || b.variantes - a.variantes);
  const cuenta = {};
  const out = [];
  for (const a of orden) {
    if ((cuenta[a.pagina] = (cuenta[a.pagina] || 0) + 1) > porPagina) continue;
    out.push(a);
    if (out.length >= max) break;
  }
  return out;
}

// =====================================================================
//  Miniaturas (los links de Facebook caducan en unos días)
// =====================================================================
function tipoImagen(buf) {
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf[0] === 0x89 && buf.subarray(1, 4).toString("latin1") === "PNG") return "image/png";
  if (buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return null;
}
const EXT = { "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp" };
const NOMBRE_OK = /^[a-f0-9]{24}\.(jpg|png|webp)$/;

async function bajarImagen(url) {
  if (!url) return null;
  try {
    let buf;
    if (bajarFalso) buf = await bajarFalso(url);
    else {
      const u = new URL(url);
      if (u.protocol !== "https:" || !/(^|\.)(fbcdn\.net|facebook\.com|cdninstagram\.com)$/i.test(u.hostname)) return null;
      const r = await fetch(u, { signal: AbortSignal.timeout(20e3), redirect: "follow" });
      if (!r.ok) return null;
      buf = Buffer.from(await r.arrayBuffer());
    }
    if (!buf || buf.length < 100 || buf.length > 4 * 1024 * 1024) return null;
    const mime = tipoImagen(buf);
    if (!mime) return null;
    const nombre = crypto.randomBytes(12).toString("hex") + EXT[mime];
    fs.writeFileSync(path.join(CARPETA, nombre), buf, { mode: 0o600 });
    return { nombre, buf, mime };
  } catch { return null; }
}

// =====================================================================
//  Claude: por qué funciona cada uno
// =====================================================================
const ESQUEMA = {
  type: "object",
  properties: {
    anuncios: {
      type: "array",
      description: "Uno por cada anuncio recibido, en el mismo orden, con su número.",
      items: {
        type: "object",
        properties: {
          n: { type: "integer", description: "El número del anuncio (1, 2, 3…)" },
          por_que_funciona: { type: "string", description: "Por qué este anuncio sigue pagándose después de tantos días: la razón principal, concreta, hablando de lo que se ve y se dice (2 a 3 frases, máx. 320 caracteres)" },
          gancho: { type: "string", description: "Qué detiene el scroll: la primera imagen o la primera frase (máx. 160 caracteres)" },
          angulo: { type: "string", description: "El ángulo de venta en pocas palabras: miedo, deseo, autoridad, prueba social, urgencia, precio, curiosidad… y cómo lo usa (máx. 160 caracteres)" },
          oferta: { type: "string", description: "Qué ofrece y cómo pide la acción (cita, WhatsApp, promoción, diagnóstico gratis…). Vacío si no se ve (máx. 160 caracteres)" },
          idea_para_cliente: { type: "string", description: "Cómo adaptarlo para NUESTRO cliente sin copiarlo: una idea concreta de anuncio, con su gancho (máx. 280 caracteres)" },
        },
        required: ["n", "por_que_funciona", "gancho", "angulo", "oferta", "idea_para_cliente"],
        additionalProperties: false,
      },
    },
    patrones: {
      type: "object",
      description: "Lo que se repite entre los anuncios que más duran.",
      properties: {
        resumen: { type: "string", description: "2 a 4 frases: qué le está funcionando a la competencia y qué debería probar nuestro cliente" },
        repetir: { type: "array", items: { type: "string" }, description: "3 a 5 cosas que se repiten en los anuncios que duran (máx. 140 caracteres cada una)" },
        hueco: { type: "string", description: "Algo que nadie de la competencia está haciendo y nuestro cliente podría aprovechar (máx. 220 caracteres)" },
      },
      required: ["resumen", "repetir", "hueco"],
      additionalProperties: false,
    },
  },
  required: ["anuncios", "patrones"],
  additionalProperties: false,
};

let claude = null;
async function pedirExplicacion(ctx) {
  if (explicarFalso) return explicarFalso(ctx);
  if (!process.env.ANTHROPIC_API_KEY) return null; // sin llave se guardan igual, solo sin explicación
  claude ||= new Anthropic();
  const { c, anuncios } = ctx;
  const contenido = [];
  anuncios.forEach((a, i) => {
    if (a.img) contenido.push({ type: "image", source: { type: "base64", media_type: a.img.mime, data: a.img.buf.toString("base64") } });
    contenido.push({
      type: "text",
      text: [
        `ANUNCIO ${i + 1}${a.img ? " (la imagen de arriba)" : " (sin imagen)"} · Página: ${a.pagina} · Lleva ${a.dias} días activo · ${a.formato}${a.variantes > 1 ? ` · ${a.variantes} versiones corriendo` : ""}`,
        a.titulo ? `Título: ${a.titulo}` : "",
        a.texto ? `Texto: """${a.texto.slice(0, 1200)}"""` : "Sin texto.",
        a.cta ? `Botón: ${a.cta}` : "",
        a.link ? `Lleva a: ${a.link.slice(0, 160)}` : "",
      ].filter(Boolean).join("\n"),
    });
  });
  contenido.push({
    type: "text",
    text: `Nuestro cliente: ${c.nombre}${c.industria ? ` (${c.industria})` : ""}. Servicios: ${c.servicios || "—"}.\n\nExplica por qué cada uno de estos ${anuncios.length} anuncios de la competencia sigue funcionando y cómo adaptarlo para nuestro cliente. Entrega tu respuesta solo llamando a la herramienta explicar_anuncios.`,
  });
  const r = await claude.messages.create({
    model: MODELO(),
    max_tokens: 16000,
    system: `Eres estratega de anuncios y trafficker senior de DELTA Marketing, una agencia de marketing médico en México (clínicas, doctores, salud y bienestar).
Te paso anuncios reales de la competencia sacados de la Biblioteca de anuncios de Meta. Todos llevan 90 días o más activos: nadie paga un anuncio tanto tiempo si no le deja dinero. Tu trabajo es explicar POR QUÉ funcionan y cómo nuestro cliente puede aprovechar esa idea sin copiarla.
Reglas: español de México, cálido y directo, sin tecnicismos. Habla de lo que de verdad ves y lees. No inventes cifras ni resultados. Si algo no se alcanza a ver, dilo. Las ideas para nuestro cliente deben cuidar Meta y COFEPRIS: sin promesas de cura, sin antes/después, sin "el mejor".`,
    tools: [{ name: "explicar_anuncios", description: "Entrega por qué funciona cada anuncio y los patrones", input_schema: ESQUEMA }],
    // Sonnet 5.5 y Opus 5.5 no aceptan forzar una herramienta (dan error 400): se pide en el mensaje.
    tool_choice: { type: "auto" },
    messages: [{ role: "user", content: contenido }],
  });
  const bloque = r.content.find((b) => b.type === "tool_use");
  return bloque?.input || null;
}

const lista = (x, max, largo) => (Array.isArray(x) ? x : []).map((s) => texto(s, largo)).filter(Boolean).slice(0, max);
function limpiarExplicacion(e) {
  if (!e) return null;
  return {
    por_que_funciona: texto(e.por_que_funciona, 500),
    gancho: texto(e.gancho, 240),
    angulo: texto(e.angulo, 240),
    oferta: texto(e.oferta, 240),
    idea_para_cliente: texto(e.idea_para_cliente, 420),
  };
}
function limpiarPatrones(p) {
  if (!p) return null;
  return { resumen: texto(p.resumen, 900), repetir: lista(p.repetir, 5, 200), hueco: texto(p.hueco, 320) };
}

// =====================================================================
//  Búsqueda
// =====================================================================
const enCurso = new Set();

export async function buscar({ cliente }) {
  const c = agencia.clienteRequerido(cliente);
  if (!token() && !apifyFalso) throw new Error("Falta la llave de Apify. Ponla en Railway → DELTA-STUDIO → Variables con el nombre APIFY_TOKEN.");
  if (!apifyFalso && llaveRara()) throw new Error(AVISO_LLAVE_RARA);
  const fuentes = competidores(c.id).map((f) => f.fuente);
  if (!fuentes.length) throw new Error("Primero agrega a la competencia de este cliente (su página de Facebook o su nombre).");
  const pendiente = db.prepare("SELECT id FROM radar_busquedas WHERE cliente_id = ? AND estado IN ('buscando','analizando')").get(c.id);
  if (pendiente) throw new Error("Ya hay una búsqueda en curso para este cliente. Espera a que termine.");
  const entrada = {
    startUrls: fuentes.map((f) => ({ url: urlBusqueda(f) })),
    resultsLimit: POR_FUENTE,
    activeStatus: "active",
    onlyAdsOlderThan: fechaCorte(),
    isDetailsPerAd: false,
    includeAboutPage: false,
  };
  const run = await llamarApify(`/acts/${ACTOR}/runs`, { method: "POST", body: JSON.stringify(entrada) });
  const runId = run?.data?.id;
  if (!runId) throw new Error("Apify no arrancó la búsqueda. Intenta de nuevo.");
  const r = db.prepare("INSERT INTO radar_busquedas (cliente_id, estado, run_id, fuentes) VALUES (?, 'buscando', ?, ?)")
    .run(c.id, runId, JSON.stringify(fuentes));
  const id = Number(r.lastInsertRowid);
  seguir(id);
  return busqueda(id);
}

/** Pregunta a Apify hasta que termine (máx. 20 min) y luego procesa. */
export function seguir(id, { cada = 15e3, maximo = 20 * 60e3 } = {}) {
  if (enCurso.has(id)) return;
  enCurso.add(id);
  const empezo = Date.now();
  const vuelta = async () => {
    try {
      const b = db.prepare("SELECT * FROM radar_busquedas WHERE id = ?").get(id);
      if (!b || b.estado !== "buscando") { enCurso.delete(id); return; }
      const run = (await llamarApify(`/actor-runs/${encodeURIComponent(b.run_id)}`))?.data || {};
      const est = run.status;
      if (est === "SUCCEEDED") {
        await terminar(id, run);
        enCurso.delete(id);
        return;
      }
      if (["FAILED", "ABORTED", "TIMED-OUT"].includes(est)) {
        fallar(id, "La búsqueda en Apify no terminó bien. Intenta de nuevo; si sigue, revisa que tengas crédito en Apify.");
        enCurso.delete(id);
        return;
      }
      if (Date.now() - empezo > maximo) {
        fallar(id, "La búsqueda tardó demasiado. Intenta de nuevo con menos competidores.");
        enCurso.delete(id);
        return;
      }
    } catch (e) {
      console.error("[radar] seguir", id, e.message);
      if (Date.now() - empezo > maximo) { fallar(id, e.message); enCurso.delete(id); return; }
    }
    setTimeout(vuelta, cada).unref?.();
  };
  setTimeout(vuelta, Math.min(cada, 3e3)).unref?.();
}

function fallar(id, msg) {
  db.prepare("UPDATE radar_busquedas SET estado = 'error', error = ?, terminado = ? WHERE id = ?").run(texto(msg, 300), ahora(), id);
}

/** Ya terminó Apify: filtra, guarda, baja miniaturas y pide la explicación. */
export async function terminar(id, run = {}) {
  const b = db.prepare("SELECT * FROM radar_busquedas WHERE id = ?").get(id);
  if (!b) return null;
  const c = agencia.obtenerCliente(b.cliente_id);
  try {
    const items = [];
    if (run.defaultDatasetId) {
      for (let offset = 0; offset < 1000; offset += 250) {
        const pag = await llamarApify(`/datasets/${encodeURIComponent(run.defaultDatasetId)}/items?clean=true&format=json&limit=250&offset=${offset}`);
        const filas = Array.isArray(pag) ? pag : pag?.items || [];
        items.push(...filas);
        if (filas.length < 250) break;
      }
    }
    const elegidos = elegir(items);
    const costo = Number(run.usageTotalUsd) || Math.round(items.length * PRECIO_ANUNCIO * 100) / 100;
    db.prepare("UPDATE radar_busquedas SET estado = 'analizando', encontrados = ?, aprobados = ?, costo_usd = ? WHERE id = ?")
      .run(items.filter((x) => !x?.error).length, elegidos.length, costo, id);

    // Guardar (si ya estaba, se actualiza y se conserva su explicación y si está en el tablero)
    const prev = db.prepare("SELECT * FROM radar_anuncios WHERE cliente_id = ? AND ad_id = ?");
    const nuevos = [];
    for (const a of elegidos) {
      const p = prev.get(b.cliente_id, a.ad_id);
      let miniatura = p?.miniatura && NOMBRE_OK.test(p.miniatura) && fs.existsSync(path.join(CARPETA, p.miniatura)) ? p.miniatura : null;
      let img = null;
      if (miniatura) {
        const buf = fs.readFileSync(path.join(CARPETA, miniatura));
        img = { buf, mime: tipoImagen(buf) };
      } else {
        img = await bajarImagen(a.imagen_url);
        miniatura = img?.nombre || null;
      }
      if (p) {
        db.prepare(`UPDATE radar_anuncios SET busqueda_id = ?, pagina = ?, inicio = ?, activo = ?, variantes = ?, formato = ?, titulo = ?, texto = ?, cta = ?, link = ?,
            plataformas = ?, imagen_url = ?, video_url = ?, miniatura = ?, visto = ? WHERE id = ?`)
          .run(id, a.pagina, a.inicio, a.activo, a.variantes, a.formato, a.titulo, a.texto, a.cta, a.link, JSON.stringify(a.plataformas), a.imagen_url, a.video_url, miniatura, ahora(), p.id);
      } else {
        db.prepare(`INSERT INTO radar_anuncios (cliente_id, busqueda_id, ad_id, pagina, inicio, activo, variantes, formato, titulo, texto, cta, link, plataformas, imagen_url, video_url, miniatura)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
          .run(b.cliente_id, id, a.ad_id, a.pagina, a.inicio, a.activo, a.variantes, a.formato, a.titulo, a.texto, a.cta, a.link, JSON.stringify(a.plataformas), a.imagen_url, a.video_url, miniatura);
      }
      nuevos.push({ ...a, img: img?.mime ? img : null });
    }

    // Claude explica todos juntos (así también ve lo que se repite)
    let patrones = null;
    if (nuevos.length) {
      try {
        const r = await pedirExplicacion({ c, anuncios: nuevos });
        if (r) {
          for (const e of Array.isArray(r.anuncios) ? r.anuncios : []) {
            const a = nuevos[Number(e?.n) - 1];
            const limpio = limpiarExplicacion(e);
            if (a && limpio?.por_que_funciona) db.prepare("UPDATE radar_anuncios SET analisis = ? WHERE cliente_id = ? AND ad_id = ?").run(JSON.stringify(limpio), b.cliente_id, a.ad_id);
          }
          patrones = limpiarPatrones(r.patrones);
        }
      } catch (e) {
        console.error("[radar] claude", e.message);
      }
    }
    db.prepare("UPDATE radar_busquedas SET estado = 'lista', patrones = ?, terminado = ? WHERE id = ?").run(patrones ? JSON.stringify(patrones) : null, ahora(), id);
  } catch (e) {
    console.error("[radar] terminar", id, e.message);
    fallar(id, e.message);
  }
  return busqueda(id);
}

// =====================================================================
//  Lectura
// =====================================================================
function leerBusqueda(f) {
  if (!f) return null;
  return {
    id: f.id,
    cliente_id: f.cliente_id,
    estado: f.estado,
    fuentes: json(f.fuentes, []),
    encontrados: f.encontrados,
    aprobados: f.aprobados,
    patrones: json(f.patrones, null),
    costo_usd: f.costo_usd,
    error: f.error,
    creado: f.creado,
    terminado: f.terminado,
  };
}
export const busqueda = (id) => leerBusqueda(db.prepare("SELECT * FROM radar_busquedas WHERE id = ?").get(Number(id)));

function leerAnuncioGuardado(f) {
  const dias = f.inicio ? Math.floor((Date.now() - new Date(f.inicio).getTime()) / 864e5) : null;
  return {
    id: f.id,
    cliente_id: f.cliente_id,
    ad_id: f.ad_id,
    pagina: f.pagina,
    inicio: f.inicio,
    dias,
    activo: Boolean(f.activo),
    variantes: f.variantes || 1,
    formato: f.formato,
    titulo: f.titulo,
    texto: f.texto,
    cta: f.cta,
    link: f.link,
    plataformas: json(f.plataformas, []),
    video_url: f.video_url,
    miniatura_url: f.miniatura ? `/api/radar/anuncios/${f.id}/miniatura` : null,
    biblioteca_url: `https://www.facebook.com/ads/library/?id=${f.ad_id}`,
    analisis: json(f.analisis, null),
    guardado: Boolean(f.guardado),
    visto: f.visto,
  };
}

/** Todo lo del Radar de un cliente: competidores, última búsqueda, tablero y encontrados. */
export function tablero(cliente) {
  const c = agencia.clienteRequerido(cliente);
  const ultima = busqueda(db.prepare("SELECT id FROM radar_busquedas WHERE cliente_id = ? ORDER BY id DESC LIMIT 1").get(c.id)?.id);
  const conPatrones = ultima?.patrones ? ultima
    : busqueda(db.prepare("SELECT id FROM radar_busquedas WHERE cliente_id = ? AND patrones IS NOT NULL ORDER BY id DESC LIMIT 1").get(c.id)?.id);
  const filas = db.prepare("SELECT * FROM radar_anuncios WHERE cliente_id = ? ORDER BY guardado DESC, inicio ASC LIMIT 200").all(c.id).map(leerAnuncioGuardado);
  return {
    cliente: { id: c.id, nombre: c.nombre },
    competidores: competidores(c.id),
    ultima,
    patrones: conPatrones?.patrones || null,
    tablero: filas.filter((a) => a.guardado),
    encontrados: filas.filter((a) => !a.guardado),
  };
}

export function guardar(id, guardado) {
  const f = db.prepare("SELECT id FROM radar_anuncios WHERE id = ?").get(Number(id));
  if (!f) throw new Error("Ese anuncio ya no está");
  db.prepare("UPDATE radar_anuncios SET guardado = ? WHERE id = ?").run(guardado ? 1 : 0, f.id);
  return leerAnuncioGuardado(db.prepare("SELECT * FROM radar_anuncios WHERE id = ?").get(f.id));
}

export function borrar(id) {
  const f = db.prepare("SELECT miniatura FROM radar_anuncios WHERE id = ?").get(Number(id));
  if (!f) throw new Error("Ese anuncio ya no está");
  if (f.miniatura && NOMBRE_OK.test(f.miniatura)) fs.rmSync(path.join(CARPETA, f.miniatura), { force: true });
  db.prepare("DELETE FROM radar_anuncios WHERE id = ?").run(Number(id));
  return { ok: true };
}

export function miniatura(id) {
  const f = db.prepare("SELECT miniatura FROM radar_anuncios WHERE id = ?").get(Number(id));
  if (!f?.miniatura || !NOMBRE_OK.test(f.miniatura)) return null;
  const p = path.join(CARPETA, f.miniatura);
  return fs.existsSync(p) ? p : null;
}

/** Para DELTA en el chat: lo que le funciona a la competencia de un cliente. */
export function resumen(cliente, limite = 6) {
  const t = tablero(cliente);
  const quitar = ({ miniatura_url, video_url, plataformas, visto, ...a }) => ({ ...a, texto: (a.texto || "").slice(0, 300) });
  return {
    cliente: t.cliente.nombre,
    competidores: t.competidores.map((x) => x.fuente),
    ultima_busqueda: t.ultima ? { estado: t.ultima.estado, fecha: t.ultima.terminado || t.ultima.creado, aprobados: t.ultima.aprobados, error: t.ultima.error } : null,
    patrones: t.patrones,
    en_tablero: t.tablero.slice(0, limite).map(quitar),
    encontrados: t.encontrados.slice(0, limite).map(quitar),
  };
}

export const estado = () => ({
  apify: Boolean(token() || apifyFalso),
  apify_llave_rara: !apifyFalso && llaveRara(),
  claude: Boolean(process.env.ANTHROPIC_API_KEY || explicarFalso),
  dias_minimos: DIAS_MINIMOS,
  max_competidores: MAX_COMPETIDORES,
  costo_aprox_usd: Math.round(POR_FUENTE * PRECIO_ANUNCIO * 100) / 100, // por competidor y búsqueda
});

/** Al arrancar: retoma las búsquedas que se quedaron a medias. */
export function iniciarRadar() {
  const pendientes = db.prepare("SELECT id, estado FROM radar_busquedas WHERE estado IN ('buscando','analizando')").all();
  for (const b of pendientes) {
    if (b.estado === "analizando") db.prepare("UPDATE radar_busquedas SET estado = 'buscando' WHERE id = ?").run(b.id);
    if (token()) seguir(b.id);
    else fallar(b.id, "Se reinició DELTA y falta la llave de Apify.");
  }
}
