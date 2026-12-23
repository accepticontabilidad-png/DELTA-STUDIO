// "Que se vea como": de dónde saca el Editor de reels su forma de editar.
//  - Estilos de la casa: listos para usar (títulos grandes, subtítulos que se iluminan, solo cortes…).
//  - Reels de ejemplo: el dueño sube un reel que le gusta (de otra cuenta o suyo) y DELTA lo estudia:
//    mide cada cuánto cambia la imagen (el ritmo de los cortes) y Claude ve unos cuadros para saber
//    cómo van los textos, si hay subtítulos, acercamientos o tomas encima, y el color de acento.
//    Del reel de ejemplo solo se guarda la ficha y una miniatura: el video se borra al terminar.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import Anthropic from "@anthropic-ai/sdk";
import { db, DATA_DIR } from "./db.js";
import * as agencia from "./agencia.js";
import * as video from "./video.js";

db.exec(`
CREATE TABLE IF NOT EXISTS editor_referencias (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cliente_id INTEGER REFERENCES clientes(id),   -- NULL = sirve para todos los clientes
  nombre TEXT NOT NULL,
  estado TEXT NOT NULL,                         -- viendo | lista | error
  datos TEXT,                                   -- JSON: la ficha del estilo
  miniatura TEXT,
  error TEXT,
  creado TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
`);

const CARPETA = path.join(DATA_DIR, "reels");
fs.mkdirSync(CARPETA, { recursive: true });
const NOMBRE_OK = /^[a-f0-9]{24}\.jpg$/;
const MODELO = () => process.env.DELTA_MODELO_EDITOR || process.env.DELTA_MODELO_VIRALES || "claude-sonnet-5-5";
const FFMPEG = () => process.env.FFMPEG_PATH || "ffmpeg";
const MAX_REFERENCIAS = 40;

const json = (t, d) => { try { return JSON.parse(t) ?? d; } catch { return d; } };
const texto = (x, max) => String(x ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const fila = (id) => db.prepare("SELECT * FROM editor_referencias WHERE id = ?").get(Number(id));

// Para pruebas
let claudeFalso = null, analizarFalso = null;
export const _dePrueba = ({ claude, analizar } = {}) => { claudeFalso = claude || null; analizarFalso = analizar || null; };

export const SUBTITULOS = ["ninguno", "clasico", "resaltado", "caja", "minimal", "elegante"];
const FRECUENCIA = ["seguido", "a_veces", "nunca"];

/** Los estilos listos para usar. */
export const DE_LA_CASA = {
  titulos: {
    nombre: "Títulos grandes",
    detalle: "Las frases clave en letras enormes arriba, con acercamientos y tus tomas encima. Como los reels de creadoras.",
    datos: { textos: "cada_idea", posicion: "arriba", subtitulos: "ninguno", mayusculas: false, acercamientos: "seguido", encimas: "a_veces", ritmo_seg: 2.5 },
  },
  completo: {
    nombre: "Títulos + subtítulos",
    detalle: "Títulos grandes en cada idea y subtítulos finitos abajo. El más completo.",
    datos: { textos: "cada_idea", posicion: "arriba", subtitulos: "minimal", mayusculas: false, acercamientos: "seguido", encimas: "seguido", ritmo_seg: 2.5 },
  },
  resaltado: {
    nombre: "Subtítulos que se iluminan",
    detalle: "Cada palabra se pinta del color de la marca cuando se dice, con el gancho arriba al inicio.",
    datos: { textos: "inicio", posicion: "arriba", subtitulos: "resaltado", mayusculas: false, acercamientos: "a_veces", encimas: "a_veces", ritmo_seg: 3.5 },
  },
  clasico: {
    nombre: "Subtítulos grandes",
    detalle: "Letras blancas gruesas, 3 palabras a la vez. El estilo de siempre.",
    datos: { textos: "inicio", posicion: "arriba", subtitulos: "clasico", mayusculas: true, acercamientos: "a_veces", encimas: "nunca", ritmo_seg: 4 },
  },
  limpio: {
    nombre: "Solo cortes",
    detalle: "Quita tomas malas y silencios, sin textos (para terminarlo en otra app).",
    datos: { textos: "nunca", posicion: "arriba", subtitulos: "ninguno", mayusculas: false, acercamientos: "nunca", encimas: "nunca", ritmo_seg: 6 },
  },
};

/** Deja la ficha de un estilo con valores que el editor entiende. */
export function limpiarDatos(d = {}) {
  const color = /^#[0-9a-f]{6}$/i.test(String(d.color || "")) ? String(d.color).toUpperCase() : null;
  const ritmo = Number(d.ritmo_seg);
  return {
    textos: ["cada_idea", "inicio", "nunca"].includes(d.textos) ? d.textos : "inicio",
    posicion: ["arriba", "centro", "abajo"].includes(d.posicion) ? d.posicion : "arriba",
    subtitulos: SUBTITULOS.includes(d.subtitulos) ? d.subtitulos : "ninguno",
    mayusculas: Boolean(d.mayusculas),
    acercamientos: FRECUENCIA.includes(d.acercamientos) ? d.acercamientos : "a_veces",
    encimas: FRECUENCIA.includes(d.encimas) ? d.encimas : "a_veces",
    ritmo_seg: Number.isFinite(ritmo) && ritmo > 0 ? Math.round(Math.min(15, Math.max(0.5, ritmo)) * 10) / 10 : 3,
    cortes_10s: Number.isFinite(Number(d.cortes_10s)) ? Math.round(Number(d.cortes_10s) * 10) / 10 : null,
    color,
    descripcion: texto(d.descripcion, 400) || null,
    consejos: texto(d.consejos, 500) || null,
  };
}

function leer(r) {
  if (!r) return null;
  return {
    clave: `ref:${r.id}`,
    id: r.id,
    cliente_id: r.cliente_id,
    nombre: r.nombre,
    estado: r.estado,
    error: r.error,
    detalle: json(r.datos, null)?.descripcion || (r.estado === "viendo" ? "DELTA está estudiando este reel…" : ""),
    datos: r.estado === "lista" ? limpiarDatos(json(r.datos, {})) : null,
    miniatura_url: r.miniatura ? `/api/editor/referencias/${r.id}/miniatura` : null,
    creado: r.creado,
  };
}

/** Un estilo por su clave: "casa:titulos" o "ref:12". Si no existe, el de la casa por defecto. */
export function referencia(clave) {
  const [tipo, v] = String(clave || "").split(":");
  if (tipo === "ref") {
    const r = leer(fila(v));
    if (r?.datos) return { clave: r.clave, nombre: r.nombre, detalle: r.detalle, datos: r.datos };
  }
  const k = tipo === "casa" && DE_LA_CASA[v] ? v : DE_LA_CASA[tipo] ? tipo : "titulos";
  return { clave: `casa:${k}`, nombre: DE_LA_CASA[k].nombre, detalle: DE_LA_CASA[k].detalle, datos: limpiarDatos(DE_LA_CASA[k].datos) };
}

export function listar({ cliente } = {}) {
  const c = cliente ? agencia.obtenerCliente(cliente) : null;
  const filas = c
    ? db.prepare("SELECT * FROM editor_referencias WHERE cliente_id IS NULL OR cliente_id = ? ORDER BY id DESC").all(c.id)
    : db.prepare("SELECT * FROM editor_referencias ORDER BY id DESC").all();
  return {
    casa: Object.entries(DE_LA_CASA).map(([k, e]) => ({ clave: `casa:${k}`, nombre: e.nombre, detalle: e.detalle, datos: limpiarDatos(e.datos) })),
    tuyos: filas.map(leer),
  };
}

// ---------------------------------------------------------------------
//  Estudiar un reel de ejemplo
// ---------------------------------------------------------------------
function correr(args, espera = 5 * 60e3) {
  return new Promise((ok, mal) => {
    const p = spawn(FFMPEG(), ["-hide_banner", "-nostdin", "-y", ...args], { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    const reloj = setTimeout(() => p.kill("SIGKILL"), espera);
    p.stderr.on("data", (d) => { err += d; if (err.length > 400000) err = err.slice(-200000); });
    p.on("error", (e) => { clearTimeout(reloj); mal(e); });
    p.on("close", (codigo) => { clearTimeout(reloj); ok({ codigo, avisos: err }); });
  });
}

/** Los segundos donde cambia la imagen de golpe (cortes). */
export function cortesDe(avisos) {
  const out = [];
  for (const m of String(avisos).matchAll(/pts_time:\s*([\d.]+)/g)) {
    const t = Number(m[1]);
    if (Number.isFinite(t) && (!out.length || t - out.at(-1) > 0.25)) out.push(t);
  }
  return out;
}

/** El ritmo: cada cuántos segundos cambia la imagen en promedio. */
export function ritmoDe(cortes, duracion) {
  const d = Number(duracion) || 0;
  if (!d) return { ritmo_seg: 3, cortes_10s: null };
  const n = cortes.filter((t) => t > 0.2 && t < d - 0.2).length;
  return { ritmo_seg: d / (n + 1), cortes_10s: (n / d) * 10 };
}

const ESQUEMA = {
  type: "object",
  properties: {
    nombre: { type: "string", description: "Nombre corto para este estilo (máx. 30 caracteres), ej. «Títulos rosas» o «Subtítulos amarillos»." },
    descripcion: { type: "string", description: "En 1 o 2 frases sencillas, cómo está editado: textos, subtítulos, movimiento, tomas encima." },
    textos: { type: "string", enum: ["cada_idea", "inicio", "nunca"], description: "Textos grandes en pantalla (no subtítulos): en cada idea, solo al inicio (gancho) o nunca." },
    posicion: { type: "string", enum: ["arriba", "centro", "abajo"], description: "Dónde van esos textos grandes." },
    subtitulos: { type: "string", enum: SUBTITULOS, description: "Subtítulos de lo que se dice: ninguno; clasico (blancos gruesos); resaltado (la palabra que se dice cambia de color); caja (dentro de una caja de color); minimal (finos y chicos); elegante (con serifa)." },
    mayusculas: { type: "boolean", description: "Si los textos van en MAYÚSCULAS." },
    color: { type: "string", description: "Color de acento de los textos en hexadecimal, ej. #FFD84D." },
    acercamientos: { type: "string", enum: FRECUENCIA, description: "Si la cámara se acerca y se aleja de la cara para dar ritmo." },
    encimas: { type: "string", enum: FRECUENCIA, description: "Si aparecen imágenes, capturas o tomas de apoyo encima de la persona." },
    consejos: { type: "string", description: "Qué hace que este estilo funcione, en una frase." },
  },
  required: ["nombre", "descripcion", "textos", "posicion", "subtitulos", "mayusculas", "color", "acercamientos", "encimas", "consejos"],
  additionalProperties: false,
};

let claude = null;
async function verConClaude(cuadros, medido) {
  if (claudeFalso) return claudeFalso({ cuadros, medido });
  claude ||= new Anthropic();
  const r = await claude.messages.create({
    model: MODELO(),
    max_tokens: 1500,
    system: "Eres editora de video de reels. Te paso cuadros de un reel en orden. Describe su forma de edición para poder copiarla en otro video: textos en pantalla, subtítulos, color, movimiento de cámara y lo que aparece encima. Escribe en español de México, sencillo.",
    tools: [{ name: "describir_estilo", description: "Entrega la ficha del estilo de edición", input_schema: ESQUEMA }],
    tool_choice: { type: "auto" },
    messages: [{
      role: "user",
      content: [
        ...cuadros.map((c) => ({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: c.replace(/^data:image\/\w+;base64,/, "") } })),
        { type: "text", text: `El reel dura ${Math.round(medido.duracion)} s y la imagen cambia de golpe ${medido.cortes} veces (un corte cada ${medido.ritmo_seg.toFixed(1)} s). Entrega la ficha solo llamando a la herramienta describir_estilo.` },
      ],
    }],
  });
  const b = r.content.find((x) => x.type === "tool_use");
  if (!b) throw new Error("Claude no describió el estilo.");
  return b.input;
}

async function estudiar(id, archivo) {
  try {
    let datos, miniatura = null;
    if (analizarFalso) {
      datos = await analizarFalso(archivo);
    } else {
      const escena = await correr(["-i", archivo, "-an", "-vf", "scale=320:-2,select='gt(scene,0.32)',showinfo", "-f", "null", "-"]);
      const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(escena.avisos);
      const duracion = m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : 0;
      if (!duracion) throw new Error("No pude abrir ese video.");
      const cortes = cortesDe(escena.avisos);
      const medido = { duracion, cortes: cortes.length, ...ritmoDe(cortes, duracion) };
      const { cuadros } = await video.abrirVideo(archivo, { audio: false, max_cuadros: 6 });
      if (cuadros[1] || cuadros[0]) {
        miniatura = `${crypto.randomBytes(12).toString("hex")}.jpg`;
        fs.writeFileSync(path.join(CARPETA, miniatura), Buffer.from((cuadros[1] || cuadros[0]).split(",")[1], "base64"));
      }
      let visto = {};
      if (process.env.ANTHROPIC_API_KEY || claudeFalso) {
        try { visto = await verConClaude(cuadros, medido); } catch (e) { console.error("[referencias] claude", e.message); }
      }
      datos = { ...visto, ritmo_seg: medido.ritmo_seg, cortes_10s: medido.cortes_10s };
      if (!visto.descripcion) {
        datos.descripcion = `Corta cada ${medido.ritmo_seg.toFixed(1)} s. (Sin Claude no pude ver cómo van los textos.)`;
        datos.acercamientos = medido.ritmo_seg < 3 ? "seguido" : "a_veces";
      }
    }
    const limpio = limpiarDatos(datos);
    const r = fila(id);
    const nombre = r?.nombre && r.nombre !== "Reel de ejemplo" ? r.nombre : texto(datos.nombre, 40) || "Reel de ejemplo";
    db.prepare("UPDATE editor_referencias SET estado = 'lista', datos = ?, miniatura = ?, nombre = ?, error = NULL WHERE id = ?").run(JSON.stringify(limpio), miniatura, nombre, id);
  } catch (e) {
    console.error("[referencias]", id, e.message);
    db.prepare("UPDATE editor_referencias SET estado = 'error', error = ? WHERE id = ?").run(texto(e.message || "No pude estudiar ese reel.", 300), id);
  } finally {
    fs.rmSync(archivo, { force: true });
  }
}

/** Recibe el reel de ejemplo (ruta temporal), lo estudia en segundo plano y luego lo borra. */
export function subir({ archivo, cliente, nombre } = {}) {
  const c = cliente ? agencia.clienteRequerido(cliente) : null;
  const tmp = path.join(CARPETA, `tmp-ref-${crypto.randomBytes(6).toString("hex")}`);
  try { fs.renameSync(archivo, tmp); } catch { fs.copyFileSync(archivo, tmp); fs.rmSync(archivo, { force: true }); }
  const r = db.prepare("INSERT INTO editor_referencias (cliente_id, nombre, estado) VALUES (?, ?, 'viendo')").run(c?.id ?? null, texto(nombre, 40) || "Reel de ejemplo");
  const id = Number(r.lastInsertRowid);
  const tarea = estudiar(id, tmp);
  // Se guardan los últimos MAX_REFERENCIAS
  for (const v of db.prepare("SELECT id FROM editor_referencias ORDER BY id DESC LIMIT -1 OFFSET ?").all(MAX_REFERENCIAS)) { try { borrar(v.id); } catch {} }
  return { ...leer(fila(id)), _tarea: tarea };
}

export function renombrar(id, nombre) {
  const r = fila(id);
  if (!r) throw new Error("Ese estilo ya no está");
  const n = texto(nombre, 40);
  if (!n) throw new Error("Ponle un nombre");
  db.prepare("UPDATE editor_referencias SET nombre = ? WHERE id = ?").run(n, r.id);
  return leer(fila(r.id));
}

export function borrar(id) {
  const r = fila(id);
  if (!r) throw new Error("Ese estilo ya no está");
  if (r.miniatura && NOMBRE_OK.test(r.miniatura)) fs.rmSync(path.join(CARPETA, r.miniatura), { force: true });
  db.prepare("DELETE FROM editor_referencias WHERE id = ?").run(r.id);
  return { ok: true };
}

export function miniatura(id) {
  const r = fila(id);
  if (!r?.miniatura || !NOMBRE_OK.test(r.miniatura)) return null;
  const p = path.join(CARPETA, r.miniatura);
  return fs.existsSync(p) ? p : null;
}

/** Al arrancar: lo que se quedó "viendo" ya no va a terminar. */
export function iniciarReferencias() {
  db.prepare("UPDATE editor_referencias SET estado = 'error', error = 'Se reinició DELTA mientras estudiaba este reel. Súbelo otra vez.' WHERE estado = 'viendo'").run();
  for (const f of fs.readdirSync(CARPETA)) if (f.startsWith("tmp-ref-")) fs.rmSync(path.join(CARPETA, f), { force: true });
}
