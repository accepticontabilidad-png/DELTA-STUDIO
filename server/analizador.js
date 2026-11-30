// Analizador de anuncios: el dueño sube la imagen o el video de un anuncio (suyo, de un cliente o de la
// competencia) y DELTA hace dos cosas:
//  1) Diagnóstico: califica del 1 al 5 el gancho, el guion, la llamada a la acción, el ritmo y lo visual,
//     con una frase de lo que más le cuesta dinero y una mejora concreta por cada punto.
//  2) Reporte personalizado: con 4 respuestas rápidas (objetivo, dónde corre, a quién le habla y la
//     oferta) dice el error #1 que quema presupuesto y le reescribe 3 ganchos y la llamada a la acción.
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
  guion: "Guion",
  llamada: "Llamada a la acción",
  ritmo: "Ritmo",
  visual: "Visual",
};
// En una imagen no hay guion ni ritmo de edición: se llaman distinto para que se entienda.
const NOMBRE_IMAGEN = { guion: "Mensaje", ritmo: "Lectura rápida" };
const nombreDim = (clave, tipo) => (tipo === "imagen" && NOMBRE_IMAGEN[clave]) || DIMENSIONES[clave];

// Las 4 preguntas rápidas del reporte personalizado.
export const OBJETIVOS = { leads: "Generar leads", cita: "Agendar cita o llamada", venta: "Venta directa", alcance: "Alcance" };
export const PLATAFORMAS = { reels: "Reels / Stories", feed: "Feed", tiktok: "TikTok", otra: "Otra" };
const MODELO = () => process.env.DELTA_MODELO_ANALISIS || process.env.DELTA_MODELO_DEPTOS || "claude-sonnet-5-5";

// Para pruebas: se puede cambiar a Claude por una versión de mentira.
let calificarFalso = null;
let reportarFalso = null;
export const _dePrueba = ({ calificar, reportar } = {}) => { calificarFalso = calificar || null; reportarFalso = reportar || null; };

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
    titular: { type: "string", description: "Lo que más le está costando dinero a este anuncio, en una frase directa (máx. 110 caracteres). Empieza con \"Te está costando dinero: \" si tiene un problema serio, o con \"Va bien: \" si de verdad funciona." },
    resumen: { type: "string", description: "2 a 4 frases que expliquen el diagnóstico: qué pasa en el anuncio, por qué la gente no actúa y qué lo arreglaría. Sencillo y concreto, hablando de lo que se ve." },
    dimensiones: {
      type: "object",
      description: "Calificación de 1 (muy mal) a 5 (excelente) en cada punto. explicacion: qué se ve en ESTE anuncio (máx. 220 caracteres). mejora: qué cambiar exactamente, con el texto o la toma concreta (máx. 220 caracteres).",
      properties: Object.fromEntries(Object.keys(DIMENSIONES).map((k) => [k, {
        type: "object",
        properties: { calificacion: { type: "integer", description: "De 1 a 5" }, explicacion: { type: "string" }, mejora: { type: "string" } },
        required: ["calificacion", "explicacion", "mejora"],
        additionalProperties: false,
      }])),
      required: Object.keys(DIMENSIONES),
      additionalProperties: false,
    },
    publico: { type: "string", description: "A quién le hablaría mejor este anuncio, en una frase" },
    primeros_segundos: { type: "string", description: "Solo video: qué pasa en los primeros 3 segundos y si detiene el scroll. Vacío si es imagen." },
    riesgos: { type: "array", items: { type: "string" }, description: "Lo que Meta o COFEPRIS podrían rechazar (promesas de cura, antes/después, 'el mejor', datos personales…). Vacío si no hay." },
  },
  required: ["titular", "resumen", "dimensiones", "publico", "primeros_segundos", "riesgos"],
  additionalProperties: false,
};

const ESQUEMA_REPORTE = {
  type: "object",
  properties: {
    error_1: {
      type: "object",
      description: "El error #1 que le está quemando presupuesto, tomando en cuenta su objetivo, plataforma, público y oferta.",
      properties: {
        titulo: { type: "string", description: "El error en pocas palabras (máx. 90 caracteres)" },
        texto: { type: "string", description: "Por qué le cuesta dinero con SU objetivo y SU público, y qué hacer (3 a 5 frases)" },
      },
      required: ["titulo", "texto"],
      additionalProperties: false,
    },
    hooks: { type: "array", items: { type: "string" }, description: "Exactamente 3 ganchos nuevos (A, B y C) listos para decir en los primeros 3 segundos o poner en la primera línea, distintos entre sí y pensados para ese público y esa plataforma" },
    cta: { type: "string", description: "La nueva llamada a la acción, lista para usar, pensada para su objetivo (ej. si es agendar cita, que diga cómo y dónde)" },
    texto_mejorado: { type: "string", description: "El texto del anuncio reescrito listo para pegar en Meta: gancho, 2 a 5 líneas y la llamada a la acción" },
  },
  required: ["error_1", "hooks", "cta", "texto_mejorado"],
  additionalProperties: false,
};

const PERSONA = `Eres directora creativa y trafficker senior de DELTA Marketing, una agencia de marketing médico en México (clínicas, doctores, salud y bienestar). Revisas anuncios de Meta (Facebook e Instagram) y TikTok con ojo de experta: lo que detiene el scroll, lo que se entiende en 3 segundos y lo que hace que la gente escriba o agende.
Reglas: español de México, cálido y directo, sin tecnicismos (di "costo por mensaje", no "CPL"). Habla de lo que de verdad ves en el anuncio. Nunca inventes cifras ni resultados del cliente. Si algo no se alcanza a ver, dilo. Cuida Meta y COFEPRIS: sin promesas de cura, sin antes/después, sin "el mejor", sin precios inventados.`;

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
    system: `${PERSONA}
Cómo calificas (1 a 5, sé exigente: un 5 es raro, un anuncio normal es 3):
- Gancho: ¿detiene el scroll? Lo primero que se ve y se dice (primeros 3 segundos) y la primera línea del texto.
- Guion: ¿la historia lleva de problema a solución sin rodeos y se entiende qué es y para quién? En una imagen: el mensaje, una sola idea, poca letra.
- Llamada a la acción: ¿dice exactamente qué hacer (escríbenos por WhatsApp, agenda tu cita) y da una razón para hacerlo hoy?
- Ritmo: ¿hay tiempos muertos, cortes lentos o intros largas que hacen que la gente se vaya? En una imagen: si se lee en 2 segundos o hay demasiado que leer.
- Visual: encuadre, luz, subtítulos, contraste, que se vea profesional pero real (doctor real, consultorio real).`,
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

async function pedirReporte(ctx) {
  if (reportarFalso) return reportarFalso(ctx);
  if (!process.env.ANTHROPIC_API_KEY) throw new Error("Falta la llave de Claude (ANTHROPIC_API_KEY) para que DELTA arme el reporte.");
  claude ||= new Anthropic();
  const { a, imagen, respuestas: rsp } = ctx;
  const dims = (a.dimensiones || []).map((d) => `- ${d.nombre}: ${d.calificacion}/5. ${d.explicacion || d.comentario || ""}`).join("\n");
  const datos = [
    a.cliente ? `Cliente: ${a.cliente}` : "No se dijo de qué cliente es.",
    `Es ${a.tipo === "video" ? "un VIDEO (te mando el primer cuadro)" : "una IMAGEN"}.`,
    a.contexto ? `Lo que dijo el dueño al subirlo: ${a.contexto}` : "",
    a.texto_anuncio ? `Texto que acompaña al anuncio:\n"""${a.texto_anuncio}"""` : "",
    a.transcripcion ? `Lo que se dice en el video:\n"""${a.transcripcion}"""` : "",
    `Tu diagnóstico (${a.calificacion}/5): ${a.titular || a.veredicto || ""}\n${a.resumen || ""}\n${dims}`,
    a.primeros_segundos ? `Primeros 3 segundos: ${a.primeros_segundos}` : "",
    `Sus respuestas:\n- Objetivo: ${OBJETIVOS[rsp.objetivo]}\n- Dónde corre: ${PLATAFORMAS[rsp.plataforma]}\n- A quién le habla: ${rsp.publico || "no lo dijo"}\n- Oferta o ticket: ${rsp.oferta || "no lo dijo"}`,
  ].filter(Boolean).join("\n\n");
  const r = await claude.messages.create({
    model: MODELO(),
    max_tokens: 16000,
    system: `${PERSONA}
Ahora armas el reporte personalizado: con lo que ya diagnosticaste y sus 4 respuestas, di el error #1 que le quema presupuesto PARA SU OBJETIVO y reescribe el anuncio para ese público y esa plataforma. Los ganchos deben poder decirse en voz alta en 3 segundos. Si la oferta no sirve para el objetivo, dilo.`,
    tools: [{ name: "entregar_reporte", description: "Entrega el reporte personalizado", input_schema: ESQUEMA_REPORTE }],
    tool_choice: { type: "auto" },
    messages: [{
      role: "user",
      content: [
        ...(imagen ? [{ type: "image", source: { type: "base64", media_type: imagen.mime, data: imagen.buf.toString("base64") } }] : []),
        { type: "text", text: `${datos}\n\nArma el reporte. Entrégalo solo llamando a la herramienta entregar_reporte.` },
      ],
    }],
  });
  const bloque = r.content.find((b) => b.type === "tool_use");
  if (!bloque) throw new Error("DELTA no pudo armar el reporte. Intente de nuevo.");
  return bloque.input;
}

const entre = (n, a, b) => Math.max(a, Math.min(b, Math.round(Number(n) || a)));
const lista = (x, max, largo = 400) => (Array.isArray(x) ? x : []).map((s) => texto(s, largo)).filter(Boolean).slice(0, max);

/** Deja la respuesta de Claude limpia y saca la calificación general (promedio de las 5, con un decimal). */
export function limpiarResultado(p, tipo) {
  const dims = Object.keys(DIMENSIONES).map((clave) => {
    const d = p?.dimensiones?.[clave] || {};
    return { clave, nombre: nombreDim(clave, tipo), calificacion: entre(d.calificacion, 1, 5), explicacion: texto(d.explicacion, 320), mejora: texto(d.mejora, 320) };
  });
  const calificacion = Math.round((dims.reduce((s, d) => s + d.calificacion, 0) / dims.length) * 10) / 10;
  const titular = texto(p?.titular, 160);
  return {
    calificacion,
    nivel: calificacion >= 4 ? "verde" : calificacion >= 3 ? "amarillo" : "rojo",
    titular,
    veredicto: titular, // la lista y DELTA en el chat lo leen con este nombre
    resumen: texto(p?.resumen, 900),
    dimensiones: dims,
    publico: texto(p?.publico, 300),
    primeros_segundos: tipo === "video" ? texto(p?.primeros_segundos, 400) : "",
    riesgos: lista(p?.riesgos, 5, 300),
  };
}

/** Deja limpio el reporte personalizado. */
export function limpiarReporte(p) {
  const hooks = lista(p?.hooks, 3, 220);
  return {
    error_1: { titulo: texto(p?.error_1?.titulo, 140), texto: texto(p?.error_1?.texto, 900) },
    hooks,
    cta: texto(p?.cta, 300),
    texto_mejorado: texto(p?.texto_mejorado, 2000),
  };
}

/** Revisa las 4 respuestas rápidas. */
function leerRespuestas(r = {}) {
  if (!OBJETIVOS[r.objetivo]) throw new Error("Elige el objetivo del anuncio");
  if (!PLATAFORMAS[r.plataforma]) throw new Error("Elige dónde corre el anuncio");
  return { objetivo: r.objetivo, plataforma: r.plataforma, publico: texto(r.publico, 300), oferta: texto(r.oferta, 300) };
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

/** Con las 4 respuestas arma el reporte personalizado y lo guarda junto al diagnóstico. */
export async function reporte(id, datos = {}) {
  const f = db.prepare("SELECT * FROM analisis_anuncios WHERE id = ?").get(Number(id));
  if (!f) throw new Error("No existe ese análisis");
  const respuestas = leerRespuestas(datos);
  const a = leer(f);
  let imagen = null;
  const ruta = miniatura(f.id);
  if (ruta) {
    const buf = fs.readFileSync(ruta);
    const mime = tipoImagen(buf);
    if (mime) imagen = { buf, mime };
  }
  const rep = limpiarReporte(await pedirReporte({ a, imagen, respuestas }));
  const resultado = { ...json(f.resultado, {}), respuestas, reporte: rep };
  db.prepare("UPDATE analisis_anuncios SET resultado = ? WHERE id = ?").run(JSON.stringify(resultado), f.id);
  return obtener(f.id);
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

export const estado = () => ({ claude: Boolean(process.env.ANTHROPIC_API_KEY || calificarFalso), max_cuadros: MAX_CUADROS, max_video_mb: MAX_VIDEO / 1048576, objetivos: OBJETIVOS, plataformas: PLATAFORMAS });
