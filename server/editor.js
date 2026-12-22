// Editor de reels: el dueño sube el clip crudo (grabado con el celular, con tomas malas y silencios),
// elige el cliente y un estilo, y DELTA lo deja listo para publicar:
//  1) Saca el audio y lo transcribe con el momento exacto de cada palabra (ElevenLabs).
//  2) Claude lee lo que se dijo, frase por frase, y decide qué tomas quitar: las que se repitieron
//     (se queda con la última buena), las que se trabaron, los "corta", "otra vez" y los silencios.
//     También propone el texto del gancho que va arriba y las palabras que conviene resaltar.
//  3) ffmpeg corta, lo pone en vertical 1080×1920 y quema los subtítulos con el estilo elegido.
// El original se guarda unos días para poder rehacerlo con otro estilo sin volver a gastar en Claude.
// Nada se publica: el reel queda para verlo, descargarlo o mandarlo a Contenido.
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
import { crearContenido } from "./contenido.js";
import { textoFicha } from "./estudio-reels.js";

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

// Versiones de gancho (parte 2 del Estudio de reels): JSON { estado, error, versiones: [{ nombre, texto, abre_con, por_que, salida, miniatura }] }
try { db.exec("ALTER TABLE reels_editados ADD COLUMN ganchos TEXT"); } catch { /* ya existe */ }

const CARPETA = path.join(DATA_DIR, "reels");
fs.mkdirSync(CARPETA, { recursive: true, mode: 0o700 });
const NOMBRE_OK = /^[a-f0-9]{24}\.(orig|mp4|jpg)$/;

export const MAX_DURACION = 180;           // segundos del clip crudo
export const DIAS_ORIGINAL = 7;            // días que se guarda el clip crudo para rehacerlo
const MAX_REELS = 60;                      // reels terminados que se guardan (los más viejos se borran)
const FPS = 30;
const ANCHO = 1080, ALTO = 1920;
const ESPERA_FFMPEG = 15 * 60e3;
const MODELO = () => process.env.DELTA_MODELO_EDITOR || process.env.DELTA_MODELO_VIRALES || "claude-sonnet-5-5";
const FFMPEG = () => process.env.FFMPEG_PATH || "ffmpeg";

// Estilos de edición. Todos en vertical 1080×1920; cambian los subtítulos y el texto del gancho.
export const ESTILOS = {
  clasico: { nombre: "Subtítulos grandes", detalle: "Letras blancas gruesas con borde, 3 palabras a la vez. El estilo de siempre de los reels.", subtitulos: true },
  resaltado: { nombre: "Palabra que se ilumina", detalle: "Cada palabra se pinta del color de la marca justo cuando se dice. Ideal para hablar a cámara.", subtitulos: true },
  caja: { nombre: "Caja de color", detalle: "Las palabras van dentro de una caja del color de la marca. Muy legible sobre fondos movidos.", subtitulos: true },
  minimal: { nombre: "Minimalista", detalle: "Letras finas y chicas en minúsculas, más abajo. Para un look limpio y elegante.", subtitulos: true },
  elegante: { nombre: "Elegante", detalle: "Letra con serifa, en cursiva y color crema. Para marcas premium o médicas.", subtitulos: true },
  solo_cortes: { nombre: "Solo cortes", detalle: "Quita tomas malas y silencios, sin subtítulos (para editarlo después en otra app).", subtitulos: false },
};
const COLOR_DEFECTO = "#FFD84D";

// Para pruebas: transcripción, Claude y ffmpeg de mentira.
let transcribirFalso = null, claudeFalso = null, renderFalso = null;
export const _dePrueba = ({ transcribir, claude: cl, render } = {}) => { transcribirFalso = transcribir || null; claudeFalso = cl || null; renderFalso = render || null; };

const json = (t, d) => { try { return JSON.parse(t) ?? d; } catch { return d; } };
const texto = (x, max) => String(x ?? "").replace(/\r/g, "").replace(/\s+/g, " ").trim().slice(0, max);
const ahora = () => new Date().toISOString();
const nombreNuevo = (ext) => `${crypto.randomBytes(12).toString("hex")}.${ext}`;
const ruta = (f) => (f && NOMBRE_OK.test(f) ? path.join(CARPETA, f) : null);
const existe = (f) => { const p = ruta(f); return p && fs.existsSync(p) ? p : null; };
const fila = (id) => db.prepare("SELECT * FROM reels_editados WHERE id = ?").get(Number(id));
const sinAcentos = (s) => String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");

export function colorValido(c) {
  const s = String(c || "").trim();
  return /^#[0-9a-f]{6}$/i.test(s) ? s.toUpperCase() : COLOR_DEFECTO;
}
export function estiloValido(e) {
  return ESTILOS[e] ? e : "clasico";
}

// =====================================================================
//  Frases y cortes
// =====================================================================

/**
 * Junta las palabras en frases (se corta donde hay una pausa o termina una oración).
 * Cada frase es una "toma" que Claude puede dejar o quitar.
 */
export function frases(palabras, { pausa = 0.55, maxPalabras = 24 } = {}) {
  const out = [];
  let actual = null;
  for (const w of palabras) {
    const nueva = !actual
      || w.inicio - actual.fin > pausa
      || actual.palabras.length >= maxPalabras
      || (/[.!?…]$/.test(actual.palabras.at(-1).t) && actual.palabras.length >= 3);
    if (nueva) { actual = { i: out.length, inicio: w.inicio, fin: w.fin, palabras: [] }; out.push(actual); }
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
 * Los tramos del clip original que se quedan, ya pegados en el reel.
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
//  Subtítulos (ASS) con el estilo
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

/** El archivo .ass con los subtítulos y el gancho, según el estilo. */
export function armarAss({ estilo, color, palabras, gancho_texto, resaltar = [], duracion }) {
  const e = estiloValido(estilo);
  const acento = colorAss(color);
  const blanco = "&H00FFFFFF", negro = "&H00000000", sombra = "&H80000000";
  const est = {
    clasico: `Style: Sub,Noto Sans,82,${blanco},${blanco},${negro},${sombra},-1,0,0,0,100,100,0,0,1,6,2,2,90,90,520,1`,
    resaltado: `Style: Sub,Noto Sans,84,${blanco},${blanco},${negro},${sombra},-1,0,0,0,100,100,0,0,1,6,2,2,90,90,520,1`,
    caja: `Style: Sub,Noto Sans,74,&H00141414,&H00141414,${acento},${negro},-1,0,0,0,100,100,0,0,3,18,0,2,90,90,520,1`,
    minimal: `Style: Sub,Noto Sans,58,${blanco},${blanco},${negro},&H64000000,0,0,0,0,100,100,1,0,1,0,3,2,120,120,330,1`,
    elegante: `Style: Sub,Noto Serif,74,&H00D9EBF7,&H00D9EBF7,&H00182030,&H80000000,0,-1,0,0,100,100,0,0,1,3,2,2,100,100,480,1`,
    solo_cortes: `Style: Sub,Noto Sans,10,${blanco},${blanco},${negro},${negro},0,0,0,0,100,100,0,0,1,0,0,2,0,0,0,1`,
  }[e];
  const estGancho = `Style: Gancho,Noto Sans,76,&H00141414,&H00141414,${acento},${negro},-1,0,0,0,100,100,0,0,3,22,0,8,110,110,250,1`;
  const lineas = [
    "[Script Info]", "ScriptType: v4.00+", `PlayResX: ${ANCHO}`, `PlayResY: ${ALTO}`, "WrapStyle: 0", "ScaledBorderAndShadow: yes", "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    est, estGancho, "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
  ];
  const clave = new Set((resaltar || []).map(normal).filter(Boolean));
  const esClave = (t) => clave.has(normal(t));
  const pinta = (t, on) => (on ? `{\\c${acento}}${limpioAss(t)}{\\c&HFFFFFF&}` : limpioAss(t));

  if (ESTILOS[e].subtitulos) {
    const cfg = e === "minimal" ? { max: 5, letras: 30 } : e === "caja" ? { max: 3, letras: 18 } : { max: 3, letras: 22 };
    for (const p of pedazos(palabras, cfg)) {
      const txt = (s) => (e === "minimal" ? s.toLowerCase() : e === "clasico" || e === "caja" ? s.toUpperCase() : s);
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
  const g = texto(gancho_texto, 70);
  if (g) {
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

/**
 * El filtro de ffmpeg: deja solo los tramos, lo pone en 1080×1920 y quema los subtítulos.
 * Con avance (un tramo {a, b} del mismo clip, que llega como segunda entrada ya recortada),
 * el reel abre con esa frase y luego sigue normal: así se arman las versiones de gancho.
 */
export function filtro({ lista, ancho, alto, ass, audio = true, avance = null }) {
  const sel = lista.map(({ a, b }) => `between(t,${a.toFixed(4)},${(b - 0.0001).toFixed(4)})`).join("+") || "1";
  const vertical = alto >= ancho * 1.3;
  const encuadre = (x) => (vertical
    ? `scale=${ANCHO}:${ALTO}:force_original_aspect_ratio=increase,crop=${ANCHO}:${ALTO},setsar=1`
    : `split[${x}1][${x}2];[${x}1]scale=${ANCHO}:${ALTO}:force_original_aspect_ratio=increase,crop=${ANCHO}:${ALTO},boxblur=28:2,eq=brightness=-0.08[${x}f];[${x}2]scale=${ANCHO}:-2[${x}p];[${x}f][${x}p]overlay=(W-w)/2:(H-h)/2,setsar=1`);
  const subs = ass ? `subtitles=filename='${ass.replace(/'/g, "")}',` : "";
  // El audio en paquetes de 1/30 s exactos para que cada corte caiga igual que en la imagen
  const audioDe = (entrada, filtroSel) => `[${entrada}:a]aresample=48000,asetpts=PTS-STARTPTS,asetnsamples=n=${48000 / FPS}:p=1,${filtroSel}asetpts=N/SR/TB`;
  const cuerpo = `[0:v]setpts=PTS-STARTPTS,fps=${FPS},select='${sel}',setpts=N/${FPS}/TB,${encuadre("m")}`;
  if (!avance) {
    return `${cuerpo},${subs}format=yuv420p[v]` + (audio ? `;${audioDe(0, `aselect='${sel}',`)}[a]` : "");
  }
  const d = (avance.b - avance.a).toFixed(4);
  const partes = [
    `${cuerpo}[vm]`,
    `[1:v]setpts=PTS-STARTPTS,fps=${FPS},trim=duration=${d},setpts=N/${FPS}/TB,${encuadre("t")}[vt]`,
  ];
  if (audio) {
    partes.push(`${audioDe(0, `aselect='${sel}',`)}[am]`, `${audioDe(1, `atrim=duration=${d},`)}[at]`);
    partes.push(`[vt][at][vm][am]concat=n=2:v=1:a=1[vc][a]`);
  } else {
    partes.push(`[vt][vm]concat=n=2:v=1:a=0[vc]`);
  }
  partes.push(`[vc]${subs}format=yuv420p[v]`);
  return partes.join(";");
}

async function render({ original, lista, ancho, alto, assTexto, audio, salida, miniatura, avance = null }) {
  if (renderFalso) return renderFalso({ original, lista, assTexto, salida, miniatura, avance });
  const base = path.join(CARPETA, `tmp-${crypto.randomBytes(6).toString("hex")}`);
  const ass = assTexto ? `${base}.ass` : null;
  const script = `${base}.filtro`;
  try {
    if (ass) fs.writeFileSync(ass, assTexto, { mode: 0o600 });
    fs.writeFileSync(script, filtro({ lista, ancho, alto, ass, audio, avance }), { mode: 0o600 });
    const segunda = avance ? ["-ss", avance.a.toFixed(4), "-t", (avance.b - avance.a + 0.5).toFixed(4), "-i", original] : [];
    const args = ["-i", original, ...segunda, "-filter_complex_script", script, "-map", "[v]", ...(audio ? ["-map", "[a]"] : []),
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

// =====================================================================
//  Claude: qué tomas quitar
// =====================================================================
const ESQUEMA = {
  type: "object",
  properties: {
    quitar: { type: "array", items: { type: "integer" }, description: "Números de las frases que se QUITAN (tomas repetidas, trabadas, órdenes de corte, frases sueltas sin sentido). Puede ir vacío." },
    por_que: { type: "string", description: "En una o dos frases sencillas, qué quitaste y por qué (para el dueño)." },
    gancho_pantalla: { type: "string", description: "Texto corto para poner arriba en los primeros 3 segundos: resume el gancho y da curiosidad (máx. 60 caracteres, sin emojis)." },
    resaltar: { type: "array", items: { type: "string" }, description: "De 3 a 10 palabras sueltas (tal cual se dijeron) que conviene resaltar en color: cifras, la promesa, el problema." },
    titulo: { type: "string", description: "Nombre corto del reel (máx. 70 caracteres)." },
    caption: { type: "string", description: "Texto para la publicación, listo para pegar, con la voz del cliente (máx. 900 caracteres)." },
  },
  required: ["quitar", "por_que", "gancho_pantalla", "resaltar", "titulo", "caption"],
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

let claude = null;
async function decidir({ c, lista, titulo }) {
  if (claudeFalso) return claudeFalso({ c, lista, titulo });
  claude ||= new Anthropic();
  const marca = marcaDe(c);
  const r = await claude.messages.create({
    model: MODELO(),
    max_tokens: 4000,
    system: `Eres la editora de video de una agencia de marketing en México. Recibes la transcripción de un clip crudo grabado con el celular, cortada en frases numeradas con su tiempo. La persona suele repetir frases hasta que le salen bien, trabarse, decir "corta" o "otra vez", o dejar frases a medias. Tu trabajo es decidir qué frases se quitan para que el reel quede fluido, en orden y sin repeticiones.\n\nReglas:\n- Si una idea se dijo varias veces, quédate con la ÚLTIMA versión completa y bien dicha; quita las anteriores.\n- Quita frases trabadas, cortadas a la mitad, órdenes de corte ("corta", "otra vez", "va de nuevo") y comentarios fuera de cámara.\n- NO quites contenido bueno que no se repite: ante la duda, déjalo.\n- No reordenes nada: solo dices qué se quita.\n- El texto del gancho y el caption van en español de México, con la voz del cliente.${marca ? `\n\nGuía de marca del cliente:\n${marca.texto}` : ""}`,
    tools: [{ name: "entregar_edicion", description: "Entrega qué frases quitar y los textos del reel", input_schema: ESQUEMA }],
    // Sonnet 5.5 y Opus 5.5 no aceptan forzar una herramienta: se pide en el mensaje.
    tool_choice: { type: "auto" },
    messages: [{
      role: "user",
      content: `Cliente: ${c?.nombre || "—"}${c?.giro ? ` (${c.giro})` : ""}\n${titulo ? `Tema del reel según el dueño: ${titulo}\n` : ""}\nFrases del clip:\n${lista.map((f) => `[${f.i}] (${f.inicio.toFixed(1)}–${f.fin.toFixed(1)} s) ${f.texto}`).join("\n")}\n\nEntrega tu decisión solo llamando a la herramienta entregar_edicion.`,
    }],
  });
  const b = r.content.find((x) => x.type === "tool_use");
  if (!b) throw new Error("Claude no entregó la edición.");
  return b.input;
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
const poner = (id, campos) => {
  const k = Object.keys(campos);
  db.prepare(`UPDATE reels_editados SET ${k.map((x) => `${x} = ?`).join(", ")} WHERE id = ?`).run(...k.map((x) => campos[x]), id);
};

export function estiloDeCliente(clienteId) {
  const g = json(getAjuste(`editor_estilo:${clienteId}`), null);
  return { estilo: estiloValido(g?.estilo), color: colorValido(g?.color), gancho: g?.gancho !== false };
}

/** Recibe el clip ya guardado en disco (ruta temporal) y arranca. Regresa enseguida. */
export async function crear({ archivo, cliente: cl, estilo, color, gancho = true, titulo } = {}) {
  let mover = archivo;
  try {
    const c = agencia.clienteRequerido(cl);
    const info = renderFalso ? { duracion: 20, ancho: 1080, alto: 1920, video: true, audio: true } : await infoClip(archivo);
    if (!info.video) throw new Error("No encontré imagen en ese archivo. ¿Seguro que es un video?");
    if (!info.audio) throw new Error("Ese video no tiene sonido. El editor necesita oír lo que se dice para cortar las tomas malas.");
    if (info.duracion > MAX_DURACION) throw new Error(`El clip dura ${Math.round(info.duracion)} segundos. Por ahora el editor acepta hasta ${MAX_DURACION / 60} minutos: córtalo en partes.`);
    if (!voz.estadoVoz().oido && !transcribirFalso) throw new Error("Falta la llave de ElevenLabs en Railway (ELEVENLABS_API_KEY) para que DELTA oiga el video.");
    const e = estiloValido(estilo), col = colorValido(color);
    setAjuste(`editor_estilo:${c.id}`, JSON.stringify({ estilo: e, color: col, gancho: Boolean(gancho) }));
    const original = nombreNuevo("orig");
    try { fs.renameSync(archivo, path.join(CARPETA, original)); }
    catch { fs.copyFileSync(archivo, path.join(CARPETA, original)); fs.rmSync(archivo, { force: true }); } // /tmp y /data pueden ser discos distintos
    mover = null;
    const r = db.prepare("INSERT INTO reels_editados (cliente_id, titulo, estilo, color, gancho, estado, original, ancho, alto, duracion_original) VALUES (?,?,?,?,?, 'en_fila', ?,?,?,?)")
      .run(c.id, texto(titulo, 120) || null, e, col, gancho ? 1 : 0, original, info.ancho, info.alto, info.duracion);
    const id = Number(r.lastInsertRowid);
    procesar(id);
    return obtener(id);
  } finally {
    if (mover) fs.rmSync(mover, { force: true });
  }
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

      // 1) Oír (si ya se oyó, se reutiliza)
      let palabras = json(r.palabras, null);
      if (!palabras) {
        poner(id, { estado: "oyendo", error: null });
        const mp3 = transcribirFalso ? Buffer.alloc(0) : await sacarAudio(original);
        const t = transcribirFalso ? await transcribirFalso(mp3) : await voz.transcribirConTiempos(mp3);
        palabras = t.palabras || [];
        if (!palabras.length) throw new Error("No escuché que se dijera nada en el video. El editor funciona con clips donde alguien habla.");
        poner(id, { palabras: JSON.stringify(palabras) });
      }
      const lista = frases(palabras);

      // 2) Decidir (si ya se decidió y solo se cambia el estilo, se reutiliza)
      let plan = rehacer ? json(r.plan, null) : null;
      if (!plan) {
        poner(id, { estado: "decidiendo" });
        let crudo = null;
        if (process.env.ANTHROPIC_API_KEY || claudeFalso) {
          try { crudo = await decidir({ c, lista, titulo: r.titulo }); } catch (e) { console.error("[editor] claude", e.message); }
        }
        plan = crudo ? limpiarPlan(crudo, lista) : { ...limpiarPlan({}, lista), quitar: tomasMalasSinClaude(lista), por_que: "Quité las tomas repetidas y los silencios (sin Claude, solo por lo que se repitió)." };
        poner(id, { plan: JSON.stringify(plan), titulo: r.titulo || plan.titulo || null });
      }

      // 3) Armar
      poner(id, { estado: "armando" });
      r = fila(id);
      const corte = tramos(lista, plan.quitar, r.duracion_original);
      if (!corte.length) throw new Error("No quedó nada después de cortar. Revisa que el clip tenga a alguien hablando.");
      const duracionFinal = corte.reduce((s, x) => s + (x.b - x.a), 0);
      const enReel = palabrasEnReel(palabras, corte);
      const assTexto = r.estilo === "solo_cortes" && !r.gancho ? null : armarAss({ estilo: r.estilo, color: r.color, palabras: enReel, gancho_texto: r.gancho ? plan.gancho_pantalla : "", resaltar: plan.resaltar, duracion: duracionFinal });
      const salida = nombreNuevo("mp4"), miniatura = nombreNuevo("jpg");
      await render({ original, lista: corte, ancho: r.ancho, alto: r.alto, assTexto, audio: true, salida: path.join(CARPETA, salida), miniatura: path.join(CARPETA, miniatura) });
      for (const f of [r.salida, r.miniatura]) { const p = ruta(f); if (p) fs.rmSync(p, { force: true }); }
      poner(id, { estado: "listo", salida, miniatura: fs.existsSync(path.join(CARPETA, miniatura)) ? miniatura : null, duracion_final: Math.round(duracionFinal * 10) / 10, error: null, terminado: ahora() });
      podar();
    } catch (e) {
      console.error("[editor]", id, e.message);
      fallar(id, e?.status === 401 || /elevenlabs/i.test(e?.message || "") ? e.message : e.message || "Algo salió mal. Intenta de nuevo.");
    } finally {
      enCurso.delete(id);
    }
  });
  return fila_;
}

/** Lo rehace con otro estilo, color o sin gancho. No vuelve a gastar en oír ni en Claude. */
export function rehacer(id, { estilo, color, gancho, gancho_texto } = {}) {
  const r = fila(id);
  if (!r) throw new Error("Ese reel ya no está");
  if (enCurso.has(r.id) || !["listo", "error"].includes(r.estado)) throw new Error("Espera a que DELTA termine este reel.");
  if (!existe(r.original)) throw new Error(`El clip original solo se guarda ${DIAS_ORIGINAL} días y este ya se borró. Súbelo de nuevo para rehacerlo.`);
  const e = estilo ? estiloValido(estilo) : r.estilo;
  const col = color ? colorValido(color) : r.color;
  const g = gancho === undefined ? r.gancho : (gancho ? 1 : 0);
  if (gancho_texto !== undefined && r.plan) {
    const plan = json(r.plan, {});
    plan.gancho_pantalla = texto(gancho_texto, 70);
    poner(r.id, { plan: JSON.stringify(plan) });
  }
  poner(r.id, { estilo: e, color: col, gancho: g, estado: "en_fila", error: null });
  setAjuste(`editor_estilo:${r.cliente_id}`, JSON.stringify({ estilo: e, color: col, gancho: Boolean(g) }));
  procesar(r.id, { rehacer: Boolean(r.plan) });
  return obtener(r.id);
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
  claude ||= new Anthropic();
  const marca = marcaDe(c);
  const r = await claude.messages.create({
    model: MODELO(),
    max_tokens: 3000,
    system: `Eres estratega de contenido de una agencia de marketing en México. Un reel ya está editado. Vas a proponer 3 ganchos de prueba para subirlos como "reels de prueba" de Instagram, que solo ve gente que NO sigue la cuenta, y ver cuál la detiene más.\n\nCada versión puede adelantar al inicio una frase del mismo clip (la más fuerte para ese ángulo: un dato, una pregunta, un resultado, una frase polémica) y lleva un texto arriba distinto. Usa ángulos realmente diferentes entre sí. Al menos 2 de las 3 deben adelantar una frase (abre_con), y que no sea la frase con la que ya empieza el reel. Escribe en español de México con la voz del cliente; nada de promesas médicas que COFEPRIS o Meta puedan observar.${marca ? `\n\nGuía de marca del cliente:\n${marca.texto}` : ""}`,
    tools: [{ name: "entregar_ganchos", description: "Entrega las 3 versiones de gancho", input_schema: ESQUEMA_GANCHOS }],
    tool_choice: { type: "auto" },
    messages: [{
      role: "user",
      content: `Cliente: ${c?.nombre || "—"}\n${titulo ? `Tema del reel: ${titulo}\n` : ""}Gancho actual (texto arriba): ${actual || "(ninguno)"}\n\nFrases del reel, en orden (la primera es con la que abre hoy):\n${quedan.map((f) => `[${f.i}] (${(f.fin - f.inicio).toFixed(1)} s) ${f.texto}`).join("\n")}\n\nEntrega tu respuesta solo llamando a la herramienta entregar_ganchos.`,
    }],
  });
  const b = r.content.find((x) => x.type === "tool_use");
  if (!b) throw new Error("Claude no entregó los ganchos.");
  return b.input;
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
      const lista = frases(palabras);
      const fuera = new Set(plan.quitar || []);
      const quedan = lista.filter((f) => !fuera.has(f.i));
      const c = agencia.obtenerCliente(r.cliente_id);
      let crudo = null;
      if (process.env.ANTHROPIC_API_KEY || claudeFalso) {
        try { crudo = await pedirGanchos({ c, quedan, actual: plan.gancho_pantalla, titulo: r.titulo }); } catch (e) { console.error("[editor] ganchos claude", e.message); }
      }
      let versiones = limpiarGanchos(crudo || { versiones: ganchosSinClaude(quedan) }, quedan);
      if (versiones.length < 3) versiones = [...versiones, ...limpiarGanchos({ versiones: ganchosSinClaude(quedan) }, quedan)].slice(0, 3);
      const corte = tramos(lista, plan.quitar || [], r.duracion_original);
      const hechas = [];
      for (const v of versiones) {
        const f = v.abre_con !== null ? lista.find((x) => x.i === v.abre_con) : null;
        const avance = f ? { a: aCuadro(Math.max(0, f.inicio - 0.06)), b: aCuadro(Math.min(r.duracion_original || f.fin + 0.15, f.fin + 0.15)) } : null;
        const enReel = palabrasEnReel(palabras, avance ? [avance, ...corte] : corte);
        const duracion = corte.reduce((s2, x) => s2 + (x.b - x.a), 0) + (avance ? avance.b - avance.a : 0);
        const assTexto = armarAss({ estilo: r.estilo, color: r.color, palabras: enReel, gancho_texto: v.texto, resaltar: plan.resaltar, duracion });
        const salida = nombreNuevo("mp4"), miniatura = nombreNuevo("jpg");
        await render({ original, lista: corte, ancho: r.ancho, alto: r.alto, assTexto, audio: true, salida: path.join(CARPETA, salida), miniatura: path.join(CARPETA, miniatura), avance });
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
  procesar(r.id, { rehacer: Boolean(r.plan) });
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
    notas: [`Editado en el Editor de reels (${ESTILOS[r.estilo]?.nombre || r.estilo}, ${r.duracion_final} s).`, r.plan?.gancho_pantalla ? `Gancho: ${r.plan.gancho_pantalla}` : "", r.plan?.caption || ""].filter(Boolean).join("\n").slice(0, 1000),
  });
  poner(r.id, { contenido_id: pieza.id });
  return obtener(r.id);
}

export function borrar(id) {
  const r = fila(id);
  if (!r) throw new Error("Ese reel ya no está");
  if (enCurso.has(r.id) || enCurso.has(`g${r.id}`)) throw new Error("Espera a que DELTA termine este reel para borrarlo.");
  borrarVersiones(json(r.ganchos, null));
  for (const f of [r.original, r.salida, r.miniatura]) { const p = ruta(f); if (p) fs.rmSync(p, { force: true }); }
  db.prepare("DELETE FROM reels_editados WHERE id = ?").run(r.id);
  return { ok: true };
}

/** Borra los clips crudos viejos y los reels de más. */
export function podar() {
  const limite = new Date(Date.now() - DIAS_ORIGINAL * 864e5).toISOString();
  for (const r of db.prepare("SELECT id, original FROM reels_editados WHERE original IS NOT NULL AND creado < ? AND estado IN ('listo','error')").all(limite)) {
    const p = ruta(r.original);
    if (p) fs.rmSync(p, { force: true });
    poner(r.id, { original: null });
  }
  const viejos = db.prepare("SELECT id FROM reels_editados WHERE estado IN ('listo','error') ORDER BY id DESC LIMIT -1 OFFSET ?").all(MAX_REELS);
  for (const v of viejos) { try { borrar(v.id); } catch {} }
  // Restos de algo que se cortó a medias
  for (const f of fs.readdirSync(CARPETA)) {
    if (f.startsWith("tmp-")) { try { if (Date.now() - fs.statSync(path.join(CARPETA, f)).mtimeMs > 3600e3) fs.rmSync(path.join(CARPETA, f), { force: true }); } catch {} }
  }
}

// =====================================================================
//  Lectura
// =====================================================================
function leer(r) {
  if (!r) return null;
  const c = agencia.obtenerCliente(r.cliente_id);
  const plan = json(r.plan, null);
  return {
    id: r.id,
    cliente_id: r.cliente_id,
    cliente: c?.nombre || null,
    titulo: r.titulo,
    estilo: r.estilo,
    estilo_nombre: ESTILOS[r.estilo]?.nombre || r.estilo,
    color: r.color,
    gancho: Boolean(r.gancho),
    estado: r.estado,
    duracion_original: r.duracion_original ? Math.round(r.duracion_original * 10) / 10 : null,
    duracion_final: r.duracion_final,
    plan: plan ? { por_que: plan.por_que, gancho_pantalla: plan.gancho_pantalla, caption: plan.caption, tomas_quitadas: plan.quitar?.length || 0 } : null,
    tiene_original: Boolean(existe(r.original)),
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
    video_url: r.estado === "listo" && r.salida ? `/api/editor/${r.id}/video` : null,
    miniatura_url: r.miniatura ? `/api/editor/${r.id}/miniatura` : null,
  };
}

export const obtener = (id) => leer(fila(id));

export function listar({ cliente, limite = 40 } = {}) {
  const c = cliente ? agencia.clienteRequerido(cliente) : null;
  const max = Math.max(1, Math.min(100, Number(limite) || 40));
  const filas = c
    ? db.prepare("SELECT * FROM reels_editados WHERE cliente_id = ? ORDER BY id DESC LIMIT ?").all(c.id, max)
    : db.prepare("SELECT * FROM reels_editados ORDER BY id DESC LIMIT ?").all(max);
  return filas.map(leer);
}

export function archivo(id, cual, n) {
  const r = fila(id);
  if (!r) return null;
  if (cual === "gancho" || cual === "gancho_miniatura") {
    const v = (json(r.ganchos, {}).versiones || [])[Number(n) - 1];
    return v ? existe(cual === "gancho" ? v.salida : v.miniatura) : null;
  }
  if (cual === "video") return r.estado === "listo" ? existe(r.salida) : null;
  return existe(r.miniatura);
}

/** Para DELTA en el chat. */
export function resumen({ cliente, limite = 5 } = {}) {
  return listar({ cliente, limite }).map((r) => ({
    id: r.id, cliente: r.cliente, titulo: r.titulo, estado: r.estado, estilo: r.estilo_nombre, error: r.error,
    duracion_original: r.duracion_original, duracion_final: r.duracion_final, tomas_quitadas: r.plan?.tomas_quitadas, gancho: r.plan?.gancho_pantalla,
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
    color_defecto: COLOR_DEFECTO,
    max_duracion: MAX_DURACION,
    max_subida_mb: video.MAX_SUBIDA / 1048576,
    dias_original: DIAS_ORIGINAL,
  };
};

/** Al arrancar: lo que se quedó a medias vuelve a la fila (si aún está el original). */
export function iniciarEditor() {
  for (const r of db.prepare("SELECT id, original, plan FROM reels_editados WHERE estado IN ('en_fila','oyendo','decidiendo','armando')").all()) {
    if (existe(r.original)) procesar(r.id, { rehacer: Boolean(r.plan) });
    else fallar(r.id, "Se reinició DELTA mientras editaba este reel. Súbelo de nuevo.");
  }
  for (const r of db.prepare("SELECT id, ganchos FROM reels_editados WHERE ganchos LIKE '%\"haciendo\"%'").all()) {
    borrarVersiones(json(r.ganchos, null));
    poner(r.id, { ganchos: JSON.stringify({ estado: "error", error: "Se reinició DELTA mientras armaba los ganchos. Toca “Crear 3 ganchos” otra vez.", versiones: [] }) });
  }
  try { podar(); } catch (e) { console.error("[editor] podar", e.message); }
  setInterval(() => { try { podar(); } catch {} }, 6 * 3600e3).unref();
}
