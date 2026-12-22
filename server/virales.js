// Laboratorio de virales: el dueño pega el link de un reel, TikTok o video de YouTube que se hizo viral y
// elige un cliente. DELTA:
//  1) Lee la publicación con Apify: los números (vistas, likes, comentarios, compartidos, guardados),
//     el texto, el video o las fotos.
//  2) Saca lo que se dice (transcripción) y unos cuadros del video (ffmpeg, igual que el Analizador).
//  3) Claude explica el patrón: el gancho, la estructura y por qué se hizo viral.
//  4) Claude lo recrea para el cliente como guion de reel o como carrusel (y luego se puede pedir el otro).
//
// Actores de Apify (la llave va en Railway como APIFY_TOKEN):
//  - Instagram: apify/instagram-scraper (≈ USD 0.003 por publicación)
//  - TikTok: clockworks/tiktok-scraper con descarga de video y subtítulos (≈ USD 0.007)
//  - YouTube: streamers/youtube-scraper con subtítulos (≈ USD 0.004)
// Nada se publica: solo se lee la publicación pública. El video se baja a un archivo temporal y se borra.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import Anthropic from "@anthropic-ai/sdk";
import { db, DATA_DIR } from "./db.js";
import * as agencia from "./agencia.js";
import * as video from "./video.js";
import * as voz from "./voz.js";
import * as habilidades from "./habilidades.js";
import { crearContenido } from "./contenido.js";
import { textoFicha } from "./estudio-reels.js";

db.exec(`
CREATE TABLE IF NOT EXISTS virales (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cliente_id INTEGER NOT NULL REFERENCES clientes(id),
  link TEXT NOT NULL,
  plataforma TEXT NOT NULL,           -- instagram | tiktok | youtube
  formato TEXT NOT NULL,              -- guion | carrusel (lo que pidió primero)
  nota TEXT,                          -- qué quiere promover el dueño con esto (opcional)
  estado TEXT NOT NULL,               -- leyendo | analizando | lista | error
  run_id TEXT,
  datos TEXT,                         -- JSON: autor, números, texto, duración…
  transcripcion TEXT,
  miniatura TEXT,                     -- archivo en datos/virales
  resultado TEXT,                     -- JSON de Claude: patrón + recreaciones
  contenido_id INTEGER,               -- si ya se mandó a Contenido
  costo_usd REAL,
  error TEXT,
  creado TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  terminado TEXT
);
`);

const CARPETA = path.join(DATA_DIR, "virales");
fs.mkdirSync(CARPETA, { recursive: true, mode: 0o700 });

export const FORMATOS = { guion: "Guion de reel", carrusel: "Carrusel" };
export const PLATAFORMAS = { instagram: "Instagram", tiktok: "TikTok", youtube: "YouTube" };
const ACTORES = {
  instagram: "apify~instagram-scraper",
  tiktok: "clockworks~tiktok-scraper",
  youtube: "streamers~youtube-scraper",
};
const COSTO_APROX = { instagram: 0.01, tiktok: 0.01, youtube: 0.01 };
const APIFY = "https://api.apify.com/v2";
const MAX_VIDEO = 150 * 1024 * 1024;
const MAX_CUADROS = 6;
const MAX_FOTOS = 8;
const MODELO = () => process.env.DELTA_MODELO_VIRALES || process.env.DELTA_MODELO_ANALISIS || process.env.DELTA_MODELO_DEPTOS || "claude-sonnet-5-5";

// Para pruebas: Apify, descargas, video y Claude de mentira.
let apifyFalso = null, bajarFalso = null, abrirFalso = null, claudeFalso = null, transcribirFalso = null;
export const _dePrueba = ({ apify, bajar, abrir, claude: cl, transcribir } = {}) => {
  apifyFalso = apify || null; bajarFalso = bajar || null; abrirFalso = abrir || null; claudeFalso = cl || null; transcribirFalso = transcribir || null;
};

const json = (t, d) => { try { return JSON.parse(t) ?? d; } catch { return d; } };
const texto = (x, max) => String(x ?? "").replace(/\r/g, "").replace(/[ \t]+\n/g, "\n").trim().slice(0, max);
const ahora = () => new Date().toISOString();
const token = () => String(process.env.APIFY_TOKEN || process.env.APIFY_API_TOKEN || "").trim();
const llaveRara = (t = token()) => Boolean(t) && !/^apify_api_[A-Za-z0-9]{20,}$/.test(t);
const num = (x) => (x === null || x === undefined || x === "" || Number.isNaN(Number(x)) ? null : Math.max(0, Math.round(Number(x))));

// =====================================================================
//  El link
// =====================================================================

/** Reconoce el link y lo deja en la forma que entiende cada actor. */
export function leerLink(x) {
  let s = String(x || "").trim().split(/\s+/).find((p) => /(instagram|tiktok|youtube|youtu\.be)/i.test(p)) || String(x || "").trim();
  if (!s) throw new Error("Pega el link del reel o video viral.");
  if (!/^https?:\/\//i.test(s)) s = `https://${s.replace(/^\/+/, "")}`;
  let u;
  try { u = new URL(s); } catch { throw new Error("Ese link no se ve bien. Cópialo de nuevo desde la app (Compartir → Copiar enlace)."); }
  const host = u.hostname.toLowerCase().replace(/^(www|m)\./, "");
  const partes = u.pathname.split("/").filter(Boolean);

  if (host === "instagram.com" || host.endsWith(".instagram.com")) {
    const i = partes.findIndex((p) => ["reel", "reels", "p", "tv"].includes(p));
    const codigo = i >= 0 ? partes[i + 1] : null;
    if (!codigo || !/^[A-Za-z0-9_-]{5,}$/.test(codigo)) throw new Error("Ese link de Instagram no es de una publicación. Abre el reel o el carrusel y copia su enlace (Compartir → Copiar enlace).");
    return { plataforma: "instagram", url: `https://www.instagram.com/p/${codigo}/`, clave: `ig:${codigo}` };
  }
  if (host === "tiktok.com" || host.endsWith(".tiktok.com")) {
    // Links cortos (vm.tiktok.com/abc) también sirven: el actor los abre.
    const corto = /^(vm|vt)\.tiktok\.com$/.test(host) || partes[0] === "t";
    const i = partes.findIndex((p) => p === "video" || p === "photo");
    const id = i >= 0 ? partes[i + 1] : null;
    if (!corto && !(id && /^\d{8,}$/.test(id))) throw new Error("Ese link de TikTok no es de un video. Abre el video y copia su enlace (Compartir → Copiar enlace).");
    u.search = ""; u.hash = "";
    return { plataforma: "tiktok", url: u.toString(), clave: id ? `tt:${id}` : `tt:${u.pathname}` };
  }
  if (host === "youtube.com" || host.endsWith(".youtube.com") || host === "youtu.be") {
    let id = null;
    if (host === "youtu.be") id = partes[0];
    else if (partes[0] === "watch") id = u.searchParams.get("v");
    else if (["shorts", "live", "embed", "v"].includes(partes[0])) id = partes[1];
    if (!id || !/^[A-Za-z0-9_-]{11}$/.test(id)) throw new Error("Ese link de YouTube no es de un video. Abre el video o el short y copia su enlace.");
    return { plataforma: "youtube", url: `https://www.youtube.com/watch?v=${id}`, clave: `yt:${id}`, short: partes[0] === "shorts" };
  }
  throw new Error("Por ahora el Laboratorio lee links de Instagram, TikTok y YouTube.");
}

/** Lo que se le manda a cada actor. */
export function entradaActor({ plataforma, url }) {
  if (plataforma === "instagram") return { directUrls: [url], resultsType: "posts", resultsLimit: 1, addParentData: false };
  if (plataforma === "tiktok") return { postURLs: [url], resultsPerPage: 1, shouldDownloadVideos: true, shouldDownloadSlideshowImages: true, shouldDownloadCovers: false, downloadSubtitlesOptions: "DOWNLOAD_SUBTITLES", commentsPerPost: 0 };
  return { startUrls: [{ url }], maxResults: 1, maxResultsShorts: 1, maxResultStreams: 0, transcriptionAndSubtitle: "ALWAYS_SUBTITLES", subtitlesLanguage: "any", subtitlesFormat: "plaintext" };
}

// =====================================================================
//  Apify
// =====================================================================
async function llamarApify(ruta, opciones = {}) {
  if (apifyFalso) return apifyFalso(ruta, opciones);
  let r;
  try {
    r = await fetch(`${APIFY}${ruta}`, {
      ...opciones,
      headers: { Authorization: `Bearer ${token()}`, "Content-Type": "application/json", ...(opciones.headers || {}) },
      signal: AbortSignal.timeout(90e3),
    });
  } catch {
    throw new Error("No pude conectarme con Apify. Intenta en unos minutos.");
  }
  const cuerpo = await r.json().catch(() => ({}));
  if (!r.ok) {
    const tipo = cuerpo?.error?.type || "";
    console.error("[virales] apify", r.status, tipo, cuerpo?.error?.message);
    if (r.status === 401) throw new Error(llaveRara() ? "La llave de Apify que está en Railway está incompleta o mal pegada (debe empezar con apify_api_). Cópiala completa en Apify → Settings → API & Integrations y reemplázala en Railway (APIFY_TOKEN)." : "Apify no reconoce la llave que está en Railway (APIFY_TOKEN). Si la cambiaste en Apify, cópiala de nuevo y reemplázala en Railway.");
    if (r.status === 402 || /usage|credit|limit|payment/i.test(tipo)) throw new Error("Tu cuenta de Apify se quedó sin crédito este mes. Recárgala en apify.com → Billing o espera al siguiente mes.");
    throw new Error("Apify no respondió bien. Intenta en unos minutos.");
  }
  return cuerpo;
}

// =====================================================================
//  Lo que regresa cada actor → una sola forma
// =====================================================================
const primero = (...xs) => xs.find((x) => x !== undefined && x !== null && x !== "") ?? null;

function segundos(d) {
  if (typeof d === "number") return Math.round(d);
  const m = /^(\d+):(\d+)(?::(\d+))?$/.exec(String(d || "").trim());
  if (!m) return null;
  return m[3] !== undefined ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : Number(m[1]) * 60 + Number(m[2]);
}

/** Subtítulos de YouTube: primero español escrito por personas, luego los automáticos (idioma original), luego lo que haya. */
export function elegirSubtitulos(lista) {
  const subs = (Array.isArray(lista) ? lista : []).filter((s) => s && String(s.plaintext || "").trim().length > 20);
  if (!subs.length) return "";
  const es = (s) => /^es/i.test(s.language || "");
  const s = subs.find((x) => es(x) && x.type !== "auto_generated") || subs.find((x) => x.type === "auto_generated") || subs.find(es) || subs[0];
  return limpiarSubtitulos(s.plaintext);
}

/** Quita marcas de tiempo, [Música], ♪ y renglones repetidos. */
export function limpiarSubtitulos(t) {
  const lineas = String(t || "")
    .replace(/^WEBVTT.*$/m, "")
    .split(/\n+/)
    .map((l) => l.replace(/^\d+$/, "").replace(/\d{1,2}:\d{2}(:\d{2})?[.,]\d{3}\s*-->.*$/, "").replace(/<[^>]+>/g, "").replace(/\[[^\]]*\]/g, "").replace(/♪/g, "").trim())
    .filter(Boolean);
  const out = [];
  for (const l of lineas) if (out[out.length - 1] !== l) out.push(l);
  return out.join(" ").replace(/\s+/g, " ").trim().slice(0, 8000);
}

/** Convierte el renglón del actor en los datos de DELTA. */
export function leerPublicacion(plataforma, it) {
  if (!it || it.error || it.errorDescription) return null;
  if (plataforma === "instagram") {
    const hijos = Array.isArray(it.childPosts) ? it.childPosts : [];
    const tipo = it.type === "Sidecar" || hijos.length > 1 ? "carrusel" : it.type === "Video" || it.videoUrl ? "video" : "imagen";
    const fotos = tipo === "carrusel"
      ? hijos.map((h) => h.displayUrl).filter(Boolean)
      : [it.displayUrl].filter(Boolean);
    return {
      plataforma, tipo,
      autor: texto(it.ownerUsername, 80), autor_nombre: texto(it.ownerFullName, 120), seguidores: null,
      vistas: num(primero(it.videoPlayCount, it.videoViewCount, it.igPlayCount)),
      likes: num(it.likesCount >= 0 ? it.likesCount : null), comentarios: num(it.commentsCount), compartidos: null, guardados: null,
      duracion: segundos(it.videoDuration), fecha: it.timestamp || null,
      titulo: "", texto: texto(it.caption, 3000),
      musica: texto([it.musicInfo?.song_name, it.musicInfo?.artist_name].filter(Boolean).join(" · "), 160),
      link: it.url || null,
      video_url: it.videoUrl || null,
      // Instagram a veces da el video sin sonido (DASH) y el audio aparte.
      audio_url: it.audioUrl || null,
      fotos: fotos.slice(0, MAX_FOTOS),
      portada: it.displayUrl || null,
      subtitulos: "",
    };
  }
  if (plataforma === "tiktok") {
    const vm = it.videoMeta || {};
    const subsLinks = (vm.subtitleLinks || []).filter((s) => s?.downloadLink);
    const sub = subsLinks.find((s) => /^spa|^es/i.test(s.language || "")) || subsLinks[0] || null;
    const fotos = (it.slideshowImageLinks || it.imagePost?.images || [])
      .map((x) => (typeof x === "string" ? x : x?.downloadLink || x?.tiktokLink || x?.imageURL?.urlList?.[0]))
      .filter(Boolean);
    const esFotos = Boolean(it.isSlideshow) && fotos.length > 0;
    return {
      plataforma, tipo: esFotos ? "carrusel" : "video",
      autor: texto(it.authorMeta?.name, 80), autor_nombre: texto(it.authorMeta?.nickName, 120), seguidores: num(it.authorMeta?.fans),
      vistas: num(it.playCount), likes: num(it.diggCount), comentarios: num(it.commentCount), compartidos: num(it.shareCount), guardados: num(it.collectCount),
      duracion: num(vm.duration), fecha: it.createTimeISO || null,
      titulo: "", texto: texto(it.text, 3000),
      musica: texto([it.musicMeta?.musicName, it.musicMeta?.musicAuthor].filter(Boolean).join(" · "), 160),
      link: it.webVideoUrl || null,
      video_url: esFotos ? null : primero(vm.downloadAddr, (it.mediaUrls || [])[0]),
      fotos: fotos.slice(0, MAX_FOTOS),
      portada: primero(vm.coverUrl, vm.originalCoverUrl),
      subtitulos_url: sub?.downloadLink || null,
      subtitulos: "",
    };
  }
  // youtube
  return {
    plataforma, tipo: "video",
    autor: texto(it.channelUsername || it.channelName, 80), autor_nombre: texto(it.channelName, 120), seguidores: num(it.numberOfSubscribers),
    vistas: num(it.viewCount), likes: num(it.likes), comentarios: num(it.commentsCount), compartidos: null, guardados: null,
    duracion: segundos(it.duration), fecha: it.date || null,
    titulo: texto(it.title, 300), texto: texto(it.text, 2500),
    musica: "",
    link: it.url || null,
    video_url: null,
    fotos: [],
    portada: it.thumbnailUrl || null,
    subtitulos: elegirSubtitulos(it.subtitles),
    es_short: it.type === "shorts" || it.type === "short",
  };
}

/** Lo que dicen los números (lo calcula DELTA, no Claude). */
export function metricas(d) {
  const inter = ["likes", "comentarios", "compartidos", "guardados"].reduce((s, k) => s + (d[k] || 0), 0);
  const out = { interacciones: inter };
  if (d.vistas) out.interaccion_pct = Math.round((inter / d.vistas) * 1000) / 10;
  if (d.vistas && d.seguidores) out.veces_seguidores = Math.round((d.vistas / d.seguidores) * 10) / 10;
  if (d.vistas && d.compartidos) out.compartidos_por_mil = Math.round((d.compartidos / d.vistas) * 10000) / 10;
  if (d.vistas && d.guardados) out.guardados_por_mil = Math.round((d.guardados / d.vistas) * 10000) / 10;
  if (d.fecha) {
    const dias = Math.max(1, Math.round((Date.now() - new Date(d.fecha).getTime()) / 864e5));
    if (Number.isFinite(dias)) { out.dias = dias; if (d.vistas) out.vistas_por_dia = Math.round(d.vistas / dias); }
  }
  return out;
}

// =====================================================================
//  Descargas
// =====================================================================
const HOSTS_OK = /(^|\.)(cdninstagram\.com|fbcdn\.net|tiktokcdn\.com|tiktokcdn-us\.com|tiktokcdn-eu\.com|tiktokv\.com|ibyteimg\.com|ibytedtos\.com|byteoversea\.com|muscdn\.com|ytimg\.com|ggpht\.com|googleusercontent\.com|apify\.com)$/i;

function revisarUrl(url) {
  const u = new URL(url);
  if (u.protocol !== "https:" || !HOSTS_OK.test(u.hostname)) throw new Error("host no permitido");
  return u;
}
const conLlave = (u) => (/(^|\.)apify\.com$/i.test(u.hostname) && token() ? { Authorization: `Bearer ${token()}` } : {});

/** Baja algo chico a memoria (fotos, subtítulos). */
async function bajar(url, max = 6 * 1024 * 1024) {
  if (!url) return null;
  try {
    if (bajarFalso) return await bajarFalso(url);
    const u = revisarUrl(url);
    const r = await fetch(u, { headers: conLlave(u), signal: AbortSignal.timeout(30e3), redirect: "follow" });
    if (!r.ok) return null;
    const buf = Buffer.from(await r.arrayBuffer());
    return buf.length && buf.length <= max ? buf : null;
  } catch { return null; }
}

/** Baja el video a un archivo temporal (se borra al terminar). */
async function bajarVideo(url) {
  const ruta = path.join(os.tmpdir(), `delta-viral-${crypto.randomBytes(8).toString("hex")}`);
  if (bajarFalso) { const b = await bajarFalso(url); if (!b) return null; fs.writeFileSync(ruta, b, { mode: 0o600 }); return ruta; }
  try {
    const u = revisarUrl(url);
    const r = await fetch(u, { headers: conLlave(u), signal: AbortSignal.timeout(120e3), redirect: "follow" });
    if (!r.ok || !r.body) return null;
    if (Number(r.headers.get("content-length")) > MAX_VIDEO) return null;
    let largo = 0;
    const cuenta = new TransformStream({ transform(trozo, ctl) { largo += trozo.length; if (largo > MAX_VIDEO) ctl.error(new Error("muy grande")); else ctl.enqueue(trozo); } });
    await pipeline(Readable.fromWeb(r.body.pipeThrough(cuenta)), fs.createWriteStream(ruta, { mode: 0o600 }));
    return ruta;
  } catch (e) {
    console.error("[virales] bajar video", e.message);
    fs.rmSync(ruta, { force: true });
    return null;
  }
}

function tipoImagen(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf[0] === 0x89 && buf.subarray(1, 4).toString("latin1") === "PNG") return "image/png";
  if (buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return null;
}
const EXT = { "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp" };
const NOMBRE_OK = /^[a-f0-9]{24}\.(jpg|png|webp)$/;
const desdeDataUrl = (d) => Buffer.from(String(d).replace(/^data:[^;]+;base64,/, ""), "base64");

/** Cuadros, fotos y transcripción de la publicación. */
async function sacarMedios(d) {
  const imagenes = []; // { buf, mime }
  let transcripcion = "";
  let como = ""; // de dónde salió la transcripción
  let duracion = d.duracion;
  const meter = (buf) => { const mime = tipoImagen(buf); if (mime && buf.length < 4.5 * 1024 * 1024) imagenes.push({ buf, mime }); };

  // Subtítulos de TikTok primero: son gratis y vienen en el idioma original.
  if (!d.subtitulos && d.subtitulos_url) {
    const b = await bajar(d.subtitulos_url, 2 * 1024 * 1024);
    if (b) d.subtitulos = limpiarSubtitulos(b.toString("utf8"));
  }
  if (d.tipo === "video" && d.video_url) {
    const ruta = await bajarVideo(d.video_url);
    if (ruta) {
      try {
        const oido = Boolean(transcribirFalso) || voz.estadoVoz().oido;
        const v = abrirFalso ? await abrirFalso(ruta) : await video.abrirVideo(ruta, { cuadros: true, audio: oido, max_cuadros: MAX_CUADROS });
        for (const c of v.cuadros || []) meter(desdeDataUrl(c));
        if (v.duracion) duracion = v.duracion;
        if (v.mp3 && !d.subtitulos) {
          try {
            transcripcion = (transcribirFalso ? await transcribirFalso(v.mp3) : (await voz.transcribir(v.mp3)).texto) || "";
            if (transcripcion) como = "audio";
          } catch (e) { console.error("[virales] transcribir", e.message); }
        }
      } catch (e) {
        console.error("[virales] abrir video", e.message);
      } finally {
        fs.rmSync(ruta, { force: true });
      }
    }
  }
  // Instagram: si el video vino sin sonido, el audio viene aparte (M4A).
  if (!transcripcion && !d.subtitulos && d.audio_url && (transcribirFalso || voz.estadoVoz().oido)) {
    const audio = await bajar(d.audio_url, 24 * 1024 * 1024);
    if (audio) {
      try {
        transcripcion = (transcribirFalso ? await transcribirFalso(audio) : (await voz.transcribir(audio)).texto) || "";
        if (transcripcion) como = "audio";
      } catch (e) { console.error("[virales] transcribir audio", e.message); }
    }
  }
  if (!imagenes.length) {
    for (const url of (d.fotos?.length ? d.fotos : [d.portada]).filter(Boolean).slice(0, MAX_FOTOS)) {
      const b = await bajar(url);
      if (b) meter(b);
    }
  }
  if (!imagenes.length && d.portada && d.fotos?.length) { const b = await bajar(d.portada); if (b) meter(b); }

  if (!transcripcion && d.subtitulos) { transcripcion = d.subtitulos; como = "subtitulos"; }
  return { imagenes, transcripcion: texto(transcripcion, 8000), como, duracion };
}

// =====================================================================
//  Habilidades del dueño que sirven aquí (su método de guiones y carruseles, y la marca del cliente)
// =====================================================================
const MAX_HABILIDAD = 9000;
const sinAcentos = (s) => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

export function habilidadesPara(c, formato) {
  let lista = [];
  try { lista = habilidades.activas(); } catch { return []; }
  const usar = [];
  const metodo = formato === "carrusel"
    ? lista.find((h) => /carrusel-viral/i.test(h.nombre)) || lista.find((h) => /carrusel/i.test(h.nombre) && !/render|higgsfield/i.test(h.nombre))
    : lista.find((h) => /^guionizacion-formula/i.test(h.nombre)) || lista.find((h) => /guion/i.test(h.nombre) && !/corrector|historia/i.test(h.nombre));
  if (metodo) usar.push(metodo.nombre);
  // Marca del cliente: una habilidad "marca-…" que lleve alguna palabra de su nombre
  const palabras = sinAcentos(c?.nombre).split(/[^a-z0-9]+/).filter((p) => p.length >= 4 && !["clinica", "doctor", "doctora", "centro", "consultorio"].includes(p));
  const marca = lista.find((h) => /marca/i.test(h.nombre) && palabras.some((p) => sinAcentos(h.nombre).includes(p)));
  if (marca) usar.push(marca.nombre);
  const ganchos = lista.find((h) => /evaluador-ganchos/i.test(h.nombre));
  if (ganchos) usar.push(ganchos.nombre);
  const lista2 = usar.map((nombre) => {
    try { return { nombre, texto: habilidades.leer(nombre).slice(0, MAX_HABILIDAD) }; } catch { return null; }
  }).filter(Boolean);
  // La ficha de marca del cliente (Estudio de reels) va primero: es lo más específico de su voz
  let ficha = "";
  try { ficha = textoFicha(c?.id); } catch { ficha = ""; }
  return ficha ? [{ nombre: "ficha-de-marca", texto: ficha }, ...lista2] : lista2;
}

// =====================================================================
//  Claude
// =====================================================================
const ESQUEMA_GUION = {
  type: "object",
  description: "Guion de reel para el cliente, listo para grabar.",
  properties: {
    titulo: { type: "string", description: "Nombre corto de la pieza (máx. 80 caracteres)" },
    duracion: { type: "string", description: "Duración sugerida, ej. \"30 a 40 segundos\"" },
    gancho: { type: "string", description: "Lo que se dice en los primeros 3 segundos, palabra por palabra" },
    gancho_pantalla: { type: "string", description: "El texto grande en pantalla durante el gancho (máx. 70 caracteres)" },
    escenas: {
      type: "array",
      description: "De 4 a 9 escenas en orden, incluyendo el gancho y el cierre",
      items: {
        type: "object",
        properties: {
          tiempo: { type: "string", description: "ej. 0-3 s" },
          se_ve: { type: "string", description: "La toma: quién, dónde, encuadre, movimiento (máx. 200 caracteres)" },
          se_dice: { type: "string", description: "Lo que se dice, palabra por palabra" },
          texto_pantalla: { type: "string", description: "Texto en pantalla (vacío si no hay)" },
        },
        required: ["tiempo", "se_ve", "se_dice", "texto_pantalla"],
        additionalProperties: false,
      },
    },
    cta: { type: "string", description: "La llamada a la acción final, lista para decir" },
    caption: { type: "string", description: "El texto de la publicación, listo para pegar (con saltos de línea)" },
    hashtags: { type: "array", items: { type: "string" }, description: "3 a 8 hashtags sin espacios" },
    consejos_grabacion: { type: "array", items: { type: "string" }, description: "2 a 4 consejos concretos para grabarlo (luz, ritmo de cortes, subtítulos, audio)" },
    riesgos: { type: "array", items: { type: "string" }, description: "Lo que COFEPRIS o Meta podrían observar en ESTE guion y cómo se cuidó. Vacío si no aplica." },
  },
  required: ["titulo", "duracion", "gancho", "gancho_pantalla", "escenas", "cta", "caption", "hashtags", "consejos_grabacion", "riesgos"],
  additionalProperties: false,
};

const ESQUEMA_CARRUSEL = {
  type: "object",
  description: "Carrusel para el cliente, listo para diseñar.",
  properties: {
    titulo: { type: "string", description: "Nombre corto de la pieza (máx. 80 caracteres)" },
    slides: {
      type: "array",
      description: "De 5 a 10 láminas en orden. La 1 es el gancho y la última la llamada a la acción.",
      items: {
        type: "object",
        properties: {
          titulo: { type: "string", description: "Texto grande de la lámina (máx. 70 caracteres)" },
          texto: { type: "string", description: "Texto de apoyo (máx. 220 caracteres; vacío si la lámina es solo título)" },
          visual: { type: "string", description: "Qué se ve: foto, ícono, gráfica, colores (máx. 160 caracteres)" },
        },
        required: ["titulo", "texto", "visual"],
        additionalProperties: false,
      },
    },
    cta: { type: "string", description: "La llamada a la acción final" },
    caption: { type: "string", description: "El texto de la publicación, listo para pegar (con saltos de línea)" },
    hashtags: { type: "array", items: { type: "string" }, description: "3 a 8 hashtags sin espacios" },
    riesgos: { type: "array", items: { type: "string" }, description: "Lo que COFEPRIS o Meta podrían observar en ESTE carrusel y cómo se cuidó. Vacío si no aplica." },
  },
  required: ["titulo", "slides", "cta", "caption", "hashtags", "riesgos"],
  additionalProperties: false,
};

const ESQUEMA_PATRON = {
  type: "object",
  properties: {
    titular: { type: "string", description: "Por qué se hizo viral, en una frase directa (máx. 120 caracteres)" },
    por_que: { type: "string", description: "2 a 4 frases: qué hace que la gente lo vea completo, lo comparta o lo guarde. Habla de lo que de verdad se ve y se dice." },
    lectura_numeros: { type: "string", description: "1 o 2 frases sobre lo que dicen SUS números (vistas contra seguidores, compartidos, guardados, comentarios). Vacío si no hay números." },
    gancho: {
      type: "object",
      properties: {
        texto: { type: "string", description: "Lo que se ve y se dice en los primeros 3 segundos (o la primera lámina), tal cual" },
        tipo: { type: "string", description: "Tipo de gancho en 1 a 4 palabras: pregunta, dato que sorprende, error común, mito, historia, POV, lista, antes de…, polémica, curiosidad…" },
        por_que: { type: "string", description: "Por qué detiene el scroll (máx. 220 caracteres)" },
      },
      required: ["texto", "tipo", "por_que"],
      additionalProperties: false,
    },
    estructura: {
      type: "array",
      description: "3 a 7 partes en orden (ej. Gancho, Problema, Giro, Prueba, Cierre)",
      items: {
        type: "object",
        properties: { parte: { type: "string", description: "Nombre de la parte y su tiempo si es video, ej. \"Gancho (0-3 s)\"" }, que_pasa: { type: "string", description: "Qué pasa ahí (máx. 220 caracteres)" } },
        required: ["parte", "que_pasa"],
        additionalProperties: false,
      },
    },
    formula: { type: "string", description: "El patrón replicable en una línea, ej. \"Error común + por qué pasa + qué hacer + invitación a guardar\"" },
    emocion: { type: "string", description: "La emoción principal que mueve (curiosidad, miedo, alivio, risa, identificación…) en pocas palabras" },
    recursos: { type: "array", items: { type: "string" }, description: "3 a 6 recursos de forma que ayudan: subtítulos grandes, cortes cada 2 s, mirada a cámara, audio en tendencia, texto en pantalla…" },
  },
  required: ["titular", "por_que", "lectura_numeros", "gancho", "estructura", "formula", "emocion", "recursos"],
  additionalProperties: false,
};

const PERSONA = `Eres estratega de contenido y guionista senior de DELTA Marketing, una agencia de marketing médico en México (clínicas, doctores, salud y bienestar). Tu especialidad es desarmar contenido viral (reels, TikToks, shorts y carruseles) para encontrar el patrón que lo hizo funcionar y recrearlo para un cliente sin copiarlo: misma estructura y misma emoción, tema y voz del cliente.
Reglas: español de México, cálido y directo, sin tecnicismos. Habla de lo que de verdad ves y lees. No inventes cifras, estudios ni resultados del cliente. Si algo no se alcanza a ver o no hay transcripción, dilo y trabaja con lo que hay.
Clientes de salud: cuida COFEPRIS y las reglas de Meta. Nada de promesas de cura o de resultados garantizados, nada de antes/después, nada de "el mejor" o superlativos, nada de precios o promociones inventadas, nada de mostrar pacientes identificables sin consentimiento, y recomienda incluir cédula profesional cuando el que habla es el doctor. Si el viral original hace algo de eso, recréalo de forma segura y dilo en riesgos.`;

const ESMEDICO = /m[eé]dic|salud|cl[ií]nic|doctor|dra?\.|dental|dentist|ginec|cardi|ortop|derma|nutri|psic|hospital|endometr|fertil|est[eé]tic|odont|pediatr|oftalm|fisio|urolog|cirug/i;

function bloqueDatos({ c, d, met, transcripcion, como, nota, imagenes }) {
  const n = (x) => (x === null || x === undefined ? null : Number(x).toLocaleString("es-MX"));
  const numeros = [
    d.vistas !== null ? `${n(d.vistas)} vistas` : "",
    d.likes !== null ? `${n(d.likes)} likes` : "",
    d.comentarios !== null ? `${n(d.comentarios)} comentarios` : "",
    d.compartidos !== null ? `${n(d.compartidos)} compartidos` : "",
    d.guardados !== null ? `${n(d.guardados)} guardados` : "",
    d.seguidores ? `la cuenta tiene ${n(d.seguidores)} seguidores` : "",
    met.veces_seguidores ? `las vistas son ${met.veces_seguidores} veces sus seguidores` : "",
    met.interaccion_pct !== undefined ? `interacción ${met.interaccion_pct}% de las vistas` : "",
    met.dias ? `publicado hace ${met.dias} días` : "",
  ].filter(Boolean).join(" · ");
  return [
    `PUBLICACIÓN VIRAL de ${PLATAFORMAS[d.plataforma]}${d.autor ? ` de @${d.autor}${d.autor_nombre && d.autor_nombre !== d.autor ? ` (${d.autor_nombre})` : ""}` : ""}. Es ${d.tipo === "carrusel" ? `un CARRUSEL de fotos${imagenes ? ` (te mando ${imagenes} en orden)` : ""}` : `un VIDEO${d.duracion ? ` de ${d.duracion} segundos` : ""}${imagenes ? ` (te mando ${imagenes} cuadros en orden; el primero es lo que se ve al hacer scroll)` : ""}`}.`,
    numeros ? `Números: ${numeros}.` : "No hay números disponibles.",
    d.titulo ? `Título: ${d.titulo}` : "",
    d.texto ? `Texto de la publicación:\n"""${d.texto.slice(0, 2000)}"""` : "",
    d.musica ? `Audio: ${d.musica}` : "",
    transcripcion ? `Lo que se dice en el video${como === "subtitulos" ? " (subtítulos)" : ""}:\n"""${transcripcion.slice(0, 6000)}"""` : d.tipo === "video" ? "No hay transcripción de lo que se dice: trabaja con los cuadros, el texto y los números." : "",
    `NUESTRO CLIENTE: ${c.nombre}${c.industria ? ` (${c.industria})` : ""}. Servicios: ${c.servicios || "—"}.${ESMEDICO.test(`${c.nombre} ${c.industria || ""} ${c.servicios || ""}`) ? " Es del área de la salud: COFEPRIS aplica." : ""}`,
    nota ? `Lo que quiere el dueño con esta pieza: ${nota}` : "",
  ].filter(Boolean).join("\n\n");
}

let claude = null;
function cliente() {
  if (!process.env.ANTHROPIC_API_KEY) throw new Error("Falta la llave de Claude (ANTHROPIC_API_KEY) en Railway para que DELTA analice el viral.");
  claude ||= new Anthropic();
  return claude;
}

/** Saca el patrón y lo recrea en el formato pedido. */
async function pedirAnalisis(ctx) {
  if (claudeFalso) return claudeFalso({ ...ctx, tipo: "analisis" });
  const { formato, imagenes, habs } = ctx;
  const esquema = {
    type: "object",
    properties: { patron: ESQUEMA_PATRON, recreacion: formato === "carrusel" ? ESQUEMA_CARRUSEL : ESQUEMA_GUION },
    required: ["patron", "recreacion"],
    additionalProperties: false,
  };
  const r = await cliente().messages.create({
    model: MODELO(),
    max_tokens: 16000,
    system: `${PERSONA}${habs.length ? `\n\nEl dueño trabaja con estas guías propias. Síguelas para recrear (método, estructura y marca), adaptadas a este viral:\n\n${habs.map((h) => h.texto).join("\n\n---\n\n")}` : ""}`,
    tools: [{ name: "entregar_laboratorio", description: "Entrega el patrón del viral y su recreación para el cliente", input_schema: esquema }],
    // Sonnet 5.5 y Opus 5.5 no aceptan forzar una herramienta (dan error 400): se pide en el mensaje.
    tool_choice: { type: "auto" },
    messages: [{
      role: "user",
      content: [
        ...imagenes.map((x) => ({ type: "image", source: { type: "base64", media_type: x.mime, data: x.buf.toString("base64") } })),
        { type: "text", text: `${bloqueDatos({ ...ctx, imagenes: imagenes.length })}\n\n1) Desarma este viral: por qué funcionó, su gancho, su estructura y la fórmula que se puede repetir.\n2) Recréalo para nuestro cliente como ${formato === "carrusel" ? "un CARRUSEL de Instagram" : "un GUION DE REEL"}: misma fórmula y misma emoción, con el tema, los servicios y la voz del cliente. No lo copies palabra por palabra.\n\nEntrega tu respuesta solo llamando a la herramienta entregar_laboratorio.` },
      ],
    }],
  });
  const b = r.content.find((x) => x.type === "tool_use");
  if (!b) throw new Error("DELTA no pudo analizar este viral. Intenta de nuevo.");
  return b.input;
}

/** Recrea en el otro formato usando el patrón que ya se sacó. */
async function pedirRecreacion(ctx) {
  if (claudeFalso) return claudeFalso({ ...ctx, tipo: "recreacion" });
  const { formato, patron, imagen, habs } = ctx;
  const r = await cliente().messages.create({
    model: MODELO(),
    max_tokens: 16000,
    system: `${PERSONA}${habs.length ? `\n\nEl dueño trabaja con estas guías propias. Síguelas para recrear (método, estructura y marca):\n\n${habs.map((h) => h.texto).join("\n\n---\n\n")}` : ""}`,
    tools: [{ name: "entregar_recreacion", description: "Entrega la recreación para el cliente", input_schema: { type: "object", properties: { recreacion: formato === "carrusel" ? ESQUEMA_CARRUSEL : ESQUEMA_GUION }, required: ["recreacion"], additionalProperties: false } }],
    tool_choice: { type: "auto" },
    messages: [{
      role: "user",
      content: [
        ...(imagen ? [{ type: "image", source: { type: "base64", media_type: imagen.mime, data: imagen.buf.toString("base64") } }] : []),
        { type: "text", text: `${bloqueDatos({ ...ctx, imagenes: imagen ? 1 : 0 })}\n\nYa desarmaste este viral:\n${JSON.stringify(patron)}\n\nAhora recréalo para nuestro cliente como ${formato === "carrusel" ? "un CARRUSEL de Instagram" : "un GUION DE REEL"}: misma fórmula y misma emoción, con el tema y la voz del cliente. Entrégalo solo llamando a la herramienta entregar_recreacion.` },
      ],
    }],
  });
  const b = r.content.find((x) => x.type === "tool_use");
  if (!b) throw new Error("DELTA no pudo recrear el viral. Intenta de nuevo.");
  return b.input;
}

// =====================================================================
//  Limpieza de lo que regresa Claude
// =====================================================================
const lista = (x, max, largo) => (Array.isArray(x) ? x : []).map((s) => texto(s, largo)).filter(Boolean).slice(0, max);

export function limpiarPatron(p = {}) {
  return {
    titular: texto(p.titular, 180),
    por_que: texto(p.por_que, 900),
    lectura_numeros: texto(p.lectura_numeros, 400),
    gancho: { texto: texto(p.gancho?.texto, 400), tipo: texto(p.gancho?.tipo, 60), por_que: texto(p.gancho?.por_que, 320) },
    estructura: (Array.isArray(p.estructura) ? p.estructura : []).map((e) => ({ parte: texto(e?.parte, 80), que_pasa: texto(e?.que_pasa, 320) })).filter((e) => e.parte || e.que_pasa).slice(0, 8),
    formula: texto(p.formula, 240),
    emocion: texto(p.emocion, 80),
    recursos: lista(p.recursos, 6, 160),
  };
}

export function limpiarRecreacion(r = {}, formato) {
  const comun = {
    titulo: texto(r.titulo, 120),
    cta: texto(r.cta, 300),
    caption: texto(r.caption, 2200),
    hashtags: lista(r.hashtags, 10, 40).map((h) => `#${h.replace(/^#+/, "").replace(/\s+/g, "")}`),
    riesgos: lista(r.riesgos, 6, 300),
  };
  if (formato === "carrusel") {
    return {
      ...comun,
      slides: (Array.isArray(r.slides) ? r.slides : []).map((s) => ({ titulo: texto(s?.titulo, 120), texto: texto(s?.texto, 320), visual: texto(s?.visual, 240) })).filter((s) => s.titulo || s.texto).slice(0, 12),
    };
  }
  return {
    ...comun,
    duracion: texto(r.duracion, 40),
    gancho: texto(r.gancho, 300),
    gancho_pantalla: texto(r.gancho_pantalla, 100),
    escenas: (Array.isArray(r.escenas) ? r.escenas : []).map((e) => ({ tiempo: texto(e?.tiempo, 20), se_ve: texto(e?.se_ve, 300), se_dice: texto(e?.se_dice, 600), texto_pantalla: texto(e?.texto_pantalla, 120) })).filter((e) => e.se_ve || e.se_dice).slice(0, 12),
    consejos_grabacion: lista(r.consejos_grabacion, 5, 240),
  };
}

// =====================================================================
//  Flujo
// =====================================================================
const enCurso = new Set();
const fila = (id) => db.prepare("SELECT * FROM virales WHERE id = ?").get(Number(id));

function fallar(id, msg) {
  db.prepare("UPDATE virales SET estado = 'error', error = ?, terminado = ? WHERE id = ?").run(texto(msg, 400), ahora(), id);
}

/** Empieza: valida, guarda y arranca en segundo plano. Regresa enseguida. */
export async function crear({ link, cliente: cl, formato, nota } = {}) {
  const l = leerLink(link);
  const c = agencia.clienteRequerido(cl);
  const f = FORMATOS[formato] ? formato : "guion";
  if (!token() && !apifyFalso) throw new Error("Falta la llave de Apify. Ponla en Railway → DELTA-STUDIO → Variables con el nombre APIFY_TOKEN.");
  if (!apifyFalso && llaveRara()) throw new Error("La llave de Apify que está en Railway está incompleta o mal pegada (debe empezar con apify_api_). Cópiala completa en Apify → Settings → API & Integrations y reemplázala en Railway (APIFY_TOKEN).");
  if (!process.env.ANTHROPIC_API_KEY && !claudeFalso) throw new Error("Falta la llave de Claude (ANTHROPIC_API_KEY) en Railway para que DELTA analice el viral.");
  const corriendo = db.prepare("SELECT COUNT(*) n FROM virales WHERE estado IN ('leyendo','analizando')").get().n;
  if (corriendo >= 3) throw new Error("Ya hay 3 virales leyéndose. Espera a que termine alguno.");
  const r = db.prepare("INSERT INTO virales (cliente_id, link, plataforma, formato, nota, estado) VALUES (?,?,?,?,?, 'leyendo')")
    .run(c.id, l.url, l.plataforma, f, texto(nota, 400) || null);
  const id = Number(r.lastInsertRowid);
  procesar(id);
  return obtener(id);
}

/** Todo el trabajo: Apify → medios → Claude. Nunca lanza: si algo sale mal queda en "error". */
export function procesar(id, { cada = 4e3, maximo = 6 * 60e3 } = {}) {
  if (enCurso.has(id)) return null;
  enCurso.add(id);
  const tarea = (async () => {
    try {
      let v = fila(id);
      if (!v) return;
      const l = { plataforma: v.plataforma, url: v.link };
      // 1) Apify
      let run;
      if (v.run_id) run = (await llamarApify(`/actor-runs/${encodeURIComponent(v.run_id)}`))?.data || {};
      else {
        run = (await llamarApify(`/acts/${ACTORES[l.plataforma]}/runs?waitForFinish=60`, { method: "POST", body: JSON.stringify(entradaActor(l)) }))?.data || {};
        if (!run.id) throw new Error("Apify no arrancó la lectura. Intenta de nuevo.");
        db.prepare("UPDATE virales SET run_id = ? WHERE id = ?").run(run.id, id);
      }
      const empezo = Date.now();
      while (!["SUCCEEDED", "FAILED", "ABORTED", "TIMED-OUT"].includes(run.status)) {
        if (Date.now() - empezo > maximo) throw new Error("Apify tardó demasiado en leer la publicación. Intenta de nuevo.");
        await new Promise((ok) => setTimeout(ok, cada));
        run = (await llamarApify(`/actor-runs/${encodeURIComponent(run.id)}?waitForFinish=30`))?.data || {};
      }
      if (run.status !== "SUCCEEDED") throw new Error("Apify no pudo leer la publicación. Revisa que el link sea público y vuelve a intentar.");
      const items = run.defaultDatasetId ? await llamarApify(`/datasets/${encodeURIComponent(run.defaultDatasetId)}/items?clean=true&format=json&limit=5`) : [];
      const filas = Array.isArray(items) ? items : items?.items || [];
      const d = filas.map((it) => leerPublicacion(l.plataforma, it)).find(Boolean);
      if (!d) throw new Error(`No pude leer esa publicación de ${PLATAFORMAS[l.plataforma]}. Puede ser privada, de una cuenta privada o ya no existir. Prueba con otro link.`);
      const costo = Number(run.usageTotalUsd) || COSTO_APROX[l.plataforma];

      // 2) Video, fotos y transcripción
      db.prepare("UPDATE virales SET estado = 'analizando', costo_usd = ? WHERE id = ?").run(costo, id);
      const m = await sacarMedios(d);
      if (m.duracion) d.duracion = m.duracion;
      let miniatura = null;
      if (m.imagenes[0]) {
        miniatura = crypto.randomBytes(12).toString("hex") + EXT[m.imagenes[0].mime];
        fs.writeFileSync(path.join(CARPETA, miniatura), m.imagenes[0].buf, { mode: 0o600 });
      }
      const { video_url, audio_url, fotos, portada, subtitulos, subtitulos_url, ...guardar } = d;
      const met = metricas(d);
      db.prepare("UPDATE virales SET datos = ?, transcripcion = ?, miniatura = ? WHERE id = ?")
        .run(JSON.stringify({ ...guardar, metricas: met, transcripcion_de: m.como || null, imagenes: m.imagenes.length }), m.transcripcion || null, miniatura, id);
      if (!m.imagenes.length && !m.transcripcion && !d.texto) throw new Error("No pude bajar ni el video ni las imágenes de esa publicación. Intenta de nuevo en un rato.");

      // 3) Claude
      v = fila(id);
      const c = agencia.obtenerCliente(v.cliente_id);
      const habs = habilidadesPara(c, v.formato);
      const r = await pedirAnalisis({ c, d, met, transcripcion: m.transcripcion, como: m.como, nota: v.nota, imagenes: m.imagenes, formato: v.formato, habs });
      const resultado = {
        patron: limpiarPatron(r?.patron),
        recreaciones: { [v.formato]: limpiarRecreacion(r?.recreacion, v.formato) },
        habilidades: habs.map((h) => h.nombre),
      };
      db.prepare("UPDATE virales SET estado = 'lista', resultado = ?, error = NULL, terminado = ? WHERE id = ?").run(JSON.stringify(resultado), ahora(), id);
    } catch (e) {
      console.error("[virales]", id, e.message);
      fallar(id, e?.status === 400 || e?.status >= 500 || /anthropic|overloaded/i.test(e?.message || "") ? "Claude no pudo terminar el análisis. Intenta de nuevo en un momento." : e.message || "Algo salió mal. Intenta de nuevo.");
    } finally {
      enCurso.delete(id);
    }
  })();
  return tarea;
}

/** Pide el otro formato (guion ↔ carrusel) con el patrón que ya está. */
export async function recrear(id, { formato } = {}) {
  const v = fila(id);
  if (!v) throw new Error("Ese viral ya no está");
  if (v.estado !== "lista") throw new Error("Espera a que DELTA termine de analizarlo.");
  const f = FORMATOS[formato] ? formato : (v.formato === "guion" ? "carrusel" : "guion");
  const res = json(v.resultado, {});
  const c = agencia.obtenerCliente(v.cliente_id);
  const d = json(v.datos, {});
  let imagen = null;
  const ruta = miniatura(v.id);
  if (ruta) { const buf = fs.readFileSync(ruta); const mime = tipoImagen(buf); if (mime) imagen = { buf, mime }; }
  const habs = habilidadesPara(c, f);
  const r = await pedirRecreacion({ c, d, met: d.metricas || {}, transcripcion: v.transcripcion, como: d.transcripcion_de, nota: v.nota, imagen, formato: f, patron: res.patron, habs });
  res.recreaciones = { ...(res.recreaciones || {}), [f]: limpiarRecreacion(r?.recreacion, f) };
  res.habilidades = [...new Set([...(res.habilidades || []), ...habs.map((h) => h.nombre)])];
  db.prepare("UPDATE virales SET resultado = ? WHERE id = ?").run(JSON.stringify(res), v.id);
  return obtener(v.id);
}

/** Vuelve a intentar uno que falló. */
export function reintentar(id) {
  const v = fila(id);
  if (!v) throw new Error("Ese viral ya no está");
  if (v.estado !== "error") throw new Error("Ese viral no tiene error.");
  db.prepare("UPDATE virales SET estado = 'leyendo', run_id = NULL, error = NULL, terminado = NULL WHERE id = ?").run(v.id);
  procesar(v.id);
  return obtener(v.id);
}

/** Lo manda como pieza planeada al tablero de Contenido del cliente. */
export function mandarAContenido(id, { formato } = {}) {
  const v = obtener(id);
  if (!v) throw new Error("Ese viral ya no está");
  const f = formato && v.recreaciones?.[formato] ? formato : Object.keys(v.recreaciones || {})[0];
  const rec = v.recreaciones?.[f];
  if (!rec) throw new Error("Primero deja que DELTA lo recree.");
  const cuerpo = f === "carrusel"
    ? (rec.slides || []).map((s, i) => `${i + 1}. ${s.titulo}${s.texto ? ` — ${s.texto}` : ""}`).join("\n")
    : [`Gancho: ${rec.gancho}`, ...(rec.escenas || []).map((e) => `${e.tiempo}: ${e.se_dice}`)].join("\n");
  const notas = `Del Laboratorio de virales (${v.patron?.formula || "patrón viral"}).\n${cuerpo}\nCTA: ${rec.cta}`.slice(0, 1000);
  const pieza = crearContenido({
    cliente: v.cliente_id,
    titulo: rec.titulo || v.patron?.titular || "Pieza del Laboratorio de virales",
    formato: f === "carrusel" ? "carrusel" : "reel",
    red: v.plataforma === "tiktok" ? "tiktok" : v.plataforma === "youtube" ? "youtube" : "instagram",
    etapa: "planeado",
    notas,
    enlace: v.link,
  });
  db.prepare("UPDATE virales SET contenido_id = ? WHERE id = ?").run(pieza.id, v.id);
  return obtener(v.id);
}

// =====================================================================
//  Lectura
// =====================================================================
function leer(f) {
  if (!f) return null;
  const c = agencia.obtenerCliente(f.cliente_id);
  const d = json(f.datos, null);
  const r = json(f.resultado, {});
  return {
    id: f.id,
    cliente_id: f.cliente_id,
    cliente: c?.nombre || null,
    link: f.link,
    plataforma: f.plataforma,
    formato: f.formato,
    nota: f.nota,
    estado: f.estado,
    datos: d,
    transcripcion: f.transcripcion,
    patron: r.patron || null,
    recreaciones: r.recreaciones || {},
    habilidades: r.habilidades || [],
    contenido_id: f.contenido_id,
    costo_usd: f.costo_usd,
    error: f.error,
    creado: f.creado,
    terminado: f.terminado,
    miniatura_url: f.miniatura ? `/api/virales/${f.id}/miniatura` : null,
  };
}

export const obtener = (id) => leer(fila(id));

export function listar({ cliente, limite = 40 } = {}) {
  const c = cliente ? agencia.clienteRequerido(cliente) : null;
  const max = Math.max(1, Math.min(100, Number(limite) || 40));
  const filas = c
    ? db.prepare("SELECT * FROM virales WHERE cliente_id = ? ORDER BY id DESC LIMIT ?").all(c.id, max)
    : db.prepare("SELECT * FROM virales ORDER BY id DESC LIMIT ?").all(max);
  return filas.map(leer);
}

export function borrar(id) {
  const f = fila(id);
  if (!f) throw new Error("Ese viral ya no está");
  if (f.miniatura && NOMBRE_OK.test(f.miniatura)) fs.rmSync(path.join(CARPETA, f.miniatura), { force: true });
  db.prepare("DELETE FROM virales WHERE id = ?").run(f.id);
  return { ok: true };
}

export function miniatura(id) {
  const f = fila(id);
  if (!f?.miniatura || !NOMBRE_OK.test(f.miniatura)) return null;
  const p = path.join(CARPETA, f.miniatura);
  return fs.existsSync(p) ? p : null;
}

/** Para DELTA en el chat: los últimos virales con su patrón y lo que se recreó. */
export function resumen({ cliente, limite = 5 } = {}) {
  return listar({ cliente, limite }).map((v) => ({
    id: v.id, cliente: v.cliente, plataforma: v.plataforma, link: v.link, estado: v.estado, error: v.error,
    autor: v.datos?.autor, vistas: v.datos?.vistas, likes: v.datos?.likes, comentarios: v.datos?.comentarios,
    patron: v.patron ? { titular: v.patron.titular, formula: v.patron.formula, gancho: v.patron.gancho } : null,
    recreaciones: Object.fromEntries(Object.entries(v.recreaciones).map(([k, r]) => [k, { titulo: r.titulo, gancho: r.gancho || r.slides?.[0]?.titulo, cta: r.cta }])),
  }));
}

export const estado = () => ({
  apify: Boolean(token() || apifyFalso),
  apify_llave_rara: !apifyFalso && llaveRara(),
  claude: Boolean(process.env.ANTHROPIC_API_KEY || claudeFalso),
  oido: voz.estadoVoz().oido,
  ffmpeg: video.ffmpegListo(),
  formatos: FORMATOS,
  costo_aprox_usd: 0.01,
});

/** Al arrancar: retoma los que se quedaron a medias. */
export function iniciarVirales() {
  for (const v of db.prepare("SELECT id, run_id FROM virales WHERE estado IN ('leyendo','analizando')").all()) {
    if (v.run_id && token()) procesar(v.id);
    else fallar(v.id, "Se reinició DELTA mientras leía este viral. Toca “Reintentar”.");
  }
}
