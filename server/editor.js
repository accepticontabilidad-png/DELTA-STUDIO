// Editor de reels: el dueño sube el clip crudo (grabado con el celular, con tomas malas y silencios),
// elige el cliente y cómo quiere que se vea (un estilo de la casa o un reel de ejemplo que DELTA estudió)
// y DELTA lo deja listo para publicar:
//  1) Saca el audio y lo transcribe con el momento exacto de cada palabra (ElevenLabs). También hace una
//     copia chiquita del clip para la vista previa de la pantalla de edición.
//  2) Claude lee lo que se dijo, frase por frase, y arma la edición: qué tomas quitar (las repetidas,
//     trabadas, los "corta"), dónde van los títulos grandes, en qué frases se acerca la cámara y qué
//     tomas de la biblioteca van encima, copiando la forma de editar del estilo elegido.
//  3) ffmpeg arma el reel vertical 1080×1920 con todo eso.
// Después el dueño puede cambiar la edición frase por frase (quitar, partir, velocidad, acercar, títulos,
// tomas encima) o pedírsela a DELTA con sus palabras, y volver a armarlo sin volver a oír el clip.
// El original se guarda unos días. Nada se publica: el reel queda para verlo, descargarlo o mandarlo a Contenido.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import Anthropic from "@anthropic-ai/sdk";
import { db, DATA_DIR, getAjuste, setAjuste } from "./db.js";
import * as agencia from "./agencia.js";
import * as video from "./video.js";
import * as voz from "./voz.js";
import * as habilidades from "./habilidades.js";
import * as referencias from "./editor-referencias.js";
import { crearContenido } from "./contenido.js";
import { textoFicha, listarTomas, archivoToma, obtenerToma } from "./estudio-reels.js";

db.exec(`
CREATE TABLE IF NOT EXISTS reels_editados (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cliente_id INTEGER NOT NULL REFERENCES clientes(id),
  titulo TEXT,
  estilo TEXT NOT NULL,
  color TEXT,
  gancho INTEGER NOT NULL DEFAULT 1,  -- 1 = poner el texto del gancho arriba al inicio
  estado TEXT NOT NULL,               -- en_fila | oyendo | decidiendo | armando | listo | error
  original TEXT,                      -- archivo del clip crudo (se borra a los DIAS_ORIGINAL días)
  salida TEXT,                        -- el reel terminado (mp4)
  miniatura TEXT,                     -- jpg
  ancho INTEGER, alto INTEGER,
  duracion_original REAL,
  duracion_final REAL,
  palabras TEXT,                      -- JSON: [{t, inicio, fin}] del clip original
  plan TEXT,                          -- JSON: lo que decidió Claude (tomas quitadas, gancho, resaltar, caption)
  contenido_id INTEGER,
  error TEXT,
  creado TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  terminado TEXT
);
`);
for (const col of [
  "ganchos TEXT",      // 3 ganchos de prueba: { estado, error, versiones: [...] }
  "edicion TEXT",      // la edición frase por frase (ver edicionVacia)
  "referencia TEXT",   // el estilo que se copia: { clave, nombre, datos }
  "mantener INTEGER",  // 1 = no quitar tomas, solo darle el estilo
  "vista TEXT",        // copia chiquita del clip crudo para la vista previa
  "pendiente INTEGER", // 1 = hay cambios en la edición que todavía no se arman
  "imagenes TEXT",     // JSON: imágenes que el dueño subió para poner encima
  "portada TEXT",      // JSON: estudio de portadas
]) { try { db.exec(`ALTER TABLE reels_editados ADD COLUMN ${col}`); } catch { /* ya existe */ } }

export const CARPETA = path.join(DATA_DIR, "reels");
fs.mkdirSync(CARPETA, { recursive: true });
const NOMBRE_OK = /^[a-f0-9]{24}\.(orig|mp4|jpg|png|webp)$/;

export const MAX_DURACION = 180;           // segundos del clip crudo
export const DIAS_ORIGINAL = 7;            // días que se guarda el clip crudo para rehacerlo
const MAX_REELS = 60;                      // reels terminados que se guardan (los más viejos se borran)
const MAX_IMAGENES = 12;
export const MAX_IMAGEN_MB = 8;
const FPS = 30;
const ANCHO = 1080, ALTO = 1920;
const ESPERA_FFMPEG = 15 * 60e3;
const MODELO = () => process.env.DELTA_MODELO_EDITOR || process.env.DELTA_MODELO_VIRALES || "claude-sonnet-5-5";
const FFMPEG = () => process.env.FFMPEG_PATH || "ffmpeg";

// Estilos de subtítulos (lo que se dice, abajo). Los títulos grandes van aparte.
export const ESTILOS = {
  ninguno: { nombre: "Sin subtítulos", detalle: "Solo los títulos grandes (o nada, si el estilo no lleva).", subtitulos: false },
  clasico: { nombre: "Subtítulos grandes", detalle: "Letras blancas gruesas con borde, 3 palabras a la vez. El estilo de siempre de los reels.", subtitulos: true },
  resaltado: { nombre: "Palabra que se ilumina", detalle: "Cada palabra se pinta del color de la marca justo cuando se dice. Ideal para hablar a cámara.", subtitulos: true },
  caja: { nombre: "Caja de color", detalle: "Las palabras van dentro de una caja del color de la marca. Muy legible sobre fondos movidos.", subtitulos: true },
  minimal: { nombre: "Minimalista", detalle: "Letras finas y chicas en minúsculas, más abajo. Para un look limpio y elegante.", subtitulos: true },
  elegante: { nombre: "Elegante", detalle: "Letra con serifa, en cursiva y color crema. Para marcas premium o médicas.", subtitulos: true },
};
const COLOR_DEFECTO = "#FFD84D";
export const VELOCIDADES = [1, 1.15, 1.3, 1.5];
export const TAMANOS = ["chico", "grande", "enorme"];

// Para pruebas: transcripción, Claude y ffmpeg de mentira.
let transcribirFalso = null, claudeFalso = null, renderFalso = null;
export const _dePrueba = ({ transcribir, claude: cl, render } = {}) => { transcribirFalso = transcribir || null; claudeFalso = cl || null; renderFalso = render || null; };

const json = (t, d) => { try { return JSON.parse(t) ?? d; } catch { return d; } };
const texto = (x, max) => String(x ?? "").replace(/\r/g, "").replace(/\s+/g, " ").trim().slice(0, max);
const sinEmojis = (s) => String(s || "").replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, "").replace(/\s+/g, " ").trim();
const ahora = () => new Date().toISOString();
const nombreNuevo = (ext) => `${crypto.randomBytes(12).toString("hex")}.${ext}`;
export const ruta = (f) => (f && NOMBRE_OK.test(f) ? path.join(CARPETA, f) : null);
export const existe = (f) => { const p = ruta(f); return p && fs.existsSync(p) ? p : null; };
export const fila = (id) => db.prepare("SELECT * FROM reels_editados WHERE id = ?").get(Number(id));
const sinAcentos = (s) => String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
const redondo = (n, d = 2) => Math.round(n * 10 ** d) / 10 ** d;

export function colorValido(c) {
  const s = String(c || "").trim();
  return /^#[0-9a-f]{6}$/i.test(s) ? s.toUpperCase() : COLOR_DEFECTO;
}
export function estiloValido(e) {
  if (e === "solo_cortes") return "ninguno";
  return ESTILOS[e] ? e : "clasico";
}

// =====================================================================
//  Frases y cortes
// =====================================================================

/**
 * Junta las palabras en frases (se corta donde hay una pausa o termina una oración, o donde el dueño
 * partió una frase). Cada frase es una "toma" que se puede dejar o quitar.
 * k = el milisegundo en que empieza: no cambia aunque se partan otras frases.
 */
export function frases(palabras, { pausa = 0.55, maxPalabras = 24, partir = [] } = {}) {
  const cortes = (partir || []).map(Number).filter(Number.isFinite);
  const out = [];
  let actual = null;
  for (const w of palabras) {
    const ultima = actual?.palabras.at(-1);
    const nueva = !actual
      || w.inicio - actual.fin > pausa
      || actual.palabras.length >= maxPalabras
      || (/[.!?…]$/.test(ultima.t) && actual.palabras.length >= 3)
      || cortes.some((t) => t > ultima.inicio + 0.01 && t <= w.inicio + 0.01);
    if (nueva) { actual = { i: out.length, k: Math.round(w.inicio * 1000), inicio: w.inicio, fin: w.fin, palabras: [] }; out.push(actual); }
    actual.palabras.push(w);
    actual.fin = Math.max(actual.fin, w.fin);
  }
  return out.map((f) => ({ ...f, texto: f.palabras.map((w) => w.t).join(" ") }));
}

const normal = (s) => sinAcentos(s).replace(/[^a-z0-9ñ ]+/g, " ").replace(/\s+/g, " ").trim();
const ORDEN_CORTE = /\b(corta|corte|otra vez|de nuevo|ya no|perd[oó]n|espera|me equivoqu[eé]|va de nuevo|otra ?toma|repito)\b/;

/**
 * Sin Claude (o si falla): quita las tomas que se repitieron (la frase empieza igual que la siguiente
 * → se queda la siguiente) y las que solo dicen "corta", "otra vez", etc.
 */
export function tomasMalasSinClaude(lista) {
  const quitar = new Set();
  for (let k = 0; k < lista.length; k++) {
    const a = normal(lista[k].texto);
    if (!a) { quitar.add(lista[k].i); continue; }
    if (ORDEN_CORTE.test(a) && a.split(" ").length <= 6) { quitar.add(lista[k].i); continue; }
    const inicioA = a.split(" ").slice(0, 3).join(" ");
    for (let j = k + 1; j < Math.min(lista.length, k + 4); j++) {
      const b = normal(lista[j].texto);
      if (inicioA.split(" ").length >= 2 && b.startsWith(inicioA)) { quitar.add(lista[k].i); break; }
    }
  }
  return [...quitar];
}

const aCuadro = (t) => Math.round(t * FPS) / FPS;

/**
 * Los tramos del clip original que se quedan (sin velocidad ni acercamientos).
 * Se deja un respiro corto antes y después de cada frase; los tramos que casi se tocan se unen.
 * Todo cae en la rejilla de cuadros (1/30 s) para que imagen y sonido no se desfasen.
 */
export function tramos(lista, quitar, duracion, { antes = 0.08, despues = 0.14, unir = 0.3 } = {}) {
  const fuera = new Set(quitar);
  const quedan = lista.filter((f) => !fuera.has(f.i)).sort((a, b) => a.inicio - b.inicio);
  const out = [];
  for (const f of quedan) {
    const a = Math.max(0, f.inicio - antes);
    const b = Math.min(duracion || f.fin + despues, f.fin + despues);
    const ultimo = out.at(-1);
    if (ultimo && a - ultimo.b <= unir) ultimo.b = Math.max(ultimo.b, b);
    else out.push({ a, b });
  }
  return out
    .map(({ a, b }) => ({ a: aCuadro(a), b: aCuadro(b) }))
    .filter(({ a, b }) => b - a >= 1 / FPS);
}

/** Pasa las palabras que se quedan a la línea de tiempo del reel ya cortado. */
export function palabrasEnReel(palabras, lista) {
  const out = [];
  let corrido = 0;
  for (const { a, b } of lista) {
    for (const w of palabras) {
      const medio = (w.inicio + w.fin) / 2;
      if (medio < a || medio > b) continue;
      out.push({ t: w.t, inicio: Math.max(0, w.inicio - a + corrido), fin: Math.max(0, Math.min(b, w.fin) - a + corrido) });
    }
    corrido += b - a;
  }
  return out;
}

// =====================================================================
//  La edición: todo va pegado a las frases (por su k)
// =====================================================================
export function edicionVacia({ subtitulos = "ninguno", color, posicion = "arriba", mayusculas = false } = {}) {
  return { partir: [], fuera: [], vel: {}, zoom: [], textos: [], encimas: [], subtitulos: estiloValido(subtitulos), color: colorValido(color), volumen: 1, posicion, mayusculas: Boolean(mayusculas) };
}

const lineaLimpia = (l) => ({ t: sinEmojis(texto(l?.t ?? l?.texto, 40)), tam: TAMANOS.includes(l?.tam) ? l.tam : "grande" });

/** Revisa una edición (de Claude o de la pantalla) contra las frases del clip. Regresa la edición y las frases. */
export function limpiarEdicion(e = {}, palabras = [], { imagenes = [], tomaOk = () => true, duracion } = {}) {
  const fin = palabras.at(-1)?.fin ?? 0;
  const partir = [...new Set((Array.isArray(e.partir) ? e.partir : []).map(Number).filter((t) => Number.isFinite(t) && t > 0 && t < fin).map((t) => redondo(t, 3)))].sort((a, b) => a - b).slice(0, 120);
  const lista = frases(palabras, { partir });
  const ks = new Set(lista.map((f) => f.k));
  const deK = (x) => { const n = Math.round(Number(x)); return ks.has(n) ? n : null; };
  let fuera = [...new Set((Array.isArray(e.fuera) ? e.fuera : []).map(deK).filter((x) => x !== null))];
  if (fuera.length >= lista.length) fuera = []; // nunca dejar el reel vacío
  const vel = {};
  for (const [k, v] of Object.entries(e.vel && typeof e.vel === "object" ? e.vel : {})) {
    const kk = deK(k), vv = Number(v);
    if (kk !== null && VELOCIDADES.includes(vv) && vv !== 1) vel[kk] = vv;
  }
  const zoom = [...new Set((Array.isArray(e.zoom) ? e.zoom : []).map(deK).filter((x) => x !== null))];
  const posiciones = ["arriba", "centro", "abajo"];
  const usados = new Set();
  const textos = (Array.isArray(e.textos) ? e.textos : []).map((t) => {
    const k = deK(t?.k);
    if (k === null || usados.has(k)) return null;
    const lineas = (Array.isArray(t.lineas) ? t.lineas : []).map(lineaLimpia).filter((l) => l.t).slice(0, 4);
    if (!lineas.length) return null;
    usados.add(k);
    const hasta = deK(t.hasta);
    return { k, hasta: hasta !== null && hasta >= k ? hasta : k, lineas, pos: posiciones.includes(t.pos) ? t.pos : null };
  }).filter(Boolean).sort((a, b) => a.k - b.k).slice(0, 40);
  const imgs = new Set(imagenes);
  const enc = new Set();
  const encimas = (Array.isArray(e.encimas) ? e.encimas : []).map((x) => {
    const k = deK(x?.k);
    if (k === null || enc.has(k)) return null;
    if (x.tipo === "toma" && Number.isInteger(Number(x.ref)) && tomaOk(Number(x.ref))) { enc.add(k); return { k, tipo: "toma", ref: Number(x.ref) }; }
    if (x.tipo === "imagen" && imgs.has(x.ref)) { enc.add(k); return { k, tipo: "imagen", ref: x.ref }; }
    return null;
  }).filter(Boolean).sort((a, b) => a.k - b.k).slice(0, MAX_IMAGENES);
  const vol = Number(e.volumen);
  return {
    lista,
    ed: {
      partir, fuera, vel, zoom, textos, encimas,
      subtitulos: estiloValido(e.subtitulos ?? "ninguno"),
      color: colorValido(e.color),
      volumen: Number.isFinite(vol) ? Math.round(Math.min(2, Math.max(0, vol)) * 20) / 20 : 1,
      posicion: posiciones.includes(e.posicion) ? e.posicion : "arriba",
      mayusculas: Boolean(e.mayusculas),
      duracion: duracion ?? undefined,
    },
  };
}

/**
 * Las piezas del clip original que forman el reel, en orden, cada una con su velocidad y si va acercada.
 * Frases seguidas con los mismos ajustes se unen en una sola pieza. Regresa también dónde cae cada pieza
 * en el reel (r0, r1).
 */
export function piezas(lista, ed, duracion, { antes = 0.08, despues = 0.14, unir = 0.3 } = {}) {
  const fuera = new Set(ed.fuera || []);
  const zoom = new Set(ed.zoom || []);
  const quedan = lista.filter((f) => !fuera.has(f.k)).sort((a, b) => a.inicio - b.inicio);
  const out = [];
  for (const f of quedan) {
    const vel = ed.vel?.[f.k] || 1;
    const z = zoom.has(f.k) ? 1 : 0;
    let a = Math.max(0, f.inicio - antes);
    const b = Math.min(duracion || f.fin + despues, f.fin + despues);
    const u = out.at(-1);
    if (u && a - u.b <= unir) {
      if (u.vel === vel && u.zoom === z) { u.b = Math.max(u.b, b); u.ks.push(f.k); u.finVoz = f.fin; continue; }
      // Se tocan pero cambian los ajustes: el corte va justo a la mitad del silencio
      const medio = Math.max(u.finVoz, Math.min(f.inicio, (u.finVoz + f.inicio) / 2));
      u.b = medio; a = medio;
    }
    out.push({ a, b, vel, zoom: z, ks: [f.k], finVoz: f.fin });
  }
  let r = 0;
  return out
    .map((p) => ({ ...p, a: aCuadro(p.a), b: aCuadro(p.b) }))
    .filter((p) => p.b - p.a >= 1 / FPS)
    .map(({ finVoz, ...p }) => {
      const d = Math.max(1, Math.round(((p.b - p.a) / p.vel) * FPS)) / FPS;
      const pieza = { ...p, r0: redondo(r, 4), r1: redondo(r + d, 4) };
      r += d;
      return pieza;
    });
}

/** Un segundo del clip original → segundo del reel (null si ese momento se cortó). */
export function aReel(t, pzs) {
  for (const p of pzs) if (t >= p.a - 1e-6 && t <= p.b + 1e-6) return Math.min(p.r1, p.r0 + (Math.min(Math.max(t, p.a), p.b) - p.a) / p.vel);
  return null;
}

/** Las palabras que se quedan, en la línea de tiempo del reel (con velocidades). */
export function palabrasEnPiezas(palabras, pzs) {
  const out = [];
  for (const w of palabras) {
    const medio = (w.inicio + w.fin) / 2;
    const p = pzs.find((x) => medio >= x.a && medio <= x.b);
    if (!p) continue;
    out.push({ t: w.t, inicio: Math.max(0, aReel(Math.max(w.inicio, p.a), [p])), fin: Math.max(0, aReel(Math.min(w.fin, p.b), [p])) });
  }
  return out;
}

/** Un texto suelto partido en líneas para título grande: la última línea (la del remate) va más grande. */
export function lineasDe(t) {
  const palabras = sinEmojis(texto(t, 70)).split(" ").filter(Boolean);
  if (!palabras.length) return [];
  if (palabras.length <= 3) return [{ t: palabras.join(" "), tam: palabras.join(" ").length <= 12 ? "enorme" : "grande" }];
  const out = [];
  let linea = [];
  for (const p of palabras) {
    if (linea.length && (linea.length >= 3 || [...linea, p].join(" ").length > 16)) { out.push(linea.join(" ")); linea = []; }
    linea.push(p);
  }
  if (linea.length) out.push(linea.join(" "));
  return out.slice(0, 4).map((l, k, todas) => ({ t: l, tam: k === todas.length - 1 && l.length <= 14 ? "enorme" : "grande" }));
}

/** Todo lo que se ve en el reel, ya en su tiempo: para armarlo y para la vista previa de la pantalla. */
export function linea({ palabras, ed, duracion }) {
  const lista = frases(palabras, { partir: ed.partir });
  const pzs = piezas(lista, ed, duracion);
  const total = pzs.at(-1)?.r1 || 0;
  const fuera = new Set(ed.fuera), zoom = new Set(ed.zoom);
  const enReel = new Map(lista.map((f) => {
    const p = pzs.find((x) => x.ks.includes(f.k));
    return [f.k, p ? { r0: aReel(Math.max(f.inicio, p.a), [p]), r1: aReel(Math.min(f.fin, p.b), [p]) } : null];
  }));
  const titulos = (ed.textos || []).map((t) => {
    const a = enReel.get(t.k), b = enReel.get(t.hasta) || a;
    if (!a) return null;
    const t0 = t.k === lista[0]?.k || a.r0 < 0.35 ? 0 : a.r0;
    const t1 = Math.min(total, Math.max(b.r1 + 0.2, t0 + 1.4));
    return { k: t.k, hasta: t.hasta, t0: redondo(t0, 3), t1: redondo(t1, 3), lineas: t.lineas, pos: t.pos || ed.posicion || "arriba" };
  }).filter(Boolean);
  // Que un título no tape al siguiente
  for (let j = 0; j < titulos.length - 1; j++) if (titulos[j].t1 > titulos[j + 1].t0 - 0.05) titulos[j].t1 = Math.max(titulos[j].t0 + 0.5, titulos[j + 1].t0 - 0.05);
  const encimas = (ed.encimas || []).map((e) => {
    const a = enReel.get(e.k);
    if (!a) return null;
    const t0 = a.r0, t1 = Math.min(total, Math.max(a.r1, t0 + 1.6), t0 + 6);
    return { ...e, t0: redondo(t0, 3), t1: redondo(t1, 3) };
  }).filter(Boolean);
  const enPiezas = palabrasEnPiezas(palabras, pzs);
  return {
    frases: lista.map((f) => ({ k: f.k, i: f.i, inicio: redondo(f.inicio, 3), fin: redondo(f.fin, 3), texto: f.texto, fuera: fuera.has(f.k), vel: ed.vel?.[f.k] || 1, zoom: zoom.has(f.k), r0: enReel.get(f.k) ? redondo(enReel.get(f.k).r0, 3) : null, r1: enReel.get(f.k) ? redondo(enReel.get(f.k).r1, 3) : null })),
    piezas: pzs,
    duracion: redondo(total, 3),
    titulos,
    encimas,
    palabras: enPiezas,
    subs: ESTILOS[ed.subtitulos]?.subtitulos ? pedazos(enPiezas, cfgSubs(ed.subtitulos)).map((p) => ({ t0: redondo(p.inicio, 3), t1: redondo(p.fin, 3), texto: p.palabras.map((w) => w.t).join(" ") })) : [],
  };
}

// =====================================================================
//  Subtítulos y títulos (ASS)
// =====================================================================
function colorAss(hex, alfa = "00") {
  const h = colorValido(hex).slice(1);
  return `&H${alfa}${h.slice(4, 6)}${h.slice(2, 4)}${h.slice(0, 2)}`;
}
const tiempoAss = (s) => {
  const cs = Math.max(0, Math.round(s * 100));
  const h = Math.floor(cs / 360000), m = Math.floor((cs % 360000) / 6000), seg = Math.floor((cs % 6000) / 100), c = cs % 100;
  return `${h}:${String(m).padStart(2, "0")}:${String(seg).padStart(2, "0")}.${String(c).padStart(2, "0")}`;
};
const limpioAss = (s) => String(s || "").replace(/[{}\\]/g, "").replace(/\n/g, " ");
const cfgSubs = (e) => (e === "minimal" ? { max: 5, letras: 30 } : e === "caja" ? { max: 3, letras: 18 } : { max: 3, letras: 22 });

/** Corta las palabras en pedacitos que caben en pantalla. */
export function pedazos(palabras, { max = 3, letras = 22, pausa = 0.4 } = {}) {
  const out = [];
  let p = null;
  for (const w of palabras) {
    const largo = p ? p.palabras.map((x) => x.t).join(" ").length + 1 + w.t.length : 0;
    if (!p || p.palabras.length >= max || largo > letras || w.inicio - p.fin > pausa || /[.!?…,]$/.test(p.palabras.at(-1).t)) {
      p = { palabras: [], inicio: w.inicio, fin: w.fin };
      out.push(p);
    }
    p.palabras.push(w);
    p.fin = Math.max(p.fin, w.fin);
  }
  // Que no parpadee: cada pedazo se queda hasta que empieza el siguiente si la pausa es corta
  for (let k = 0; k < out.length; k++) {
    const sig = out[k + 1];
    if (sig && sig.inicio - out[k].fin < 0.35) out[k].fin = sig.inicio;
    else out[k].fin += 0.15;
  }
  return out;
}

export const TAM_TITULO = { chico: 64, grande: 124, enorme: 172 };

/** Dónde va cada línea de un título grande (tamaño ajustado para que quepa a lo ancho). */
export function acomodoTitulo(lineas, pos = "arriba", mayusculas = false) {
  const ls = lineas.map((l) => {
    const t = mayusculas ? l.t.toUpperCase() : l.t;
    const ancho = (mayusculas ? 0.66 : 0.56) * Math.max(3, t.length);
    return { t, tam: l.tam, fs: Math.max(44, Math.min(TAM_TITULO[l.tam] || TAM_TITULO.grande, Math.floor(980 / ancho))) };
  });
  const alto = ls.reduce((s, l) => s + l.fs * 1.04, 0);
  let y = pos === "centro" ? Math.round(ALTO * 0.5 - alto / 2) : pos === "abajo" ? Math.round(ALTO * 0.8 - alto) : 250;
  return ls.map((l) => { const out = { ...l, y }; y += Math.round(l.fs * 1.04); return out; });
}

/** El archivo .ass con subtítulos, títulos grandes y (si no hay títulos) la caja del gancho. */
export function armarAss({ estilo, color, palabras, gancho_texto, resaltar = [], duracion, titulos = [], mayusculas = false }) {
  const e = estiloValido(estilo);
  const acento = colorAss(color);
  const blanco = "&H00FFFFFF", negro = "&H00000000", sombra = "&H80000000";
  const est = {
    ninguno: `Style: Sub,Noto Sans,10,${blanco},${blanco},${negro},${negro},0,0,0,0,100,100,0,0,1,0,0,2,0,0,0,1`,
    clasico: `Style: Sub,Noto Sans,82,${blanco},${blanco},${negro},${sombra},-1,0,0,0,100,100,0,0,1,6,2,2,90,90,520,1`,
    resaltado: `Style: Sub,Noto Sans,84,${blanco},${blanco},${negro},${sombra},-1,0,0,0,100,100,0,0,1,6,2,2,90,90,520,1`,
    caja: `Style: Sub,Noto Sans,74,&H00141414,&H00141414,${acento},${negro},-1,0,0,0,100,100,0,0,3,18,0,2,90,90,520,1`,
    minimal: `Style: Sub,Noto Sans,58,${blanco},${blanco},${negro},&H64000000,0,0,0,0,100,100,1,0,1,0,3,2,120,120,330,1`,
    elegante: `Style: Sub,Noto Serif,74,&H00D9EBF7,&H00D9EBF7,&H00182030,&H80000000,0,-1,0,0,100,100,0,0,1,3,2,2,100,100,480,1`,
  }[e];
  const estGancho = `Style: Gancho,Noto Sans,76,&H00141414,&H00141414,${acento},${negro},-1,0,0,0,100,100,0,0,3,22,0,8,110,110,250,1`;
  const estTitulo = `Style: Titulo,Noto Sans,124,${blanco},${blanco},&H64000000,&H96000000,-1,0,0,0,100,100,-1,0,1,2.5,5,8,40,40,0,1`;
  const lineas = [
    "[Script Info]", "ScriptType: v4.00+", `PlayResX: ${ANCHO}`, `PlayResY: ${ALTO}`, "WrapStyle: 2", "ScaledBorderAndShadow: yes", "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    est, estGancho, estTitulo, "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
  ];
  const clave = new Set((resaltar || []).map(normal).filter(Boolean));
  const esClave = (t) => clave.has(normal(t));
  const pinta = (t, on) => (on ? `{\\c${acento}}${limpioAss(t)}{\\c&HFFFFFF&}` : limpioAss(t));

  if (ESTILOS[e].subtitulos) {
    for (const p of pedazos(palabras, cfgSubs(e))) {
      const txt = (s) => (e === "minimal" ? s.toLowerCase() : e === "clasico" || e === "caja" ? s.toUpperCase() : s);
      // Si hay un título grande abajo en ese momento, los subtítulos se esconden para no encimarse
      if (titulos.some((t) => t.pos === "abajo" && p.inicio < t.t1 && p.fin > t.t0)) continue;
      if (e === "resaltado") {
        // Un evento por palabra: la que se está diciendo va en el color de la marca y un poco más grande
        p.palabras.forEach((w, k) => {
          const fin = k < p.palabras.length - 1 ? p.palabras[k + 1].inicio : p.fin;
          const t = p.palabras.map((x, j) => (j === k ? `{\\c${acento}\\fscx108\\fscy108}${limpioAss(x.t)}{\\c&HFFFFFF&\\fscx100\\fscy100}` : limpioAss(x.t))).join(" ");
          lineas.push(`Dialogue: 0,${tiempoAss(k === 0 ? p.inicio : w.inicio)},${tiempoAss(Math.max(fin, w.inicio + 0.05))},Sub,,0,0,0,,${t}`);
        });
      } else {
        const t = p.palabras.map((w) => (e === "caja" ? limpioAss(txt(w.t)) : pinta(txt(w.t), esClave(w.t) && e !== "elegante"))).join(" ");
        lineas.push(`Dialogue: 0,${tiempoAss(p.inicio)},${tiempoAss(p.fin)},Sub,,0,0,0,,{\\fad(60,40)}${t}`);
      }
    }
  }
  // Títulos grandes: cada línea entra con un brinquito, una tras otra; la última palabra va en el color de la marca
  for (const ti of titulos) {
    const acomodo = acomodoTitulo(ti.lineas, ti.pos, mayusculas);
    acomodo.forEach((l, j) => {
      const inicio = ti.t0 + j * 0.1;
      if (inicio >= ti.t1 - 0.1) return;
      let cuerpo = limpioAss(l.t);
      if (j === acomodo.length - 1) {
        const partes = cuerpo.split(" ");
        const ultima = partes.pop();
        cuerpo = `${partes.length ? `${partes.join(" ")} ` : ""}{\\c${acento}}${ultima}`;
      }
      lineas.push(`Dialogue: 2,${tiempoAss(inicio)},${tiempoAss(ti.t1)},Titulo,,0,0,0,,{\\an8\\pos(540,${l.y})\\fs${l.fs}\\fad(60,90)\\fscx72\\fscy72\\t(0,170,\\fscx100\\fscy100)}${cuerpo}`);
    });
  }
  const g = texto(gancho_texto, 70);
  if (g && !titulos.length) {
    const hasta = Math.min(duracion || 3.5, 3.5);
    lineas.push(`Dialogue: 1,${tiempoAss(0)},${tiempoAss(hasta)},Gancho,,0,0,0,,{\\fad(0,200)}${limpioAss(g)}`);
  }
  return lineas.join("\n") + "\n";
}

// =====================================================================
//  ffmpeg
// =====================================================================
function correr(args, { espera = ESPERA_FFMPEG } = {}) {
  return new Promise((ok, mal) => {
    const p = spawn(FFMPEG(), ["-hide_banner", "-nostdin", "-y", ...args], { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    const reloj = setTimeout(() => p.kill("SIGKILL"), espera);
    p.stderr.on("data", (d) => { err += d; if (err.length > 40000) err = err.slice(-20000); });
    p.on("error", (e) => { clearTimeout(reloj); mal(e); });
    p.on("close", (codigo, senal) => { clearTimeout(reloj); ok({ codigo, senal, avisos: err }); });
  });
}
export { correr as _correr };

/** Lo que dice ffmpeg del archivo: duración, tamaño (ya girado) y si tiene audio. */
export async function infoClip(archivo) {
  const r = await correr(["-i", archivo], { espera: 30e3 });
  const a = r.avisos;
  const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(a);
  const duracion = m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : 0;
  const v = /Stream #[^\n]*Video:[^\n]*?(\d{2,5})x(\d{2,5})/.exec(a);
  let ancho = v ? Number(v[1]) : 0, alto = v ? Number(v[2]) : 0;
  // Videos del celular grabados en vertical: vienen acostados con una marca de giro
  const giro = /rotate\s*:\s*(-?\d+)/.exec(a) || /rotation of (-?\d+(?:\.\d+)?)/.exec(a);
  if (giro && Math.abs(Number(giro[1])) % 180 === 90) [ancho, alto] = [alto, ancho];
  return { duracion, ancho, alto, video: /Stream #[^\n]*Video:/.test(a), audio: /Stream #[^\n]*Audio:/.test(a) };
}

async function sacarAudio(archivo) {
  const salida = path.join(CARPETA, `tmp-${crypto.randomBytes(6).toString("hex")}.mp3`);
  try {
    const r = await correr(["-i", archivo, "-vn", "-ac", "1", "-ar", "16000", "-c:a", "libmp3lame", "-b:a", "48k", salida], { espera: 5 * 60e3 });
    if (r.codigo !== 0 || !fs.existsSync(salida)) throw new Error("No pude sacar el audio del video.");
    return fs.readFileSync(salida);
  } finally {
    fs.rmSync(salida, { force: true });
  }
}

/** Copia chiquita del clip crudo (lado corto 540 px, un cuadro clave cada medio segundo) para la vista previa. */
async function hacerVista(original) {
  const salida = nombreNuevo("mp4");
  const r = await correr(["-i", original, "-vf", "scale='if(gt(iw,ih),-2,540)':'if(gt(iw,ih),540,-2)'", "-c:v", "libx264", "-preset", "veryfast", "-crf", "30", "-g", "15", "-keyint_min", "15", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "96k", "-movflags", "+faststart", path.join(CARPETA, salida)], { espera: 10 * 60e3 });
  if (r.codigo !== 0) { fs.rmSync(path.join(CARPETA, salida), { force: true }); console.error("[editor] vista", r.avisos.slice(-600)); return null; }
  return salida;
}

/**
 * El filtro de ffmpeg (versión de un solo tramo, la de antes): deja solo los tramos, lo pone en
 * 1080×1920 y quema los subtítulos. Se queda para los tramos sin ajustes.
 */
export function filtro({ lista, ancho, alto, ass, audio = true, avance = null }) {
  return filtroPiezas({ piezas: lista.map(({ a, b }) => ({ a, b, vel: 1, zoom: 0 })), ancho, alto, ass, audio, avance });
}

const encuadreDe = (ancho, alto) => (x) => (alto >= ancho * 1.3
  ? `scale=${ANCHO}:${ALTO}:force_original_aspect_ratio=increase,crop=${ANCHO}:${ALTO},setsar=1`
  : `split[${x}1][${x}2];[${x}1]scale=${ANCHO}:${ALTO}:force_original_aspect_ratio=increase,crop=${ANCHO}:${ALTO},boxblur=28:2,eq=brightness=-0.08[${x}f];[${x}2]scale=${ANCHO}:-2[${x}p];[${x}f][${x}p]overlay=(W-w)/2:(H-h)/2,setsar=1`);
const ACERCAR = `,scale=${Math.round((ANCHO * 1.16) / 2) * 2}:${Math.round((ALTO * 1.16) / 2) * 2},crop=${ANCHO}:${ALTO}:(iw-ow)/2:(ih-oh)*0.35,setsar=1`;
export const ENCIMA = { ancho: 780, alto: 860, y: Math.round(ALTO * 0.47) };

/**
 * El filtro completo: cada pieza del clip con su velocidad y acercamiento, el avance (gancho de prueba)
 * al inicio si lo hay, las tomas o imágenes encima y al final los subtítulos y títulos.
 * Entradas: 0 = clip crudo; 1 = el mismo clip recortado para el avance (si hay); luego las encimas.
 */
export function filtroPiezas({ piezas: pz, ancho, alto, ass, audio = true, avance = null, encimas = [], volumen = 1 }) {
  const encuadre = encuadreDe(ancho, alto);
  const N = pz.length;
  const partes = [];
  const et = (pre, n) => Array.from({ length: n }, (_, i) => `[${pre}${i}]`).join("");
  partes.push(N > 1 ? `[0:v]setpts=PTS-STARTPTS,split=${N}${et("s", N)}` : "[0:v]setpts=PTS-STARTPTS[s0]");
  if (audio) partes.push(N > 1 ? `[0:a]aresample=48000,asetpts=PTS-STARTPTS,asplit=${N}${et("x", N)}` : "[0:a]aresample=48000,asetpts=PTS-STARTPTS[x0]");
  pz.forEach((p, i) => {
    const v = p.vel || 1;
    partes.push(`[s${i}]trim=start=${p.a.toFixed(4)}:end=${p.b.toFixed(4)},setpts=(PTS-STARTPTS)/${v},fps=${FPS},${encuadre(`m${i}_`)}${p.zoom ? ACERCAR : ""}[v${i}]`);
    if (audio) partes.push(`[x${i}]atrim=start=${p.a.toFixed(4)}:end=${p.b.toFixed(4)},asetpts=PTS-STARTPTS${v !== 1 ? `,atempo=${v}` : ""}[a${i}]`);
  });
  let segs = pz.map((_, i) => (audio ? `[v${i}][a${i}]` : `[v${i}]`)).join("");
  let n = N;
  if (avance) {
    const d = (avance.b - avance.a).toFixed(4);
    partes.push(`[1:v]setpts=PTS-STARTPTS,fps=${FPS},trim=duration=${d},setpts=N/${FPS}/TB,${encuadre("t_")}[vt]`);
    if (audio) partes.push(`[1:a]aresample=48000,asetpts=PTS-STARTPTS,atrim=duration=${d}[at]`);
    segs = (audio ? "[vt][at]" : "[vt]") + segs;
    n += 1;
  }
  partes.push(`${segs}concat=n=${n}:v=1:a=${audio ? 1 : 0}[c0]${audio ? "[ac]" : ""}`);
  let actual = "c0";
  const primera = avance ? 2 : 1;
  encimas.forEach((e, j) => {
    const idx = primera + j;
    const d = Math.max(0.2, e.t1 - e.t0).toFixed(3);
    const caja = `scale=w=${ENCIMA.ancho}:h=${ENCIMA.alto}:force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2,pad=iw+16:ih+16:8:8:white`;
    partes.push(e.tipo === "imagen"
      ? `[${idx}:v]${caja},format=yuva420p[e${j}]`
      : `[${idx}:v]setpts=PTS-STARTPTS,fps=${FPS},trim=duration=${d},${caja},setpts=PTS-STARTPTS+${e.t0.toFixed(3)}/TB[e${j}]`);
    partes.push(`[${actual}][e${j}]overlay=x=(W-w)/2:y='${ENCIMA.y}+max(0,${(e.t0 + 0.22).toFixed(3)}-t)*900':enable='between(t,${e.t0.toFixed(3)},${e.t1.toFixed(3)})':eval=frame[c${j + 1}]`);
    actual = `c${j + 1}`;
  });
  const subs = ass ? `subtitles=filename='${ass.replace(/'/g, "")}',` : "";
  partes.push(`[${actual}]${subs}format=yuv420p[v]`);
  if (audio) partes.push(`[ac]${Number(volumen) !== 1 ? `volume=${Number(volumen).toFixed(2)}` : "anull"}[a]`);
  return partes.join(";");
}

async function render({ original, piezas: pz, ancho, alto, assTexto, audio = true, salida, miniatura, avance = null, encimas = [], volumen = 1 }) {
  if (renderFalso) return renderFalso({ original, piezas: pz, lista: pz, assTexto, salida, miniatura, avance, encimas, volumen });
  const base = path.join(CARPETA, `tmp-${crypto.randomBytes(6).toString("hex")}`);
  const ass = assTexto ? `${base}.ass` : null;
  const script = `${base}.filtro`;
  try {
    if (ass) fs.writeFileSync(ass, assTexto, { mode: 0o600 });
    fs.writeFileSync(script, filtroPiezas({ piezas: pz, ancho, alto, ass, audio, avance, encimas, volumen }), { mode: 0o600 });
    const segunda = avance ? ["-ss", avance.a.toFixed(4), "-t", (avance.b - avance.a + 0.5).toFixed(4), "-i", original] : [];
    const deEncima = encimas.flatMap((e) => (e.tipo === "imagen" ? ["-i", e.ruta] : ["-t", (e.t1 - e.t0 + 0.5).toFixed(3), "-i", e.ruta]));
    const args = ["-i", original, ...segunda, ...deEncima, "-filter_complex_script", script, "-map", "[v]", ...(audio ? ["-map", "[a]"] : []),
      "-c:v", "libx264", "-preset", process.env.DELTA_EDITOR_PRESET || "veryfast", "-crf", "21", "-r", String(FPS),
      ...(audio ? ["-c:a", "aac", "-b:a", "160k"] : []), "-movflags", "+faststart", "-threads", "0", salida];
    const r = await correr(args);
    if (r.codigo !== 0 || !fs.existsSync(salida)) {
      console.error("[editor] ffmpeg", r.senal || r.codigo, r.avisos.slice(-1500));
      throw new Error(r.senal ? "El video tardó demasiado en armarse. Prueba con un clip más corto." : "No pude armar el reel con ese video.");
    }
    await correr(["-ss", "0.6", "-i", salida, "-frames:v", "1", "-vf", "scale=360:-2", "-q:v", "4", miniatura], { espera: 30e3 });
  } finally {
    for (const f of [ass, script]) if (f) fs.rmSync(f, { force: true });
  }
}

/** Las encimas con su archivo (las que ya no existen se saltan). */
function encimasConArchivo(lista) {
  return lista.map((e) => {
    const p = e.tipo === "toma" ? archivoToma(e.ref, "video")?.ruta : existe(e.ref);
    return p ? { ...e, ruta: p } : null;
  }).filter(Boolean);
}

// =====================================================================
//  Claude: la edición
// =====================================================================
const ESQUEMA_TEXTOS = {
  type: "array",
  description: "Títulos grandes en pantalla (no son subtítulos): cada uno aparece cuando empieza la frase 'frase' y se queda hasta que termina la frase 'hasta'.",
  items: {
    type: "object",
    properties: {
      frase: { type: "integer" },
      hasta: { type: "integer" },
      lineas: {
        type: "array",
        description: "1 a 3 líneas cortas (máx. 16 letras cada una). Tamaños: chico para palabras de relleno («estas son»), grande normal, enorme para la palabra o cifra clave.",
        items: { type: "object", properties: { texto: { type: "string" }, tam: { type: "string", enum: TAMANOS } }, required: ["texto", "tam"], additionalProperties: false },
      },
    },
    required: ["frase", "hasta", "lineas"],
    additionalProperties: false,
  },
};
const ESQUEMA_ENCIMAS = {
  type: "array",
  description: "Tomas de la biblioteca que aparecen encima en una frase (solo las de la lista, cuando se habla de lo que muestran).",
  items: { type: "object", properties: { frase: { type: "integer" }, toma: { type: "integer" } }, required: ["frase", "toma"], additionalProperties: false },
};
const ESQUEMA = {
  type: "object",
  properties: {
    quitar: { type: "array", items: { type: "integer" }, description: "Números de las frases que se QUITAN (tomas repetidas, trabadas, órdenes de corte, frases sueltas sin sentido). Puede ir vacío." },
    por_que: { type: "string", description: "En una o dos frases sencillas, qué quitaste y cómo lo editaste (para el dueño)." },
    gancho_pantalla: { type: "string", description: "Texto corto del gancho para los primeros 3 segundos: resume y da curiosidad (máx. 60 caracteres, sin emojis)." },
    resaltar: { type: "array", items: { type: "string" }, description: "De 3 a 10 palabras sueltas (tal cual se dijeron) que conviene resaltar en color: cifras, la promesa, el problema." },
    textos: ESQUEMA_TEXTOS,
    acercar: { type: "array", items: { type: "integer" }, description: "Frases en las que la cámara se acerca a la cara (da ritmo, como un corte)." },
    encimas: ESQUEMA_ENCIMAS,
    portada: { type: "array", description: "Texto para la portada del reel, en 2 o 3 líneas cortas (la clave en enorme).", items: { type: "object", properties: { texto: { type: "string" }, tam: { type: "string", enum: TAMANOS } }, required: ["texto", "tam"], additionalProperties: false } },
    titulo: { type: "string", description: "Nombre corto del reel (máx. 70 caracteres)." },
    caption: { type: "string", description: "Texto para la publicación, listo para pegar, con la voz del cliente (máx. 900 caracteres)." },
  },
  required: ["quitar", "por_que", "gancho_pantalla", "resaltar", "textos", "acercar", "encimas", "portada", "titulo", "caption"],
  additionalProperties: false,
};

/** Lo que DELTA sabe de la marca del cliente: su ficha de marca y, si hay, su habilidad "marca-…". */
function marcaDe(c) {
  const partes = [];
  const ficha = textoFicha(c?.id);
  if (ficha) partes.push(ficha);
  let lista = [];
  try { lista = habilidades.activas(); } catch { lista = []; }
  const palabras = sinAcentos(c?.nombre).split(/[^a-z0-9]+/).filter((p) => p.length >= 4 && !["clinica", "doctor", "doctora", "centro", "consultorio"].includes(p));
  const h = lista.find((x) => /marca/i.test(x.nombre) && palabras.some((p) => sinAcentos(x.nombre).includes(p)));
  if (h) { try { partes.push(habilidades.leer(h.nombre).slice(0, 12000)); } catch { /* sin guía */ } }
  return partes.length ? { texto: partes.join("\n\n---\n\n") } : null;
}

/** Cómo editar, en palabras, según la ficha del estilo que se copia. */
export function instruccionesDeEstilo(ref) {
  const d = ref?.datos || referencias.referencia().datos;
  const ritmo = d.ritmo_seg ? ` En el reel de ejemplo la imagen cambia cada ${d.ritmo_seg} s en promedio.` : "";
  return [
    `Estilo a copiar: «${ref?.nombre || "Títulos grandes"}».${d.descripcion ? ` ${d.descripcion}` : ""}${d.consejos ? ` ${d.consejos}` : ""}`,
    d.textos === "cada_idea" ? "- Títulos grandes: pon uno cada vez que empieza una idea nueva (cada 1 a 3 frases), con las 2 a 6 palabras clave de lo que se dice, en 1 a 3 líneas; la palabra o cifra clave en tamaño enorme. El primero va en la primera frase y funciona como gancho."
      : d.textos === "inicio" ? "- Títulos grandes: solo uno, en la primera frase, con el gancho."
      : "- Títulos grandes: ninguno (textos vacío).",
    d.acercamientos === "seguido" ? `- Acercamientos: alterna, más o menos en 4 de cada 10 frases, para que se sienta ritmo como si hubiera cortes.${ritmo}`
      : d.acercamientos === "a_veces" ? "- Acercamientos: solo en 1 a 3 momentos clave (el remate, la cifra, la llamada a la acción)."
      : "- Acercamientos: ninguno.",
    d.encimas === "seguido" ? "- Tomas encima: cada vez que se hable de algo que una toma de la lista muestra."
      : d.encimas === "a_veces" ? "- Tomas encima: 1 a 3, solo cuando una toma de la lista muestra justo lo que se dice."
      : "- Tomas encima: ninguna.",
  ].join("\n");
}

const tomasParaClaude = (clienteId) => {
  try {
    return (listarTomas({ cliente: clienteId, limite: 60 }).tomas || []).filter((t) => t.estado === "lista" && t.tipo !== "camara")
      .map((t) => ({ id: t.id, tipo: t.tipo_nombre, que_se_ve: t.descripcion, etiquetas: t.etiquetas, segundos: t.duracion }));
  } catch { return []; }
};

let claude = null;
async function llamar({ sistema, contenido, nombre, esquema, max_tokens = 6000 }) {
  claude ||= new Anthropic();
  const r = await claude.messages.create({
    model: MODELO(),
    max_tokens,
    system: sistema,
    tools: [{ name: nombre, description: "Entrega la edición del reel", input_schema: esquema }],
    // Sonnet 5.5 y Opus 5.5 no aceptan forzar una herramienta: se pide en el mensaje.
    tool_choice: { type: "auto" },
    messages: [{ role: "user", content: `${contenido}\n\nEntrega tu respuesta solo llamando a la herramienta ${nombre}.` }],
  });
  const b = r.content.find((x) => x.type === "tool_use");
  if (!b) throw new Error("Claude no entregó la edición.");
  return b.input;
}

async function decidir({ c, lista, titulo, ref, mantener, tomas }) {
  if (claudeFalso) return claudeFalso({ c, lista, titulo, ref, mantener, tomas });
  const marca = marcaDe(c);
  return llamar({
    nombre: "entregar_edicion",
    esquema: ESQUEMA,
    sistema: `Eres la editora de video de una agencia de marketing en México. Recibes la transcripción de un clip crudo grabado con el celular, cortada en frases numeradas con su tiempo, y armas la edición del reel copiando un estilo.\n\n${mantener ? "El dueño ya cortó su video: NO quites ninguna frase (quitar vacío). Solo dale el estilo." : "Reglas para quitar tomas:\n- Si una idea se dijo varias veces, quédate con la ÚLTIMA versión completa y bien dicha; quita las anteriores.\n- Quita frases trabadas, cortadas a la mitad, órdenes de corte («corta», «otra vez», «va de nuevo») y comentarios fuera de cámara.\n- NO quites contenido bueno que no se repite: ante la duda, déjalo.\n- No reordenes nada."}\n\nCómo editar:\n${instruccionesDeEstilo(ref)}\n- Nunca pongas títulos, acercamientos ni tomas encima en frases que quitaste.\n- Los textos van en español de México, con la voz del cliente, sin emojis; nada de promesas médicas que COFEPRIS o Meta puedan observar.${marca ? `\n\nGuía de marca del cliente:\n${marca.texto}` : ""}`,
    contenido: `Cliente: ${c?.nombre || "—"}${c?.giro ? ` (${c.giro})` : ""}\n${titulo ? `Tema del reel según el dueño: ${titulo}\n` : ""}\nFrases del clip:\n${lista.map((f) => `[${f.i}] (${f.inicio.toFixed(1)}–${f.fin.toFixed(1)} s) ${f.texto}`).join("\n")}\n\nTomas de la biblioteca que puedes poner encima:\n${tomas.length ? tomas.map((t) => JSON.stringify(t)).join("\n") : "(ninguna: encimas vacío)"}`,
  });
}

export function limpiarPlan(p = {}, lista = []) {
  const ids = new Set(lista.map((f) => f.i));
  const quitar = [...new Set((Array.isArray(p.quitar) ? p.quitar : []).map(Number).filter((n) => ids.has(n)))];
  // Nunca dejar el reel vacío: si quiere quitar todo, no se quita nada
  const seguro = quitar.length >= lista.length ? [] : quitar;
  return {
    quitar: seguro,
    por_que: texto(p.por_que, 400),
    gancho_pantalla: texto(p.gancho_pantalla, 70).replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, "").trim(),
    resaltar: (Array.isArray(p.resaltar) ? p.resaltar : []).map((s) => texto(s, 30)).filter(Boolean).slice(0, 12),
    titulo: texto(p.titulo, 80),
    caption: String(p.caption ?? "").replace(/\r/g, "").trim().slice(0, 1200),
    portada: (Array.isArray(p.portada) ? p.portada : []).map(lineaLimpia).filter((l) => l.t).slice(0, 4),
  };
}

/** De lo que dijo Claude (por número de frase) a la edición (por k). */
export function edicionDeClaude(crudo = {}, lista, base) {
  const porI = new Map(lista.map((f) => [f.i, f.k]));
  const k = (i) => porI.get(Number(i));
  const fuera = (crudo.quitar || []).map(k).filter((x) => x !== undefined);
  const fueraSet = new Set(fuera);
  return {
    ...base,
    fuera,
    zoom: (crudo.acercar || []).map(k).filter((x) => x !== undefined && !fueraSet.has(x)),
    textos: (crudo.textos || []).map((t) => ({ k: k(t.frase), hasta: k(t.hasta) ?? k(t.frase), lineas: (t.lineas || []).map((l) => ({ t: l.texto ?? l.t, tam: l.tam })) })).filter((t) => t.k !== undefined && !fueraSet.has(t.k)),
    encimas: (crudo.encimas || []).map((e) => ({ k: k(e.frase), tipo: "toma", ref: Number(e.toma) })).filter((e) => e.k !== undefined && !fueraSet.has(e.k)),
    vel: Object.fromEntries((crudo.velocidad || []).map((v) => [k(v.frase), Number(v.vel)]).filter(([kk]) => kk !== undefined)),
  };
}

/** Sin Claude: la edición sale del estilo, sin inventar textos que no se dijeron. */
export function edicionSinClaude({ lista, quitar, ref, base, gancho }) {
  const d = ref?.datos || referencias.referencia().datos;
  const fuera = new Set(quitar);
  const quedan = lista.filter((f) => !fuera.has(f.i));
  const textos = [];
  if (d.textos !== "nunca" && quedan[0]) {
    const primero = gancho || quedan[0].palabras.slice(0, 5).map((w) => w.t).join(" ");
    textos.push({ k: quedan[0].k, hasta: quedan[0].k, lineas: lineasDe(primero.replace(/[.,;:]+$/, "")) });
    if (d.textos === "cada_idea") {
      for (let j = 3; j < quedan.length; j += 3) textos.push({ k: quedan[j].k, hasta: quedan[j].k, lineas: lineasDe(quedan[j].palabras.slice(0, 4).map((w) => w.t).join(" ").replace(/[.,;:]+$/, "")) });
    }
  }
  const cada = d.acercamientos === "seguido" ? 2 : d.acercamientos === "a_veces" ? 5 : 0;
  return {
    ...base,
    fuera: quedan.length ? lista.filter((f) => fuera.has(f.i)).map((f) => f.k) : [],
    zoom: cada ? quedan.filter((_, j) => j % cada === cada - 1).map((f) => f.k) : [],
    textos,
    encimas: [],
  };
}

// =====================================================================
//  El trabajo
// =====================================================================
const enCurso = new Set();
let fila_ = Promise.resolve(); // uno a la vez: ffmpeg usa todo el procesador

function fallar(id, msg) {
  db.prepare("UPDATE reels_editados SET estado = 'error', error = ?, terminado = ? WHERE id = ?").run(texto(msg, 400), ahora(), id);
}
export const poner = (id, campos) => {
  const k = Object.keys(campos);
  db.prepare(`UPDATE reels_editados SET ${k.map((x) => `${x} = ?`).join(", ")} WHERE id = ?`).run(...k.map((x) => campos[x]), id);
};

/** Lo último que se usó con este cliente. */
export function estiloDeCliente(clienteId) {
  const g = json(getAjuste(`editor_estilo:${clienteId}`), null);
  const viejo = { clasico: "casa:clasico", resaltado: "casa:resaltado", solo_cortes: "casa:limpio" }[g?.estilo];
  const ref = referencias.referencia(g?.referencia || viejo || "casa:titulos");
  return { referencia: ref.clave, estilo: estiloValido(g?.estilo || ref.datos.subtitulos), color: colorValido(g?.color || ref.datos.color), gancho: g?.gancho !== false, mantener: Boolean(g?.mantener) };
}

/** Recibe el clip ya guardado en disco (ruta temporal) y arranca. Regresa enseguida. */
export async function crear({ archivo, cliente: cl, estilo, referencia, color, gancho = true, titulo, mantener = false } = {}) {
  let mover = archivo;
  try {
    const c = agencia.clienteRequerido(cl);
    const info = renderFalso ? { duracion: 20, ancho: 1080, alto: 1920, video: true, audio: true } : await infoClip(archivo);
    if (!info.video) throw new Error("No encontré imagen en ese archivo. ¿Seguro que es un video?");
    if (!info.audio) throw new Error("Ese video no tiene sonido. El editor necesita oír lo que se dice para cortar las tomas malas.");
    if (info.duracion > MAX_DURACION) throw new Error(`El clip dura ${Math.round(info.duracion)} segundos. Por ahora el editor acepta hasta ${MAX_DURACION / 60} minutos: córtalo en partes.`);
    if (!voz.estadoVoz().oido && !transcribirFalso) throw new Error("Falta la llave de ElevenLabs en Railway (ELEVENLABS_API_KEY) para que DELTA oiga el video.");
    // Con un estilo de subtítulos suelto (como antes) se usa el estilo de la casa que se le parece
    const clave = referencia || (estilo ? { clasico: "casa:clasico", resaltado: "casa:resaltado", solo_cortes: "casa:limpio", ninguno: "casa:limpio" }[estilo] || "casa:resaltado" : null) || estiloDeCliente(c.id).referencia;
    const ref = referencias.referencia(clave);
    const subt = estilo ? estiloValido(estilo) : ref.datos.subtitulos;
    const col = colorValido(color || ref.datos.color);
    setAjuste(`editor_estilo:${c.id}`, JSON.stringify({ referencia: ref.clave, estilo: subt, color: col, gancho: Boolean(gancho), mantener: Boolean(mantener) }));
    const original = nombreNuevo("orig");
    try { fs.renameSync(archivo, path.join(CARPETA, original)); }
    catch { fs.copyFileSync(archivo, path.join(CARPETA, original)); fs.rmSync(archivo, { force: true }); } // /tmp y /data pueden ser discos distintos
    mover = null;
    const r = db.prepare("INSERT INTO reels_editados (cliente_id, titulo, estilo, color, gancho, estado, original, ancho, alto, duracion_original, referencia, mantener) VALUES (?,?,?,?,?, 'en_fila', ?,?,?,?,?,?)")
      .run(c.id, texto(titulo, 120) || null, subt, col, gancho ? 1 : 0, original, info.ancho, info.alto, info.duracion, JSON.stringify(ref), mantener ? 1 : 0);
    const id = Number(r.lastInsertRowid);
    procesar(id);
    return obtener(id);
  } finally {
    if (mover) fs.rmSync(mover, { force: true });
  }
}

const tomaDelCliente = (clienteId) => (id) => { const t = obtenerToma(id); return Boolean(t && t.cliente_id === clienteId); };

/** Arma el reel con la edición guardada. */
async function armar(r) {
  const original = existe(r.original);
  const palabras = json(r.palabras, []);
  const ed = json(r.edicion, null);
  const l = linea({ palabras, ed, duracion: r.duracion_original });
  if (!l.piezas.length) throw new Error("No quedó nada después de cortar. Revisa que el clip tenga a alguien hablando.");
  const plan = json(r.plan, {});
  const assTexto = armarAss({ estilo: ed.subtitulos, color: ed.color, palabras: l.palabras, titulos: l.titulos, resaltar: plan.resaltar, duracion: l.duracion, mayusculas: ed.mayusculas, gancho_texto: r.gancho && !l.titulos.length ? plan.gancho_pantalla : "" });
  const salida = nombreNuevo("mp4"), miniatura = nombreNuevo("jpg");
  await render({ original, piezas: l.piezas, ancho: r.ancho, alto: r.alto, assTexto, salida: path.join(CARPETA, salida), miniatura: path.join(CARPETA, miniatura), encimas: encimasConArchivo(l.encimas), volumen: ed.volumen });
  for (const f of [r.salida, r.miniatura]) { const p = ruta(f); if (p) fs.rmSync(p, { force: true }); }
  poner(r.id, { estado: "listo", salida, miniatura: fs.existsSync(path.join(CARPETA, miniatura)) ? miniatura : null, duracion_final: Math.round(l.duracion * 10) / 10, error: null, terminado: ahora(), pendiente: 0, estilo: ed.subtitulos, color: ed.color });
}

/** Todo el trabajo. Nunca lanza: si algo sale mal queda en "error". */
export function procesar(id, { rehacer = false } = {}) {
  if (enCurso.has(id)) return fila_;
  enCurso.add(id);
  fila_ = fila_.then(async () => {
    try {
      let r = fila(id);
      if (!r) return;
      const original = existe(r.original);
      if (!original) throw new Error("El clip original ya no está guardado. Súbelo de nuevo.");
      const c = agencia.obtenerCliente(r.cliente_id);

      // 1) Oír (si ya se oyó, se reutiliza) y la copia para la vista previa
      let palabras = json(r.palabras, null);
      if (!palabras) {
        poner(id, { estado: "oyendo", error: null });
        const mp3 = transcribirFalso ? Buffer.alloc(0) : await sacarAudio(original);
        const t = transcribirFalso ? await transcribirFalso(mp3) : await voz.transcribirConTiempos(mp3);
        palabras = t.palabras || [];
        if (!palabras.length) throw new Error("No escuché que se dijera nada en el video. El editor funciona con clips donde alguien habla.");
        poner(id, { palabras: JSON.stringify(palabras) });
      }
      if (!existe(r.vista) && !renderFalso) {
        const vista = await hacerVista(original);
        if (vista) poner(id, { vista });
      }

      // 2) Decidir la edición (si ya hay y solo se vuelve a armar, se reutiliza)
      r = fila(id);
      let ed = rehacer ? json(r.edicion, null) : null;
      if (!ed) {
        poner(id, { estado: "decidiendo" });
        const lista = frases(palabras);
        const ref = json(r.referencia, null) || referencias.referencia();
        const base = edicionVacia({ subtitulos: r.estilo || ref.datos.subtitulos, color: r.color, posicion: ref.datos.posicion, mayusculas: ref.datos.mayusculas });
        let crudo = null;
        if (process.env.ANTHROPIC_API_KEY || claudeFalso) {
          try { crudo = await decidir({ c, lista, titulo: r.titulo, ref, mantener: Boolean(r.mantener), tomas: tomasParaClaude(r.cliente_id) }); } catch (e) { console.error("[editor] claude", e.message); }
        }
        let plan;
        let propuesta;
        if (crudo) {
          if (r.mantener) crudo.quitar = [];
          plan = limpiarPlan(crudo, lista);
          const d = ref.datos;
          if (d.textos === "nunca") crudo.textos = [];
          if (d.acercamientos === "nunca") crudo.acercar = [];
          if (d.encimas === "nunca") crudo.encimas = [];
          propuesta = edicionDeClaude({ ...crudo, quitar: plan.quitar }, lista, base);
          // Si Claude no puso títulos pero el estilo los lleva, al menos el gancho
          if (d.textos !== "nunca" && !propuesta.textos.length && plan.gancho_pantalla) {
            const primera = lista.find((f) => !plan.quitar.includes(f.i));
            if (primera) propuesta.textos = [{ k: primera.k, hasta: primera.k, lineas: lineasDe(plan.gancho_pantalla) }];
          }
        } else {
          const quitar = r.mantener ? [] : tomasMalasSinClaude(lista);
          plan = { ...limpiarPlan({}, lista), quitar, por_que: r.mantener ? "Dejé tus cortes tal cual y le di el estilo (sin Claude)." : "Quité las tomas repetidas y los silencios (sin Claude, solo por lo que se repitió)." };
          propuesta = edicionSinClaude({ lista, quitar, ref, base, gancho: r.titulo });
        }
        const limpio = limpiarEdicion(propuesta, palabras, { imagenes: json(r.imagenes, []), tomaOk: tomaDelCliente(r.cliente_id) });
        poner(id, { plan: JSON.stringify(plan), edicion: JSON.stringify(limpio.ed), titulo: r.titulo || plan.titulo || null });
      }

      // 3) Armar
      poner(id, { estado: "armando" });
      await armar(fila(id));
      podar();
    } catch (e) {
      console.error("[editor]", id, e.message);
      fallar(id, e.message || "Algo salió mal. Intenta de nuevo.");
    } finally {
      enCurso.delete(id);
    }
  });
  return fila_;
}

const puedeEditar = (r) => {
  if (!r) throw new Error("Ese reel ya no está");
  if (enCurso.has(r.id) || !["listo", "error"].includes(r.estado)) throw new Error("Espera a que DELTA termine este reel.");
  if (!r.palabras || !r.edicion) throw new Error("Este reel todavía no tiene edición.");
};

/** Guarda los cambios de la pantalla de edición (no arma el video: eso es «Armar»). */
export function guardarEdicion(id, cambios = {}) {
  const r = fila(id);
  puedeEditar(r);
  const actual = json(r.edicion, {});
  const nueva = { ...actual, ...cambios };
  const { ed } = limpiarEdicion(nueva, json(r.palabras, []), { imagenes: json(r.imagenes, []), tomaOk: tomaDelCliente(r.cliente_id) });
  poner(r.id, { edicion: JSON.stringify(ed), pendiente: 1 });
  if (cambios.caption !== undefined || cambios.gancho_pantalla !== undefined) {
    const plan = json(r.plan, {});
    if (cambios.caption !== undefined) plan.caption = String(cambios.caption ?? "").replace(/\r/g, "").trim().slice(0, 1200);
    if (cambios.gancho_pantalla !== undefined) plan.gancho_pantalla = texto(cambios.gancho_pantalla, 70);
    poner(r.id, { plan: JSON.stringify(plan) });
  }
  return obtener(r.id);
}

/** Vuelve a armar el video con la edición guardada. No vuelve a oír ni a llamar a Claude. */
export function armarDeNuevo(id) {
  const r = fila(id);
  puedeEditar(r);
  if (!existe(r.original)) throw new Error(`El clip original solo se guarda ${DIAS_ORIGINAL} días y este ya se borró. Súbelo de nuevo para cambiarlo.`);
  poner(r.id, { estado: "en_fila", error: null });
  procesar(r.id, { rehacer: true });
  return obtener(r.id);
}

/** Lo rehace con otro estilo de subtítulos, color o sin gancho (para el chat y la pantalla vieja). */
export function rehacer(id, { estilo, color, gancho, gancho_texto } = {}) {
  const r = fila(id);
  if (!r) throw new Error("Ese reel ya no está");
  if (enCurso.has(r.id) || !["listo", "error"].includes(r.estado)) throw new Error("Espera a que DELTA termine este reel.");
  if (!existe(r.original)) throw new Error(`El clip original solo se guarda ${DIAS_ORIGINAL} días y este ya se borró. Súbelo de nuevo para rehacerlo.`);
  const e = estilo ? estiloValido(estilo) : r.estilo;
  const col = color ? colorValido(color) : r.color;
  const g = gancho === undefined ? r.gancho : (gancho ? 1 : 0);
  const plan = json(r.plan, null);
  if (gancho_texto !== undefined && plan) {
    plan.gancho_pantalla = texto(gancho_texto, 70);
    poner(r.id, { plan: JSON.stringify(plan) });
  }
  const ed = json(r.edicion, null);
  if (ed) {
    ed.subtitulos = e; ed.color = col;
    if (!g) ed.textos = (ed.textos || []).slice(1);
    else if (gancho_texto !== undefined && ed.textos?.[0]) ed.textos[0].lineas = lineasDe(gancho_texto);
    poner(r.id, { edicion: JSON.stringify(ed) });
  }
  poner(r.id, { estilo: e, color: col, gancho: g, estado: "en_fila", error: null });
  const previo = json(getAjuste(`editor_estilo:${r.cliente_id}`), {});
  setAjuste(`editor_estilo:${r.cliente_id}`, JSON.stringify({ ...previo, estilo: e, color: col, gancho: Boolean(g) }));
  procesar(r.id, { rehacer: Boolean(ed) });
  return obtener(r.id);
}

// ---------------------------------------------------------------------
//  Pídele a DELTA: cambios con palabras
// ---------------------------------------------------------------------
const ESQUEMA_PEDIDO = {
  type: "object",
  properties: {
    respuesta: { type: "string", description: "En una o dos frases, qué cambiaste (o por qué no se pudo)." },
    quitar: { type: "array", items: { type: "integer" }, description: "TODAS las frases que quedan fuera después del cambio." },
    velocidad: { type: "array", items: { type: "object", properties: { frase: { type: "integer" }, vel: { type: "number", enum: VELOCIDADES } }, required: ["frase", "vel"], additionalProperties: false }, description: "Frases más rápidas (las que no aparecen van normal)." },
    acercar: { type: "array", items: { type: "integer" }, description: "TODAS las frases con acercamiento." },
    textos: ESQUEMA_TEXTOS,
    encimas: ESQUEMA_ENCIMAS,
    subtitulos: { type: "string", enum: Object.keys(ESTILOS) },
    color: { type: "string", description: "Color de la marca en #RRGGBB." },
    posicion: { type: "string", enum: ["arriba", "centro", "abajo"], description: "Dónde van los títulos grandes." },
    mayusculas: { type: "boolean" },
  },
  required: ["respuesta", "quitar", "velocidad", "acercar", "textos", "encimas", "subtitulos", "color", "posicion", "mayusculas"],
  additionalProperties: false,
};

export async function pedir(id, pedido) {
  const r = fila(id);
  puedeEditar(r);
  const p = texto(pedido, 600);
  if (!p) throw new Error("Escribe qué quieres cambiar.");
  if (!process.env.ANTHROPIC_API_KEY && !claudeFalso) throw new Error("Para pedir cambios con palabras falta la llave de Claude (ANTHROPIC_API_KEY).");
  const palabras = json(r.palabras, []);
  const ed = json(r.edicion, {});
  const lista = frases(palabras, { partir: ed.partir });
  const porK = new Map(lista.map((f) => [f.k, f.i]));
  const i = (k) => porK.get(k);
  const imgs = json(r.imagenes, []);
  const estado = {
    frases: lista.map((f) => `[${f.i}] (${f.inicio.toFixed(1)} s) ${ed.fuera.includes(f.k) ? "[FUERA] " : ""}${ed.vel?.[f.k] ? `[x${ed.vel[f.k]}] ` : ""}${ed.zoom.includes(f.k) ? "[ACERCA] " : ""}${f.texto}`).join("\n"),
    textos: ed.textos.map((t) => ({ frase: i(t.k), hasta: i(t.hasta), lineas: t.lineas.map((l) => ({ texto: l.t, tam: l.tam })) })),
    encimas: ed.encimas.filter((e) => e.tipo === "toma").map((e) => ({ frase: i(e.k), toma: e.ref })),
    imagenes_encima: ed.encimas.filter((e) => e.tipo === "imagen").map((e) => ({ frase: i(e.k) })),
    subtitulos: ed.subtitulos, color: ed.color, posicion: ed.posicion, mayusculas: ed.mayusculas,
  };
  const c = agencia.obtenerCliente(r.cliente_id);
  const tomas = tomasParaClaude(r.cliente_id);
  let crudo;
  if (claudeFalso) crudo = await claudeFalso({ tipo: "pedido", pedido: p, lista, estado, tomas });
  else {
    const marca = marcaDe(c);
    crudo = await llamar({
      nombre: "entregar_cambios",
      esquema: ESQUEMA_PEDIDO,
      max_tokens: 6000,
      sistema: `Eres la editora de video de una agencia de marketing en México. Un reel ya está editado; el dueño te pide un cambio con sus palabras. Devuelves la edición COMPLETA ya con el cambio: copia todo lo que no se pidió cambiar tal cual. Si no se puede (por ejemplo, agregar música o algo que no está en el clip), no cambies nada y explícalo en la respuesta. Los textos en español de México, sin emojis. Subtítulos: ninguno, clasico (blancos gruesos), resaltado (la palabra se ilumina), caja, minimal (finos), elegante (serifa).${marca ? `\n\nGuía de marca del cliente:\n${marca.texto.slice(0, 6000)}` : ""}`,
      contenido: `Cliente: ${c?.nombre || "—"}\n\nFrases del clip:\n${estado.frases}\n\nEdición actual:\n${JSON.stringify({ ...estado, frases: undefined })}\n\nTomas de la biblioteca que puedes poner encima:\n${tomas.length ? tomas.map((t) => JSON.stringify(t)).join("\n") : "(ninguna)"}\n\nLo que pide el dueño: «${p}»`,
    });
  }
  const conImagenes = ed.encimas.filter((e) => e.tipo === "imagen");
  const nueva = edicionDeClaude(crudo, lista, { ...ed, subtitulos: crudo.subtitulos ?? ed.subtitulos, color: crudo.color ?? ed.color, posicion: crudo.posicion ?? ed.posicion, mayusculas: crudo.mayusculas ?? ed.mayusculas });
  // Las imágenes que subió el dueño se quedan donde estaban (Claude no las ve)
  nueva.encimas = [...nueva.encimas.filter((e) => !conImagenes.some((x) => x.k === e.k)), ...conImagenes.filter((x) => !nueva.fuera.includes(x.k))];
  const { ed: limpia } = limpiarEdicion(nueva, palabras, { imagenes: imgs, tomaOk: tomaDelCliente(r.cliente_id) });
  poner(r.id, { edicion: JSON.stringify(limpia), pendiente: 1 });
  return { reel: obtener(r.id), respuesta: texto(crudo.respuesta, 400) || "Listo." };
}

// ---------------------------------------------------------------------
//  Imágenes para poner encima (capturas, fotos del producto…)
// ---------------------------------------------------------------------
export function subirImagen(id, buf, tipo) {
  const r = fila(id);
  if (!r) throw new Error("Ese reel ya no está");
  const ext = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" }[String(tipo || "").split(";")[0]];
  if (!ext) throw new Error("Sube una imagen JPG, PNG o WebP.");
  if (!buf?.length) throw new Error("La imagen llegó vacía.");
  if (buf.length > MAX_IMAGEN_MB * 1048576) throw new Error(`La imagen pesa más de ${MAX_IMAGEN_MB} MB.`);
  const lista = json(r.imagenes, []);
  if (lista.length >= MAX_IMAGENES) throw new Error(`Este reel ya tiene ${MAX_IMAGENES} imágenes.`);
  const nombre = nombreNuevo(ext);
  fs.writeFileSync(path.join(CARPETA, nombre), buf);
  poner(r.id, { imagenes: JSON.stringify([...lista, nombre]) });
  return { ref: nombre, url: `/api/editor/${r.id}/imagen/${nombre}` };
}

// =====================================================================
//  3 ganchos de prueba: el mismo reel, pero cada versión abre distinto
// =====================================================================
export const MAX_AVANCE = 7; // segundos máximos de la frase que se adelanta al inicio

const ESQUEMA_GANCHOS = {
  type: "object",
  properties: {
    versiones: {
      type: "array",
      description: "Exactamente 3 versiones de gancho, cada una con un ángulo distinto.",
      items: {
        type: "object",
        properties: {
          nombre: { type: "string", description: "Nombre corto del ángulo, ej. Pregunta, Dato fuerte, Error común, Resultado, Polémica (máx. 24 caracteres)" },
          texto_pantalla: { type: "string", description: "El texto grande de arriba en los primeros 3 segundos (máx. 60 caracteres, sin emojis). Distinto al de las otras versiones y al original." },
          abre_con: { type: "integer", description: "Número de la frase del clip que se adelanta al inicio como avance (la más fuerte para ese ángulo, de máx. 7 segundos). -1 si esta versión abre igual que el original y solo cambia el texto." },
          por_que: { type: "string", description: "En una frase: por qué este gancho podría detener a alguien que no conoce la cuenta." },
        },
        required: ["nombre", "texto_pantalla", "abre_con", "por_que"],
        additionalProperties: false,
      },
    },
  },
  required: ["versiones"],
  additionalProperties: false,
};

async function pedirGanchos({ c, quedan, actual, titulo }) {
  if (claudeFalso) return claudeFalso({ c, quedan, actual, titulo, tipo: "ganchos" });
  const marca = marcaDe(c);
  return llamar({
    nombre: "entregar_ganchos",
    esquema: ESQUEMA_GANCHOS,
    max_tokens: 3000,
    sistema: `Eres estratega de contenido de una agencia de marketing en México. Un reel ya está editado. Vas a proponer 3 ganchos de prueba para subirlos como "reels de prueba" de Instagram, que solo ve gente que NO sigue la cuenta, y ver cuál la detiene más.\n\nCada versión puede adelantar al inicio una frase del mismo clip (la más fuerte para ese ángulo: un dato, una pregunta, un resultado, una frase polémica) y lleva un texto arriba distinto. Usa ángulos realmente diferentes entre sí. Al menos 2 de las 3 deben adelantar una frase (abre_con), y que no sea la frase con la que ya empieza el reel. Escribe en español de México con la voz del cliente; nada de promesas médicas que COFEPRIS o Meta puedan observar.${marca ? `\n\nGuía de marca del cliente:\n${marca.texto}` : ""}`,
    contenido: `Cliente: ${c?.nombre || "—"}\n${titulo ? `Tema del reel: ${titulo}\n` : ""}Gancho actual (texto arriba): ${actual || "(ninguno)"}\n\nFrases del reel, en orden (la primera es con la que abre hoy):\n${quedan.map((f) => `[${f.i}] (${(f.fin - f.inicio).toFixed(1)} s) ${f.texto}`).join("\n")}`,
  });
}

/** Sin Claude: adelanta las frases con cifras, preguntas o más fuerza. */
export function ganchosSinClaude(quedan) {
  const puntos = (f) => (/\d/.test(f.texto) ? 3 : 0) + (/[¿?]/.test(f.texto) ? 3 : 0) + (/[¡!]/.test(f.texto) ? 2 : 0) + Math.min(2, f.palabras.length / 6);
  const candidatas = quedan.slice(1).filter((f) => f.fin - f.inicio <= MAX_AVANCE).sort((a, b) => puntos(b) - puntos(a)).slice(0, 3);
  const nombres = ["Dato fuerte", "Pregunta", "Directo al punto"];
  const out = candidatas.map((f, k) => ({ nombre: nombres[k], texto_pantalla: texto(f.texto, 60), abre_con: f.i, por_que: "Abre con una de las frases más fuertes del clip." }));
  while (out.length < 3) out.push({ nombre: `Versión ${out.length + 1}`, texto_pantalla: "", abre_con: -1, por_que: "Abre igual que el original." });
  return out;
}

export function limpiarGanchos(v = {}, quedan = []) {
  const ids = new Set(quedan.slice(1).filter((f) => f.fin - f.inicio <= MAX_AVANCE + 0.5).map((f) => f.i));
  const lista = (Array.isArray(v.versiones) ? v.versiones : Array.isArray(v) ? v : []).slice(0, 3).map((x, k) => ({
    nombre: texto(x?.nombre, 24) || `Versión ${k + 1}`,
    texto: texto(x?.texto_pantalla, 70).replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, "").trim(),
    abre_con: ids.has(Number(x?.abre_con)) ? Number(x.abre_con) : null,
    por_que: texto(x?.por_que, 220),
  }));
  return lista;
}

function borrarVersiones(g) {
  for (const v of g?.versiones || []) for (const f of [v.salida, v.miniatura]) { const p = ruta(f); if (p) fs.rmSync(p, { force: true }); }
}

/** Pide las 3 versiones de gancho de un reel listo. Regresa enseguida. */
export function crearGanchos(id) {
  const r = fila(id);
  if (!r) throw new Error("Ese reel ya no está");
  if (r.estado !== "listo") throw new Error("Primero deja que DELTA termine de editar el reel.");
  if (!existe(r.original)) throw new Error(`El clip crudo solo se guarda ${DIAS_ORIGINAL} días y el de este reel ya se borró. Súbelo de nuevo para sacar los ganchos.`);
  const g = json(r.ganchos, null);
  if (g?.estado === "haciendo" || enCurso.has(`g${r.id}`)) throw new Error("DELTA ya está armando los ganchos de este reel.");
  borrarVersiones(g);
  poner(r.id, { ganchos: JSON.stringify({ estado: "haciendo", versiones: [] }) });
  procesarGanchos(r.id);
  return obtener(r.id);
}

export function procesarGanchos(id) {
  const clave = `g${id}`;
  if (enCurso.has(clave)) return fila_;
  enCurso.add(clave);
  fila_ = fila_.then(async () => {
    try {
      const r = fila(id);
      if (!r) return;
      const original = existe(r.original);
      if (!original) throw new Error("El clip crudo ya no está guardado. Súbelo de nuevo.");
      const palabras = json(r.palabras, []);
      const plan = json(r.plan, {});
      const ed = json(r.edicion, null) || edicionDeClaude({ quitar: plan.quitar || [] }, frases(palabras), edicionVacia({ subtitulos: r.estilo, color: r.color }));
      const lista = frases(palabras, { partir: ed.partir });
      const fuera = new Set(ed.fuera || []);
      const quedan = lista.filter((f) => !fuera.has(f.k));
      const c = agencia.obtenerCliente(r.cliente_id);
      let crudo = null;
      if (process.env.ANTHROPIC_API_KEY || claudeFalso) {
        try { crudo = await pedirGanchos({ c, quedan, actual: plan.gancho_pantalla, titulo: r.titulo }); } catch (e) { console.error("[editor] ganchos claude", e.message); }
      }
      let versiones = limpiarGanchos(crudo || { versiones: ganchosSinClaude(quedan) }, quedan);
      if (versiones.length < 3) versiones = [...versiones, ...limpiarGanchos({ versiones: ganchosSinClaude(quedan) }, quedan)].slice(0, 3);
      const l = linea({ palabras, ed, duracion: r.duracion_original });
      const hechas = [];
      for (const v of versiones) {
        const f = v.abre_con !== null ? lista.find((x) => x.i === v.abre_con) : null;
        const avance = f ? { a: aCuadro(Math.max(0, f.inicio - 0.06)), b: aCuadro(Math.min(r.duracion_original || f.fin + 0.15, f.fin + 0.15)) } : null;
        const corrida = avance ? avance.b - avance.a : 0;
        const palabrasAvance = avance ? palabras.filter((w) => (w.inicio + w.fin) / 2 >= avance.a && (w.inicio + w.fin) / 2 <= avance.b).map((w) => ({ t: w.t, inicio: Math.max(0, w.inicio - avance.a), fin: Math.max(0, w.fin - avance.a) })) : [];
        const enReel = [...palabrasAvance, ...l.palabras.map((w) => ({ ...w, inicio: w.inicio + corrida, fin: w.fin + corrida }))];
        const duracion = l.duracion + corrida;
        // El título del gancho es el de esta versión; los demás títulos se recorren lo que dura el avance
        const otros = l.titulos.filter((t) => t.t0 > 0.3).map((t) => ({ ...t, t0: t.t0 + corrida, t1: t.t1 + corrida }));
        const primero = v.texto ? [{ t0: 0, t1: Math.min(duracion, Math.max(3, corrida + 1)), lineas: lineasDe(v.texto), pos: ed.posicion || "arriba" }] : l.titulos.filter((t) => t.t0 <= 0.3).map((t) => ({ ...t, t1: t.t1 + corrida }));
        const titulos = l.titulos.length || ed.textos?.length ? [...primero, ...otros].sort((a, b) => a.t0 - b.t0) : [];
        for (let j = 0; j < titulos.length - 1; j++) if (titulos[j].t1 > titulos[j + 1].t0 - 0.05) titulos[j].t1 = Math.max(titulos[j].t0 + 0.5, titulos[j + 1].t0 - 0.05);
        const assTexto = armarAss({ estilo: ed.subtitulos, color: ed.color, palabras: enReel, gancho_texto: titulos.length ? "" : v.texto, titulos, resaltar: plan.resaltar, duracion, mayusculas: ed.mayusculas });
        const salida = nombreNuevo("mp4"), miniatura = nombreNuevo("jpg");
        const encimas = encimasConArchivo(l.encimas).map((e) => ({ ...e, t0: e.t0 + corrida, t1: e.t1 + corrida }));
        await render({ original, piezas: l.piezas, ancho: r.ancho, alto: r.alto, assTexto, salida: path.join(CARPETA, salida), miniatura: path.join(CARPETA, miniatura), avance, encimas, volumen: ed.volumen });
        hechas.push({ ...v, salida, miniatura: fs.existsSync(path.join(CARPETA, miniatura)) ? miniatura : null, duracion: Math.round(duracion * 10) / 10 });
        poner(id, { ganchos: JSON.stringify({ estado: "haciendo", versiones: hechas }) });
      }
      poner(id, { ganchos: JSON.stringify({ estado: "listo", versiones: hechas, terminado: ahora() }) });
    } catch (e) {
      console.error("[editor] ganchos", id, e.message);
      const g = json(fila(id)?.ganchos, {});
      borrarVersiones(g);
      poner(id, { ganchos: JSON.stringify({ estado: "error", error: texto(e.message || "Algo salió mal. Intenta de nuevo.", 300), versiones: [] }) });
    } finally {
      enCurso.delete(clave);
    }
  });
  return fila_;
}

export function reintentar(id) {
  const r = fila(id);
  if (!r) throw new Error("Ese reel ya no está");
  if (r.estado !== "error") throw new Error("Ese reel no tiene error.");
  if (!existe(r.original)) throw new Error("El clip original ya no está guardado. Súbelo de nuevo.");
  poner(r.id, { estado: "en_fila", error: null });
  procesar(r.id, { rehacer: Boolean(r.edicion) });
  return obtener(r.id);
}

/** Lo manda a Contenido como pieza "esperando al cliente" (ya está editado). */
export function mandarAContenido(id) {
  const r = obtener(id);
  if (!r) throw new Error("Ese reel ya no está");
  if (r.estado !== "listo") throw new Error("Espera a que el reel esté listo.");
  const pieza = crearContenido({
    cliente: r.cliente_id,
    titulo: r.titulo || "Reel editado",
    formato: "reel",
    red: "instagram",
    etapa: "cliente",
    notas: [`Editado en el Editor de reels (${r.referencia?.nombre || ESTILOS[r.estilo]?.nombre || r.estilo}, ${r.duracion_final} s).`, r.plan?.gancho_pantalla ? `Gancho: ${r.plan.gancho_pantalla}` : "", r.plan?.caption || ""].filter(Boolean).join("\n").slice(0, 1000),
  });
  poner(r.id, { contenido_id: pieza.id });
  return obtener(r.id);
}

/** Todos los archivos de la portada (caras y PNG). */
export function archivosDePortada(p) {
  return [...(p?.caras || []).flatMap((c) => [c.f, c.chica]), p?.vertical, p?.feed_archivo].filter(Boolean);
}

export function borrar(id) {
  const r = fila(id);
  if (!r) throw new Error("Ese reel ya no está");
  if (enCurso.has(r.id) || enCurso.has(`g${r.id}`) || enCurso.has(`p${r.id}`)) throw new Error("Espera a que DELTA termine este reel para borrarlo.");
  borrarVersiones(json(r.ganchos, null));
  for (const f of [r.original, r.salida, r.miniatura, r.vista, ...json(r.imagenes, []), ...archivosDePortada(json(r.portada, null))]) { const p = ruta(f); if (p) fs.rmSync(p, { force: true }); }
  db.prepare("DELETE FROM reels_editados WHERE id = ?").run(r.id);
  return { ok: true };
}

/** Borra los clips crudos viejos y los reels de más. */
export function podar() {
  const limite = new Date(Date.now() - DIAS_ORIGINAL * 864e5).toISOString();
  for (const r of db.prepare("SELECT id, original, vista FROM reels_editados WHERE original IS NOT NULL AND creado < ? AND estado IN ('listo','error')").all(limite)) {
    for (const f of [r.original, r.vista]) { const p = ruta(f); if (p) fs.rmSync(p, { force: true }); }
    poner(r.id, { original: null, vista: null });
  }
  const viejos = db.prepare("SELECT id FROM reels_editados WHERE estado IN ('listo','error') ORDER BY id DESC LIMIT -1 OFFSET ?").all(MAX_REELS);
  for (const v of viejos) { try { borrar(v.id); } catch {} }
  // Restos de algo que se cortó a medias
  for (const f of fs.readdirSync(CARPETA)) {
    if (f.startsWith("tmp-") && !f.startsWith("tmp-ref-")) { try { if (Date.now() - fs.statSync(path.join(CARPETA, f)).mtimeMs > 3600e3) fs.rmSync(path.join(CARPETA, f), { force: true }); } catch {} }
  }
}

// =====================================================================
//  Lectura
// =====================================================================
export const enProceso = (clave) => enCurso.has(clave);
export const registrar = (clave, tarea) => {
  enCurso.add(clave);
  fila_ = fila_.then(tarea).finally(() => enCurso.delete(clave));
  return fila_;
};

function leerPortada(r) {
  const p = json(r.portada, null);
  if (!p) return null;
  const v = encodeURIComponent(p.hecha || p.creada || "");
  return {
    estado: p.estado, error: p.error || null,
    caras: (p.caras || []).map((c, n) => ({ n, url: `/api/editor/${r.id}/portada/cara/${n}?v=${v}`, chica: `/api/editor/${r.id}/portada/cara/${n}?chica=1&v=${v}` })),
    cara: p.cara ?? 0, lineas: p.lineas || [], color: p.color || r.color, plantilla: p.plantilla || "arriba", feed: p.feed !== false,
    vertical_url: p.vertical ? `/api/editor/${r.id}/portada/vertical?v=${v}` : null,
    feed_url: p.feed_archivo ? `/api/editor/${r.id}/portada/feed?v=${v}` : null,
    hecha: p.hecha || null,
  };
}

function leer(r, { completo = false } = {}) {
  if (!r) return null;
  const c = agencia.obtenerCliente(r.cliente_id);
  const plan = json(r.plan, null);
  const ed = json(r.edicion, null);
  const ref = json(r.referencia, null);
  const palabras = completo ? json(r.palabras, null) : null;
  const imagenes = json(r.imagenes, []);
  return {
    id: r.id,
    cliente_id: r.cliente_id,
    cliente: c?.nombre || null,
    titulo: r.titulo,
    estilo: r.estilo,
    estilo_nombre: ref?.nombre || ESTILOS[r.estilo]?.nombre || r.estilo,
    referencia: ref ? { clave: ref.clave, nombre: ref.nombre } : null,
    mantener: Boolean(r.mantener),
    color: r.color,
    gancho: Boolean(r.gancho),
    estado: r.estado,
    duracion_original: r.duracion_original ? Math.round(r.duracion_original * 10) / 10 : null,
    duracion_final: r.duracion_final,
    plan: plan ? { por_que: plan.por_que, gancho_pantalla: plan.gancho_pantalla, caption: plan.caption, tomas_quitadas: ed ? ed.fuera.length : plan.quitar?.length || 0, portada: plan.portada || [] } : null,
    tiene_original: Boolean(existe(r.original)),
    pendiente: Boolean(r.pendiente),
    contenido_id: r.contenido_id,
    error: r.error,
    creado: r.creado,
    terminado: r.terminado,
    ganchos: (() => {
      const g = json(r.ganchos, null);
      if (!g) return null;
      return {
        estado: g.estado, error: g.error || null, terminado: g.terminado || null,
        versiones: (g.versiones || []).map((v, k) => ({
          n: k + 1, nombre: v.nombre, texto: v.texto, por_que: v.por_que, adelanta: v.abre_con !== null, duracion: v.duracion,
          video_url: `/api/editor/${r.id}/gancho/${k + 1}`, miniatura_url: v.miniatura ? `/api/editor/${r.id}/gancho/${k + 1}?miniatura=1` : null,
        })),
      };
    })(),
    portada: leerPortada(r),
    video_url: r.estado === "listo" && r.salida ? `/api/editor/${r.id}/video` : null,
    miniatura_url: r.miniatura ? `/api/editor/${r.id}/miniatura` : null,
    ...(completo ? {
      edicion: ed,
      linea: palabras && ed ? linea({ palabras, ed, duracion: r.duracion_original }) : null,
      vista_url: existe(r.vista) ? `/api/editor/${r.id}/vista` : null,
      vertical: (r.alto || 0) >= (r.ancho || 0) * 1.3,
      imagenes: imagenes.map((f) => ({ ref: f, url: `/api/editor/${r.id}/imagen/${f}` })),
      ritmo_ref: ref?.datos?.ritmo_seg || null,
    } : {}),
  };
}

export const obtener = (id) => leer(fila(id));
export const obtenerCompleto = (id) => leer(fila(id), { completo: true });

export function listar({ cliente, limite = 40 } = {}) {
  const c = cliente ? agencia.clienteRequerido(cliente) : null;
  const max = Math.max(1, Math.min(100, Number(limite) || 40));
  const filas = c
    ? db.prepare("SELECT * FROM reels_editados WHERE cliente_id = ? ORDER BY id DESC LIMIT ?").all(c.id, max)
    : db.prepare("SELECT * FROM reels_editados ORDER BY id DESC LIMIT ?").all(max);
  return filas.map((r) => leer(r));
}

export function archivo(id, cual, n) {
  const r = fila(id);
  if (!r) return null;
  if (cual === "gancho" || cual === "gancho_miniatura") {
    const v = (json(r.ganchos, {}).versiones || [])[Number(n) - 1];
    return v ? existe(cual === "gancho" ? v.salida : v.miniatura) : null;
  }
  if (cual === "video") return r.estado === "listo" ? existe(r.salida) : null;
  if (cual === "vista") return existe(r.vista);
  if (cual === "imagen") return json(r.imagenes, []).includes(n) ? existe(n) : null;
  if (cual === "cara" || cual === "cara_chica") {
    const c = (json(r.portada, {}).caras || [])[Number(n)];
    return c ? existe(cual === "cara" ? c.f : c.chica || c.f) : null;
  }
  if (cual === "portada_vertical") return existe(json(r.portada, {}).vertical);
  if (cual === "portada_feed") return existe(json(r.portada, {}).feed_archivo);
  return existe(r.miniatura);
}

/** Para DELTA en el chat. */
export function resumen({ cliente, limite = 5 } = {}) {
  return listar({ cliente, limite }).map((r) => ({
    id: r.id, cliente: r.cliente, titulo: r.titulo, estado: r.estado, estilo: r.estilo_nombre, error: r.error,
    duracion_original: r.duracion_original, duracion_final: r.duracion_final, tomas_quitadas: r.plan?.tomas_quitadas, gancho: r.plan?.gancho_pantalla,
    cambios_sin_armar: r.pendiente,
    ganchos_de_prueba: r.ganchos ? { estado: r.ganchos.estado, versiones: r.ganchos.versiones.map((v) => ({ nombre: v.nombre, texto: v.texto })) } : null,
  }));
}

let hayFfmpeg = null;
export const estado = () => {
  if (hayFfmpeg === null) { try { hayFfmpeg = spawnSync(FFMPEG(), ["-version"], { timeout: 5000 }).status === 0; } catch { hayFfmpeg = false; } }
  return {
    ffmpeg: Boolean(renderFalso) || hayFfmpeg,
    oido: Boolean(transcribirFalso) || voz.estadoVoz().oido,
    claude: Boolean(process.env.ANTHROPIC_API_KEY || claudeFalso),
    estilos: ESTILOS,
    velocidades: VELOCIDADES,
    color_defecto: COLOR_DEFECTO,
    max_duracion: MAX_DURACION,
    max_subida_mb: video.MAX_SUBIDA / 1048576,
    max_imagen_mb: MAX_IMAGEN_MB,
    dias_original: DIAS_ORIGINAL,
  };
};

/** Al arrancar: lo que se quedó a medias vuelve a la fila (si aún está el original). */
export function iniciarEditor() {
  referencias.iniciarReferencias();
  for (const r of db.prepare("SELECT id, original, edicion FROM reels_editados WHERE estado IN ('en_fila','oyendo','decidiendo','armando')").all()) {
    if (existe(r.original)) procesar(r.id, { rehacer: Boolean(r.edicion) });
    else fallar(r.id, "Se reinició DELTA mientras editaba este reel. Súbelo de nuevo.");
  }
  for (const r of db.prepare("SELECT id, ganchos FROM reels_editados WHERE ganchos LIKE '%\"haciendo\"%'").all()) {
    borrarVersiones(json(r.ganchos, null));
    poner(r.id, { ganchos: JSON.stringify({ estado: "error", error: "Se reinició DELTA mientras armaba los ganchos. Toca “Crear 3 ganchos” otra vez.", versiones: [] }) });
  }
  for (const r of db.prepare("SELECT id, portada FROM reels_editados WHERE portada LIKE '%\"buscando\"%'").all()) {
    const p = json(r.portada, {});
    poner(r.id, { portada: JSON.stringify({ ...p, estado: "error", error: "Se reinició DELTA mientras buscaba tus mejores caras. Toca «Buscar mis caras» otra vez." }) });
  }
  try { podar(); } catch (e) { console.error("[editor] podar", e.message); }
  setInterval(() => { try { podar(); } catch {} }, 6 * 3600e3).unref();
}
