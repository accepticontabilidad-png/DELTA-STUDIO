// Analizador de anuncios: el dueño sube la imagen o el video de un anuncio (suyo, de un cliente o de la
// competencia) y DELTA lo califica del 1 al 5 en 5 cosas, dice qué está bien, qué corregir primero y
// le escribe ganchos y un texto mejorado.
//
// Cómo llega el anuncio:
//  - Imagen: el navegador la achica a JPG y la manda.
//  - Video: el navegador saca hasta 6 cuadros (el primero es el segundo 0: lo que se ve al hacer scroll)
//    y, si ElevenLabs está configurado, aparte se transcribe lo que se dice (/analisis/transcribir).
// Nada se publica ni se manda a Meta. Se guarda el resultado y una miniatura para volver a verlo.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import Anthropic from "@anthropic-ai/sdk";
import { db, DATA_DIR } from "./db.js";
import * as agencia from "./agencia.js";
import { loQueFunciono } from "./campanas.js";

db.exec(`
CREATE TABLE IF NOT EXISTS analisis_anuncios (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cliente_id INTEGER REFERENCES clientes(id),
  tipo TEXT NOT NULL,                 -- imagen | video
  nombre TEXT,                        -- nombre del archivo o cómo lo llamó el dueño
  texto_anuncio TEXT,                 -- el copy que acompaña al anuncio (opcional)
  contexto TEXT,                      -- qué vende, a quién, objetivo (opcional)
  transcripcion TEXT,                 -- lo que se dice en el video
  resultado TEXT NOT NULL,            -- JSON con la calificación
  miniatura TEXT,                     -- nombre del JPG en datos/analisis
  creado TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
`);

const CARPETA = path.join(DATA_DIR, "analisis");
fs.mkdirSync(CARPETA, { recursive: true, mode: 0o700 });

export const MAX_CUADROS = 6;
export const MAX_CUERPO = 12 * 1024 * 1024; // lo que manda el navegador (cuadros en base64)
export const MAX_VIDEO = 25 * 1024 * 1024;  // video que se manda a transcribir
const MAX_IMAGEN = 1.5 * 1024 * 1024;

export const DIMENSIONES = {
  gancho: "Gancho",
  mensaje: "Mensaje claro",
  oferta: "Oferta",
  llamada: "Llamada a la acción",
  confianza: "Confianza y reglas",
};
const MODELO = () => process.env.DELTA_MODELO_ANALISIS || process.env.DELTA_MODELO_DEPTOS || "claude-sonnet-5-5";

// Para pruebas: se puede cambiar a Claude por una versión de mentira.
let calificarFalso = null;
export const _dePrueba = ({ calificar } = {}) => { calificarFalso = calificar || null; };

const json = (t, d) => { try { return JSON.parse(t) ?? d; } catch { return d; } };
const texto = (x, max) => String(x ?? "").replace(/\s+\n/g, "\n").trim().slice(0, max);

/** Reconoce la imagen por su contenido. Solo JPG, PNG o WEBP. */
function tipoImagen(buf) {
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf[0] === 0x89 && buf.subarray(1, 4).toString("latin1") === "PNG") return "image/png";
  if (buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return null;
}

function leerCuadros(lista) {
  if (!Array.isArray(lista) || !lista.length) throw new Error("Sube la imagen o el video del anuncio");
  if (lista.length > MAX_CUADROS) throw new Error(`Máximo ${MAX_CUADROS} imágenes por anuncio`);
  return lista.map((x) => {
    const b64 = String(x || "").replace(/^data:[^;]+;base64,/, "");
    const buf = Buffer.from(b64, "base64");
    if (buf.length < 100) throw new Error("Una de las imágenes llegó vacía");
    if (buf.length > MAX_IMAGEN) throw new Error("Una de las imágenes pesa demasiado");
    const mime = tipoImagen(buf);
    if (!mime) throw new Error("Solo puedo leer imágenes JPG, PNG o WEBP");
    return { buf, mime };
  });
}

const ESQUEMA = {
  type: "object",
  properties: {
    veredicto: { type: "string", description: "Una frase sencilla: ¿este anuncio vende o no, y por qué? Máx. 160 caracteres." },
    dimensiones: {
      type: "object",
      description: "Calificación de 1 (muy mal) a 5 (excelente) en cada aspecto, con un comentario corto y concreto (máx. 200 caracteres) que diga lo que se ve en ESTE anuncio.",
      properties: Object.fromEntries(Object.keys(DIMENSIONES).map((k) => [k, {
        type: "object",
        properties: { calificacion: { type: "integer", description: "De 1 a 5" }, comentario: { type: "string" } },
        required: ["calificacion", "comentario"],
        additionalProperties: false,
      }])),
      required: Object.keys(DIMENSIONES),
      additionalProperties: false,
    },
    lo_bueno: { type: "array", items: { type: "string" }, description: "2 o 3 cosas que SÍ funcionan y hay que conservar" },
    corregir: {
      type: "array",
      description: "Lo que hay que cambiar, de lo más importante a lo menos (3 a 5). Cada uno con qué está mal y exactamente cómo arreglarlo.",
      items: {
        type: "object",
        properties: {
          que: { type: "string", description: "Qué está mal, en pocas palabras" },
          como: { type: "string", description: "Cómo arreglarlo, concreto (ej. el texto exacto a poner)" },
          prioridad: { type: "string", enum: ["alta", "media", "baja"] },
        },
        required: ["que", "como", "prioridad"],
        additionalProperties: false,
      },
    },
    ganchos: { type: "array", items: { type: "string" }, description: "3 ganchos nuevos para la primera línea o los primeros 3 segundos, distintos entre sí" },
    texto_mejorado: { type: "string", description: "El texto del anuncio reescrito listo para pegar en Meta: gancho, 2 a 5 líneas y llamada a la acción" },
    publico: { type: "string", description: "A quién le hablaría mejor este anuncio, en una frase" },
    primeros_segundos: { type: "string", description: "Solo video: qué pasa en los primeros 3 segundos y si detiene el scroll. Vacío si es imagen." },
    riesgos: { type: "array", items: { type: "string" }, description: "Lo que Meta o COFEPRIS podrían rechazar (promesas de cura, antes/después, 'el mejor', datos personales…). Vacío si no hay." },
  },
  required: ["veredicto", "dimensiones", "lo_bueno", "corregir", "ganchos", "texto_mejorado", "publico", "primeros_segundos", "riesgos"],
  additionalProperties: false,
};

let claude = null;
async function pedirCalificacion(ctx) {
  if (calificarFalso) return calificarFalso(ctx);
  if (!process.env.ANTHROPIC_API_KEY) throw new Error("Falta la llave de Claude (ANTHROPIC_API_KEY) para que DELTA califique el anuncio.");
  claude ||= new Anthropic();
  const { c, tipo, cuadros, texto_anuncio, contexto, transcripcion, funciono } = ctx;
  const datos = [
    c ? `Cliente: ${c.nombre}${c.industria ? ` (${c.industria})` : ""}. Servicios: ${c.servicios || "—"}` : "No se dijo de qué cliente es (puede ser de la competencia).",
    contexto ? `Lo que dice el dueño (qué vende, a quién, objetivo): ${contexto}` : "",
    texto_anuncio ? `Texto que acompaña al anuncio:\n"""${texto_anuncio}"""` : "No se dio el texto que acompaña al anuncio: califica solo lo que se ve (y lo que se dice, si es video).",
    tipo === "video"
      ? `Es un VIDEO. Te mando ${cuadros.length} cuadros en orden; el primero es el segundo 0 (lo que la gente ve al hacer scroll).${transcripcion ? `\nLo que se dice en el video:\n"""${transcripcion}"""` : "\nNo hay transcripción del audio."}`
      : "Es una IMAGEN (post o historia).",
    funciono?.length ? `Lo que ya le funcionó a este cliente en Meta:\n${funciono.join("\n")}` : "",
  ].filter(Boolean).join("\n\n");
  const r = await claude.messages.create({
    model: MODELO(),
    max_tokens: 16000,
    system: `Eres directora creativa y trafficker senior de DELTA Marketing, una agencia de marketing médico en México (clínicas, doctores, salud y bienestar). Calificas anuncios de Meta (Facebook e Instagram) con ojo de experta: lo que detiene el scroll, lo que se entiende en 3 segundos y lo que hace que la gente escriba.
Cómo calificas (1 a 5, sé exigente: un 5 es raro, un anuncio normal es 3):
- Gancho: ¿detiene el scroll? Imagen o primeros 3 segundos, primera línea del texto.
- Mensaje claro: ¿se entiende qué es y para quién en 3 segundos? Poca letra, una sola idea.
- Oferta: ¿hay una razón concreta para actuar hoy (beneficio, precio, regalo, urgencia)?
- Llamada a la acción: ¿dice exactamente qué hacer (escríbenos por WhatsApp, agenda) y es fácil?
- Confianza y reglas: prueba social, doctor real, ubicación; y que cumpla Meta y COFEPRIS (sin promesas de cura, sin antes/después, sin "el mejor", sin precios inventados).
Reglas: español de México, cálido y directo, sin tecnicismos (di "costo por mensaje", no "CPL"). Habla de lo que de verdad ves en el anuncio. Nunca inventes cifras ni resultados del cliente. Si algo no se alcanza a ver, dilo.`,
    tools: [{ name: "calificar_anuncio", description: "Entrega la calificación del anuncio", input_schema: ESQUEMA }],
    // Sonnet 5.5 y Opus 5.5 no aceptan forzar una herramienta (dan error 400): se pide en el mensaje.
    tool_choice: { type: "auto" },
    messages: [{
      role: "user",
      content: [
        ...cuadros.map((x) => ({ type: "image", source: { type: "base64", media_type: x.mime, data: x.buf.toString("base64") } })),
        { type: "text", text: `${datos}\n\nCalifica este anuncio. Entrega tu respuesta solo llamando a la herramienta calificar_anuncio.` },
      ],
    }],
  });
  const bloque = r.content.find((b) => b.type === "tool_use");
  if (!bloque) throw new Error("DELTA no pudo calificar el anuncio. Intente de nuevo.");
  return bloque.input;
}

const entre = (n, a, b) => Math.max(a, Math.min(b, Math.round(Number(n) || a)));
const lista = (x, max, largo = 400) => (Array.isArray(x) ? x : []).map((s) => texto(s, largo)).filter(Boolean).slice(0, max);

/** Deja la respuesta de Claude limpia y saca la calificación general (promedio de las 5, con un decimal). */
export function limpiarResultado(p, tipo) {
  const dims = Object.entries(DIMENSIONES).map(([clave, nombre]) => {
    const d = p?.dimensiones?.[clave] || {};
    return { clave, nombre, calificacion: entre(d.calificacion, 1, 5), comentario: texto(d.comentario, 300) };
  });
  const calificacion = Math.round((dims.reduce((s, d) => s + d.calificacion, 0) / dims.length) * 10) / 10;
  const PRIO = { alta: 0, media: 1, baja: 2 };
  return {
    calificacion,
    nivel: calificacion >= 4 ? "verde" : calificacion >= 3 ? "amarillo" : "rojo",
    veredicto: texto(p?.veredicto, 240),
    dimensiones: dims,
    lo_bueno: lista(p?.lo_bueno, 4),
    corregir: (Array.isArray(p?.corregir) ? p.corregir : []).slice(0, 6)
      .map((x) => ({ que: texto(x?.que, 200), como: texto(x?.como, 500), prioridad: PRIO[x?.prioridad] !== undefined ? x.prioridad : "media" }))
      .filter((x) => x.que)
      .sort((a, b) => PRIO[a.prioridad] - PRIO[b.prioridad]),
    ganchos: lista(p?.ganchos, 3, 200),
    texto_mejorado: texto(p?.texto_mejorado, 2000),
    publico: texto(p?.publico, 300),
    primeros_segundos: tipo === "video" ? texto(p?.primeros_segundos, 400) : "",
    riesgos: lista(p?.riesgos, 5, 300),
  };
}

function leer(f) {
  if (!f) return null;
  const c = f.cliente_id ? agencia.obtenerCliente(f.cliente_id) : null;
  return {
    id: f.id,
    cliente_id: f.cliente_id,
    cliente: c?.nombre || null,
    tipo: f.tipo,
    nombre: f.nombre,
    texto_anuncio: f.texto_anuncio,
    contexto: f.contexto,
    transcripcion: f.transcripcion,
    creado: f.creado,
    miniatura_url: f.miniatura ? `/api/analisis/${f.id}/miniatura` : null,
    ...json(f.resultado, {}),
  };
}

/** Califica un anuncio y lo guarda. */
export async function analizar(datos = {}) {
  const tipo = datos.tipo === "video" ? "video" : "imagen";
  const cuadros = leerCuadros(datos.cuadros);
  if (tipo === "imagen" && cuadros.length > 2) throw new Error("Para una imagen manda solo una");
  const c = datos.cliente ? agencia.clienteRequerido(datos.cliente) : null;
  const ctx = {
    c, tipo, cuadros,
    texto_anuncio: texto(datos.texto_anuncio, 2000),
    contexto: texto(datos.contexto, 600),
    transcripcion: tipo === "video" ? texto(datos.transcripcion, 4000) : "",
    funciono: c ? loQueFunciono(c.id) : [],
  };
  const resultado = limpiarResultado(await pedirCalificacion(ctx), tipo);

  // Miniatura: el primer cuadro tal cual (el navegador ya lo mandó chico).
  const ext = { "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp" }[cuadros[0].mime];
  const miniatura = crypto.randomBytes(12).toString("hex") + ext;
  fs.writeFileSync(path.join(CARPETA, miniatura), cuadros[0].buf, { mode: 0o600 });

  const r = db.prepare(`INSERT INTO analisis_anuncios (cliente_id, tipo, nombre, texto_anuncio, contexto, transcripcion, resultado, miniatura)
      VALUES (?,?,?,?,?,?,?,?)`)
    .run(c?.id ?? null, tipo, texto(datos.nombre, 120) || null, ctx.texto_anuncio || null, ctx.contexto || null, ctx.transcripcion || null, JSON.stringify(resultado), miniatura);
  return obtener(Number(r.lastInsertRowid));
}

export function obtener(id) {
  return leer(db.prepare("SELECT * FROM analisis_anuncios WHERE id = ?").get(Number(id)));
}

export function listar({ cliente, limite = 30 } = {}) {
  const c = cliente ? agencia.clienteRequerido(cliente) : null;
  const filas = c
    ? db.prepare("SELECT * FROM analisis_anuncios WHERE cliente_id = ? ORDER BY id DESC LIMIT ?").all(c.id, entre(limite, 1, 100))
    : db.prepare("SELECT * FROM analisis_anuncios ORDER BY id DESC LIMIT ?").all(entre(limite, 1, 100));
  return filas.map(leer);
}

export function borrar(id) {
  const f = db.prepare("SELECT miniatura FROM analisis_anuncios WHERE id = ?").get(Number(id));
  if (!f) throw new Error("No existe ese análisis");
  if (f.miniatura && /^[a-f0-9]{24}\.(jpg|png|webp)$/.test(f.miniatura)) fs.rmSync(path.join(CARPETA, f.miniatura), { force: true });
  db.prepare("DELETE FROM analisis_anuncios WHERE id = ?").run(Number(id));
  return { ok: true };
}

/** Ruta del archivo de la miniatura (o null). */
export function miniatura(id) {
  const f = db.prepare("SELECT miniatura FROM analisis_anuncios WHERE id = ?").get(Number(id));
  if (!f?.miniatura || !/^[a-f0-9]{24}\.(jpg|png|webp)$/.test(f.miniatura)) return null;
  const p = path.join(CARPETA, f.miniatura);
  return fs.existsSync(p) ? p : null;
}

export const estado = () => ({ claude: Boolean(process.env.ANTHROPIC_API_KEY || calificarFalso), max_cuadros: MAX_CUADROS, max_video_mb: MAX_VIDEO / 1048576 });
