// Estudio de reels (partes 3 a 6), junto con el Editor de reels (server/editor.js):
//  - Ficha de marca de cada cliente: quién es, a quién le habla, sus metas, sus historias, las frases
//    que dice y lo que nunca debe decir. DELTA la revisa antes de escribir o editar (editor, ganchos, virales).
//  - Calendario del mes: cada pieza de Contenido, reel editado, prueba de ganchos y guion del Laboratorio
//    de virales en el día en que se hizo o sale.
//  - Biblioteca de tomas: los clips del cliente guardados y acomodados por tipo (Claude los ve y los
//    describe: a cámara, tomas de apoyo, fondo, producto, lugar…), para encontrarlos por la miniatura.
//  - Plan de contenido: los reels que más funcionaron junto a los que no, con el siguiente paso de cada uno
//    y qué grabar después (lee el Instagram del cliente con el Meta que ya está conectado).
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import Anthropic from "@anthropic-ai/sdk";
import { db, DATA_DIR } from "./db.js";
import * as agencia from "./agencia.js";
import * as video from "./video.js";
import * as habilidades from "./habilidades.js";
import * as meta from "./meta.js";
import { zonaHoraria, ahoraLocalISO } from "./tiempo.js";

db.exec(`
CREATE TABLE IF NOT EXISTS marca_fichas (
  cliente_id INTEGER PRIMARY KEY REFERENCES clientes(id),
  datos TEXT NOT NULL,
  actualizado TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS tomas (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cliente_id INTEGER NOT NULL REFERENCES clientes(id),
  tipo TEXT NOT NULL DEFAULT 'otro',
  descripcion TEXT,
  etiquetas TEXT,                     -- JSON: palabras para buscar (ropa, lugar, objetos)
  estado TEXT NOT NULL,               -- viendo | lista | error
  archivo TEXT NOT NULL,
  miniatura TEXT,
  nombre TEXT,                        -- nombre del archivo como lo subió el dueño
  duracion REAL, ancho INTEGER, alto INTEGER, bytes INTEGER,
  error TEXT,
  creado TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS planes_contenido (
  cliente_id INTEGER PRIMARY KEY REFERENCES clientes(id),
  estado TEXT NOT NULL,               -- leyendo | listo | error
  datos TEXT,
  error TEXT,
  creado TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
`);

const CARPETA_TOMAS = path.join(DATA_DIR, "tomas");
fs.mkdirSync(CARPETA_TOMAS, { recursive: true, mode: 0o700 });
const NOMBRE_OK = /^[a-f0-9]{24}\.(clip|jpg)$/;
const MODELO = () => process.env.DELTA_MODELO_ESTUDIO || process.env.DELTA_MODELO_EDITOR || "claude-sonnet-5-5";
export const MAX_BIBLIOTECA_GB = () => Number(process.env.BIBLIOTECA_MAX_GB) || 4;

let claudeFalso = null, abrirFalso = null;
export const _dePrueba = ({ claude: cl, abrir } = {}) => { claudeFalso = cl || null; abrirFalso = abrir || null; };

const json = (t, d) => { try { return JSON.parse(t) ?? d; } catch { return d; } };
const texto = (x, max) => String(x ?? "").replace(/\r/g, "").replace(/[ \t]+/g, " ").trim().slice(0, max);
const ahora = () => new Date().toISOString();
const sinAcentos = (s) => String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
let claude = null;
const cliente = () => (claude ||= new Anthropic());
const hayClaude = () => Boolean(process.env.ANTHROPIC_API_KEY || claudeFalso);

async function pedirHerramienta({ sistema, contenido, nombre, esquema, max_tokens = 4000 }) {
  if (claudeFalso) return claudeFalso({ nombre, contenido });
  const r = await cliente().messages.create({
    model: MODELO(),
    max_tokens,
    system: sistema,
    tools: [{ name: nombre, description: "Entrega el resultado", input_schema: esquema }],
    // Sonnet 5.5 y Opus 5.5 no aceptan forzar una herramienta: se pide en el mensaje.
    tool_choice: { type: "auto" },
    messages: [{ role: "user", content: [...(Array.isArray(contenido) ? contenido : [{ type: "text", text: contenido }]), { type: "text", text: `Entrega tu respuesta solo llamando a la herramienta ${nombre}.` }] }],
  });
  const b = r.content.find((x) => x.type === "tool_use");
  if (!b) throw new Error("Claude no entregó la respuesta.");
  return b.input;
}

// =====================================================================
//  Ficha de marca
// =====================================================================
export const CAMPOS_FICHA = {
  quien: { nombre: "Quién es y qué hace", ayuda: "En 2 o 3 frases: a qué se dedica, su especialidad y qué lo hace distinto.", largo: 800 },
  publico: { nombre: "A quién le habla", ayuda: "Su cliente ideal: edad, qué le preocupa, qué busca.", largo: 800 },
  metas: { nombre: "Metas", ayuda: "Qué quiere lograr con el contenido: citas, seguidores, vender un servicio…", largo: 600 },
  historias: { nombre: "Sus historias", ayuda: "Anécdotas reales que puede contar: casos, cómo empezó, errores que vio, logros. Una por línea.", largo: 3000 },
  frases: { nombre: "Frases que dice", ayuda: "Muletillas y frases exactas que usa a cámara. Una por línea.", largo: 1500 },
  tono: { nombre: "Tono", ayuda: "Cómo habla: cercano, técnico, divertido, serio; tutea o habla de usted.", largo: 400 },
  evitar: { nombre: "Nunca decir", ayuda: "Palabras, promesas o temas prohibidos (COFEPRIS, Meta, la marca).", largo: 1000 },
  cta: { nombre: "Llamadas a la acción", ayuda: "Cómo pide que lo contacten: WhatsApp, link en bio, palabra clave…", largo: 400 },
};

export function fichaMarca(cl) {
  const c = agencia.clienteRequerido(cl);
  const f = db.prepare("SELECT * FROM marca_fichas WHERE cliente_id = ?").get(c.id);
  const datos = json(f?.datos, {});
  return { cliente_id: c.id, cliente: c.nombre, campos: CAMPOS_FICHA, datos: Object.fromEntries(Object.keys(CAMPOS_FICHA).map((k) => [k, datos[k] || ""])), actualizado: f?.actualizado || null, llena: Object.values(datos).some((v) => String(v || "").trim()) };
}

export function guardarFicha(cl, datos = {}) {
  const c = agencia.clienteRequerido(cl);
  const antes = json(db.prepare("SELECT datos FROM marca_fichas WHERE cliente_id = ?").get(c.id)?.datos, {});
  const nuevo = { ...antes };
  for (const [k, def] of Object.entries(CAMPOS_FICHA)) {
    if (datos[k] !== undefined) nuevo[k] = String(datos[k] ?? "").replace(/\r/g, "").trim().slice(0, def.largo);
  }
  db.prepare(`INSERT INTO marca_fichas (cliente_id, datos, actualizado) VALUES (?,?,?)
    ON CONFLICT(cliente_id) DO UPDATE SET datos = excluded.datos, actualizado = excluded.actualizado`).run(c.id, JSON.stringify(nuevo), ahora());
  return fichaMarca(c.id);
}

/** La ficha como texto para que Claude la lea antes de escribir o editar. Vacío si no hay. */
export function textoFicha(clienteId) {
  if (!clienteId) return "";
  const f = db.prepare("SELECT datos FROM marca_fichas WHERE cliente_id = ?").get(Number(clienteId));
  const d = json(f?.datos, {});
  const partes = Object.entries(CAMPOS_FICHA).filter(([k]) => String(d[k] || "").trim()).map(([k, def]) => `${def.nombre}:\n${String(d[k]).trim()}`);
  return partes.length ? `FICHA DE MARCA DEL CLIENTE (revísala antes de escribir; respeta su voz y lo que nunca debe decir):\n\n${partes.join("\n\n")}` : "";
}

function habilidadMarca(c) {
  let lista = [];
  try { lista = habilidades.activas(); } catch { return null; }
  const palabras = sinAcentos(c?.nombre).split(/[^a-z0-9]+/).filter((p) => p.length >= 4 && !["clinica", "doctor", "doctora", "centro", "consultorio"].includes(p));
  const h = lista.find((x) => /marca/i.test(x.nombre) && palabras.some((p) => sinAcentos(x.nombre).includes(p)));
  if (!h) return null;
  try { return habilidades.leer(h.nombre).slice(0, 10000); } catch { return null; }
}

const ESQUEMA_FICHA = {
  type: "object",
  properties: Object.fromEntries(Object.entries(CAMPOS_FICHA).map(([k, d]) => [k, { type: "string", description: `${d.nombre}. ${d.ayuda} Vacío si no hay datos para saberlo.` }])),
  required: Object.keys(CAMPOS_FICHA),
  additionalProperties: false,
};

/** Borrador de la ficha con lo que DELTA ya sabe del cliente (su guía de marca, lo que dijo en sus reels). No la guarda. */
export async function borradorFicha(cl) {
  const c = agencia.clienteRequerido(cl);
  if (!hayClaude()) throw new Error("Falta la llave de Claude (ANTHROPIC_API_KEY) en Railway para que DELTA llene la ficha.");
  const guia = habilidadMarca(c);
  const dichos = db.prepare("SELECT palabras FROM reels_editados WHERE cliente_id = ? AND palabras IS NOT NULL ORDER BY id DESC LIMIT 6").all(c.id)
    .map((r) => json(r.palabras, []).map((w) => w.t).join(" ")).filter(Boolean);
  const actual = fichaMarca(c.id).datos;
  const r = await pedirHerramienta({
    nombre: "entregar_ficha",
    esquema: ESQUEMA_FICHA,
    sistema: "Eres estratega de marca de una agencia de marketing médico en México. Llenas la ficha de marca de un cliente SOLO con lo que se puede saber de los datos que te dan: no inventes historias, cifras ni logros. Si un campo no se puede saber, déjalo vacío. Escribe en español de México, claro y corto.",
    contenido: [
      `Cliente: ${c.nombre}${c.industria ? ` (${c.industria})` : ""}`,
      c.notas ? `Notas del dueño: ${c.notas}` : "",
      `Lo que ya tiene la ficha (respétalo y compleméntalo):\n${JSON.stringify(actual)}`,
      guia ? `Guía de marca del cliente:\n${guia}` : "No hay guía de marca de este cliente.",
      dichos.length ? `Lo que dijo en sus últimos reels (para sacar sus frases y su tono):\n${dichos.map((d) => `- ${d.slice(0, 1500)}`).join("\n")}` : "",
    ].filter(Boolean).join("\n\n"),
  });
  const limpio = {};
  for (const [k, def] of Object.entries(CAMPOS_FICHA)) limpio[k] = String(r?.[k] ?? "").replace(/\r/g, "").trim().slice(0, def.largo) || actual[k] || "";
  return { cliente_id: c.id, borrador: limpio, uso_guia: Boolean(guia), reels_leidos: dichos.length };
}

// =====================================================================
//  Calendario del mes
// =====================================================================
const fechaLocal = (iso) => {
  if (!iso) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso;
  const d = new Date(iso);
  if (isNaN(d)) return null;
  return new Intl.DateTimeFormat("en-CA", { timeZone: zonaHoraria(), year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
};
const ETAPAS = { planeado: "Planeado", grabar: "Por grabar", edicion: "En edición", cliente: "Esperando al cliente", aprobado: "Aprobado", publicado: "Publicado" };

export function calendario({ mes, cliente: cl } = {}) {
  const m = /^\d{4}-\d{2}$/.test(String(mes || "")) ? mes : ahoraLocalISO().slice(0, 7);
  const c = cl ? agencia.clienteRequerido(cl) : null;
  const filtro = c ? " AND x.cliente_id = ?" : "";
  const args = c ? [c.id] : [];
  const nombres = new Map(agencia.listarClientes().map((k) => [k.id, k.nombre]));
  const items = [];
  const poner = (dia, it) => { if (dia && dia.startsWith(m)) items.push({ dia, cliente: nombres.get(it.cliente_id) || "", ...it }); };
  // Margen de un día a cada lado por la zona horaria
  const [a, mm] = m.split("-").map(Number);
  const desde = new Date(Date.UTC(a, mm - 1, 0)).toISOString();
  const hasta = new Date(Date.UTC(a, mm, 2)).toISOString();

  for (const p of db.prepare(`SELECT x.* FROM contenidos x JOIN clientes k ON k.id = x.cliente_id WHERE k.estado != 'terminado' AND x.publicar LIKE ?${filtro}`).all(`${m}%`, ...args)) {
    poner(p.publicar, { tipo: "pieza", id: p.id, cliente_id: p.cliente_id, titulo: p.titulo, detalle: `${ETAPAS[p.etapa] || p.etapa} · ${p.formato}`, estado: p.etapa, ir: "contenido" });
  }
  for (const r of db.prepare(`SELECT x.id, x.cliente_id, x.titulo, x.estado, x.creado, x.ganchos, x.duracion_final FROM reels_editados x WHERE x.creado BETWEEN ? AND ?${filtro}`).all(desde, hasta, ...args)) {
    poner(fechaLocal(r.creado), { tipo: "reel", id: r.id, cliente_id: r.cliente_id, titulo: r.titulo || "Reel editado", detalle: r.estado === "listo" ? `Editado · ${Math.round(r.duracion_final || 0)} s` : r.estado === "error" ? "No se pudo editar" : "Editándose", estado: r.estado, ir: "editor" });
  }
  for (const r of db.prepare(`SELECT x.id, x.cliente_id, x.titulo, x.ganchos FROM reels_editados x WHERE x.ganchos IS NOT NULL${filtro}`).all(...args)) {
    const g = json(r.ganchos, null);
    if (g?.estado !== "listo" || !g.terminado) continue;
    poner(fechaLocal(g.terminado), { tipo: "ganchos", id: r.id, cliente_id: r.cliente_id, titulo: r.titulo || "Reel editado", detalle: `Prueba de 3 ganchos: ${(g.versiones || []).map((v) => v.nombre).join(", ")}`, estado: "listo", ir: "editor" });
  }
  try {
    for (const v of db.prepare(`SELECT x.id, x.cliente_id, x.formato, x.estado, x.resultado, x.creado FROM virales x WHERE x.creado BETWEEN ? AND ?${filtro}`).all(desde, hasta, ...args)) {
      const res = json(v.resultado, {});
      const rec = res.recreaciones?.[v.formato];
      poner(fechaLocal(v.creado), { tipo: "guion", id: v.id, cliente_id: v.cliente_id, titulo: rec?.titulo || res.patron?.titular || "Viral en el laboratorio", detalle: v.formato === "carrusel" ? "Carrusel del Laboratorio de virales" : "Guion del Laboratorio de virales", estado: v.estado, ir: "virales" });
    }
  } catch { /* sin Laboratorio de virales */ }
  for (const t of db.prepare(`SELECT x.id, x.cliente_id, x.tipo, x.descripcion, x.creado FROM tomas x WHERE x.creado BETWEEN ? AND ?${filtro}`).all(desde, hasta, ...args)) {
    poner(fechaLocal(t.creado), { tipo: "toma", id: t.id, cliente_id: t.cliente_id, titulo: TIPOS_TOMA[t.tipo]?.nombre || "Toma", detalle: texto(t.descripcion, 90), estado: "lista", ir: "tomas" });
  }
  items.sort((x, y) => x.dia.localeCompare(y.dia) || x.tipo.localeCompare(y.tipo));
  const cuenta = (t) => items.filter((i) => i.tipo === t).length;
  return {
    mes: m,
    hoy: ahoraLocalISO().slice(0, 10),
    cliente: c?.nombre || null,
    items,
    totales: { piezas: cuenta("pieza"), reels: cuenta("reel"), ganchos: cuenta("ganchos"), guiones: cuenta("guion"), tomas: cuenta("toma") },
  };
}

// =====================================================================
//  Biblioteca de tomas
// =====================================================================
export const TIPOS_TOMA = {
  camara: { nombre: "Hablando a cámara", detalle: "La persona habla de frente a la cámara" },
  apoyo: { nombre: "Tomas de apoyo", detalle: "B-roll: manos, detalles, caminando, ambiente" },
  fondo: { nombre: "Pantalla verde / fondo", detalle: "Fondos lisos o verdes para poner algo detrás" },
  producto: { nombre: "Producto o servicio", detalle: "El producto, el aparato, el tratamiento" },
  lugar: { nombre: "Lugar", detalle: "Consultorio, recepción, fachada, sala" },
  paciente: { nombre: "Pacientes o testimonios", detalle: "Personas contando su experiencia" },
  detras: { nombre: "Detrás de cámaras", detalle: "El día a día, el equipo, preparando" },
  otro: { nombre: "Otro", detalle: "Lo que no entra en lo demás" },
};

const rutaToma = (f) => (f && NOMBRE_OK.test(f) ? path.join(CARPETA_TOMAS, f) : null);
const filaToma = (id) => db.prepare("SELECT * FROM tomas WHERE id = ?").get(Number(id));
export function espacioTomas() {
  const bytes = db.prepare("SELECT COALESCE(SUM(bytes),0) n FROM tomas").get().n;
  return { usados_mb: Math.round(bytes / 1048576), max_mb: Math.round(MAX_BIBLIOTECA_GB() * 1024) };
}

const ESQUEMA_TOMA = {
  type: "object",
  properties: {
    tipo: { type: "string", enum: Object.keys(TIPOS_TOMA) },
    descripcion: { type: "string", description: "Qué se ve en una frase, para encontrarla después: quién, ropa y color, lugar, qué hace (máx. 160 caracteres)." },
    etiquetas: { type: "array", items: { type: "string" }, description: "3 a 8 palabras sueltas para buscar: colores de ropa, objetos, lugar, acción." },
  },
  required: ["tipo", "descripcion", "etiquetas"],
  additionalProperties: false,
};

/** Recibe un clip ya guardado en un archivo temporal, lo pasa a la biblioteca y lo manda a clasificar. */
export async function subirToma({ archivo, cliente: cl, nombre }) {
  let mover = archivo;
  try {
    const c = agencia.clienteRequerido(cl);
    const bytes = fs.statSync(archivo).size;
    const esp = espacioTomas();
    if (esp.usados_mb + bytes / 1048576 > esp.max_mb) throw new Error(`La biblioteca ya ocupa ${Math.round(esp.usados_mb / 1024 * 10) / 10} GB de ${MAX_BIBLIOTECA_GB()} GB. Borra tomas viejas para subir más.`);
    const nombreArchivo = `${crypto.randomBytes(12).toString("hex")}.clip`;
    const destino = path.join(CARPETA_TOMAS, nombreArchivo);
    try { fs.renameSync(archivo, destino); } catch { fs.copyFileSync(archivo, destino); fs.rmSync(archivo, { force: true }); }
    mover = null;
    const r = db.prepare("INSERT INTO tomas (cliente_id, estado, archivo, nombre, bytes) VALUES (?, 'viendo', ?, ?, ?)").run(c.id, nombreArchivo, texto(nombre, 160) || null, bytes);
    const id = Number(r.lastInsertRowid);
    await clasificarToma(id);
    return obtenerToma(id);
  } finally {
    if (mover) fs.rmSync(mover, { force: true });
  }
}

async function clasificarToma(id) {
  const t = filaToma(id);
  try {
    const ruta = rutaToma(t.archivo);
    const v = abrirFalso ? await abrirFalso(ruta) : await video.abrirVideo(ruta, { cuadros: true, audio: false, max_cuadros: 3 });
    const cuadros = (v.cuadros || []).slice(0, 4);
    if (!cuadros.length) throw new Error("No pude ver ese video.");
    let mini = null;
    const m = /^data:image\/jpeg;base64,(.+)$/.exec(cuadros[Math.min(1, cuadros.length - 1)]);
    if (m) { mini = `${crypto.randomBytes(12).toString("hex")}.jpg`; fs.writeFileSync(path.join(CARPETA_TOMAS, mini), Buffer.from(m[1], "base64"), { mode: 0o600 }); }
    db.prepare("UPDATE tomas SET miniatura = ?, duracion = ? WHERE id = ?").run(mini, v.duracion || null, id);
    let res = { tipo: "otro", descripcion: "", etiquetas: [] };
    if (hayClaude()) {
      try {
        res = await pedirHerramienta({
          nombre: "clasificar_toma",
          esquema: ESQUEMA_TOMA,
          max_tokens: 800,
          sistema: "Acomodas los clips de video de una agencia de marketing en su biblioteca. Ves unos cuadros de un clip y dices de qué tipo es y qué se ve, para que el equipo lo encuentre después por la ropa, el lugar o lo que pasa. En español de México.",
          contenido: [
            ...cuadros.map((u) => ({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: u.replace(/^data:image\/jpeg;base64,/, "") } })),
            { type: "text", text: `Tipos: ${Object.entries(TIPOS_TOMA).map(([k, x]) => `${k} = ${x.nombre} (${x.detalle})`).join("; ")}.` },
          ],
        });
      } catch (e) { console.error("[tomas] claude", e.message); }
    }
    db.prepare("UPDATE tomas SET estado = 'lista', tipo = ?, descripcion = ?, etiquetas = ?, error = NULL WHERE id = ?")
      .run(TIPOS_TOMA[res.tipo] ? res.tipo : "otro", texto(res.descripcion, 200) || null, JSON.stringify((res.etiquetas || []).map((x) => texto(x, 30)).filter(Boolean).slice(0, 10)), id);
  } catch (e) {
    console.error("[tomas]", id, e.message);
    db.prepare("UPDATE tomas SET estado = 'error', error = ? WHERE id = ?").run(texto(e.message, 300), id);
  }
}

function leerToma(t) {
  if (!t) return null;
  return {
    id: t.id, cliente_id: t.cliente_id, cliente: agencia.obtenerCliente(t.cliente_id)?.nombre || null,
    tipo: t.tipo, tipo_nombre: TIPOS_TOMA[t.tipo]?.nombre || "Otro", descripcion: t.descripcion, etiquetas: json(t.etiquetas, []),
    estado: t.estado, error: t.error, nombre: t.nombre, duracion: t.duracion ? Math.round(t.duracion) : null, mb: t.bytes ? Math.round(t.bytes / 104857.6) / 10 : null, creado: t.creado,
    video_url: `/api/tomas/${t.id}/video`, miniatura_url: t.miniatura ? `/api/tomas/${t.id}/miniatura` : null,
  };
}
export const obtenerToma = (id) => leerToma(filaToma(id));

export function listarTomas({ cliente: cl, tipo, buscar, limite = 200 } = {}) {
  const c = cl ? agencia.clienteRequerido(cl) : null;
  const cond = [], args = [];
  if (c) { cond.push("cliente_id = ?"); args.push(c.id); }
  if (tipo && TIPOS_TOMA[tipo]) { cond.push("tipo = ?"); args.push(tipo); }
  let lista = db.prepare(`SELECT * FROM tomas ${cond.length ? `WHERE ${cond.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ?`).all(...args, Math.min(500, Number(limite) || 200)).map(leerToma);
  const q = sinAcentos(buscar).trim();
  if (q) lista = lista.filter((t) => q.split(/\s+/).every((p) => sinAcentos([t.descripcion, t.nombre, t.tipo_nombre, ...(t.etiquetas || [])].join(" ")).includes(p)));
  const porTipo = Object.fromEntries(Object.keys(TIPOS_TOMA).map((k) => [k, 0]));
  for (const r of db.prepare(`SELECT tipo, COUNT(*) n FROM tomas ${c ? "WHERE cliente_id = ?" : ""} GROUP BY tipo`).all(...(c ? [c.id] : []))) porTipo[r.tipo] = r.n;
  return { tomas: lista, por_tipo: porTipo, tipos: TIPOS_TOMA, espacio: espacioTomas() };
}

export function cambiarToma(id, { tipo, descripcion } = {}) {
  const t = filaToma(id);
  if (!t) throw new Error("Esa toma ya no está");
  if (tipo !== undefined && !TIPOS_TOMA[tipo]) throw new Error("Tipo no válido");
  db.prepare("UPDATE tomas SET tipo = COALESCE(?, tipo), descripcion = COALESCE(?, descripcion) WHERE id = ?").run(tipo ?? null, descripcion !== undefined ? texto(descripcion, 200) : null, t.id);
  return obtenerToma(t.id);
}

export function borrarToma(id) {
  const t = filaToma(id);
  if (!t) throw new Error("Esa toma ya no está");
  for (const f of [t.archivo, t.miniatura]) { const p = rutaToma(f); if (p) fs.rmSync(p, { force: true }); }
  db.prepare("DELETE FROM tomas WHERE id = ?").run(t.id);
  return { ok: true };
}

export function archivoToma(id, cual) {
  const t = filaToma(id);
  const p = rutaToma(cual === "miniatura" ? t?.miniatura : t?.archivo);
  return p && fs.existsSync(p) ? { ruta: p, nombre: t.nombre } : null;
}

/** Copia la toma a un archivo temporal para mandarla al Editor de reels. */
export function copiaTemporal(id) {
  const a = archivoToma(id, "video");
  if (!a) throw new Error("Esa toma ya no está");
  const tmp = path.join(CARPETA_TOMAS, `tmp-${crypto.randomBytes(6).toString("hex")}`);
  fs.copyFileSync(a.ruta, tmp);
  return { ruta: tmp, cliente_id: filaToma(id).cliente_id };
}

// =====================================================================
//  Plan de contenido: lo que funcionó y lo que no, con el siguiente paso
// =====================================================================
const ESQUEMA_PLAN = {
  type: "object",
  properties: {
    resumen: { type: "string", description: "En 2 o 3 frases sencillas: qué le está funcionando a esta cuenta y qué no." },
    publicaciones: {
      type: "array",
      description: "Una entrada por cada publicación que te pasé (mismo id).",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          por_que: { type: "string", description: "Por qué crees que funcionó o no (máx. 200 caracteres)." },
          siguiente_paso: { type: "string", description: "Qué hacer después con esto, concreto: repetir el formato con otro tema, cambiar el gancho, hacer parte 2… (máx. 200 caracteres)." },
        },
        required: ["id", "por_que", "siguiente_paso"],
        additionalProperties: false,
      },
    },
    grabar: {
      type: "array",
      description: "3 a 5 reels para grabar después, en orden de prioridad.",
      items: {
        type: "object",
        properties: {
          titulo: { type: "string" },
          gancho: { type: "string", description: "Lo que se dice en los primeros 3 segundos." },
          por_que: { type: "string", description: "En qué resultado de arriba se basa." },
        },
        required: ["titulo", "gancho", "por_que"],
        additionalProperties: false,
      },
    },
  },
  required: ["resumen", "publicaciones", "grabar"],
  additionalProperties: false,
};

const puntaje = (p) => p.vistas ?? p.alcance ?? p.interacciones ?? 0;

export function elegirExtremos(lista, { n = 4, hoy = Date.now() } = {}) {
  // Las de menos de 2 días todavía están juntando vistas: no se juzgan
  const maduras = lista.filter((p) => !p.fecha || hoy - Date.parse(p.fecha) > 2 * 864e5);
  const orden = [...maduras].sort((a, b) => puntaje(b) - puntaje(a));
  const mejores = orden.slice(0, Math.min(n, Math.ceil(orden.length / 2)));
  const peores = orden.slice(mejores.length).slice(-n).reverse();
  return { mejores, peores };
}

let bajarFalso = null;
export const _bajarDePrueba = (fn) => { bajarFalso = fn; };
async function imagenEnLinea(url) {
  if (!url) return null;
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" || !/(^|\.)(cdninstagram\.com|fbcdn\.net)$/.test(u.hostname)) return null;
    const r = bajarFalso ? await bajarFalso(url) : await fetch(url, { signal: AbortSignal.timeout(15e3) });
    if (!r.ok) return null;
    const tipo = String(r.headers.get("content-type") || "");
    if (!/^image\/(jpeg|png|webp)/.test(tipo)) return null;
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > 400 * 1024) return null;
    return `data:${tipo.split(";")[0]};base64,${buf.toString("base64")}`;
  } catch { return null; }
}

const enCursoPlan = new Set();
export function pedirPlan(cl) {
  const c = agencia.clienteRequerido(cl);
  if (enCursoPlan.has(c.id)) throw new Error("DELTA ya está armando el plan de este cliente.");
  db.prepare(`INSERT INTO planes_contenido (cliente_id, estado, creado) VALUES (?, 'leyendo', ?)
    ON CONFLICT(cliente_id) DO UPDATE SET estado = 'leyendo', error = NULL`).run(c.id, ahora());
  enCursoPlan.add(c.id);
  const tarea = (async () => {
    try {
      const ig = await meta.publicacionesInstagram(c.id);
      if (!ig.conectado) throw new Error("Este cliente no tiene su Instagram conectado. Conéctalo en Cuentas (Meta) y vuelve a intentar.");
      const lista = ig.publicaciones || [];
      if (lista.length < 3) throw new Error("Este Instagram tiene muy pocas publicaciones para comparar. Vuelve cuando tenga al menos 3.");
      const { mejores, peores } = elegirExtremos(lista);
      const elegidas = [...mejores, ...peores];
      let r = null;
      if (hayClaude()) {
        const ficha = textoFicha(c.id);
        try {
          r = await pedirHerramienta({
            nombre: "entregar_plan",
            esquema: ESQUEMA_PLAN,
            max_tokens: 5000,
            sistema: `Eres estratega de contenido orgánico de una agencia de marketing médico en México. Comparas las publicaciones que más funcionaron de un cliente con las que menos, explicas por qué en palabras sencillas y dices el siguiente paso concreto de cada una, más qué reels grabar después. Nada de promesas médicas que COFEPRIS o Meta puedan observar.${ficha ? `\n\n${ficha}` : ""}`,
            contenido: `Cliente: ${c.nombre}\nPromedio de vistas (o alcance) de las últimas ${lista.length}: ${Math.round(lista.reduce((s, p) => s + puntaje(p), 0) / lista.length)}\n\nLAS QUE MÁS FUNCIONARON:\n${mejores.map((p) => JSON.stringify(p)).join("\n")}\n\nLAS QUE MENOS:\n${peores.map((p) => JSON.stringify(p)).join("\n")}`,
          });
        } catch (e) { console.error("[plan] claude", e.message); }
      }
      // Las miniaturas de Instagram caducan y la app no deja cargar imágenes de fuera: se guardan aquí mismo
      for (const x of elegidas) x.imagen = await imagenEnLinea(x.imagen);
      const notas = new Map((r?.publicaciones || []).map((x) => [String(x.id), x]));
      const vestir = (p) => ({ ...p, por_que: texto(notas.get(String(p.id))?.por_que, 220) || null, siguiente_paso: texto(notas.get(String(p.id))?.siguiente_paso, 220) || null });
      const datos = {
        cuenta: ig.cuenta,
        revisadas: lista.length,
        promedio: Math.round(lista.reduce((s, p) => s + puntaje(p), 0) / lista.length),
        mide: lista.some((p) => p.vistas !== null) ? "vistas" : lista.some((p) => p.alcance !== null) ? "alcance" : "interacciones",
        resumen: texto(r?.resumen, 600) || null,
        mejores: mejores.map(vestir),
        peores: peores.map(vestir),
        grabar: (r?.grabar || []).slice(0, 5).map((g) => ({ titulo: texto(g.titulo, 100), gancho: texto(g.gancho, 200), por_que: texto(g.por_que, 220) })),
        sin_claude: !r,
      };
      db.prepare("UPDATE planes_contenido SET estado = 'listo', datos = ?, error = NULL, creado = ? WHERE cliente_id = ?").run(JSON.stringify(datos), ahora(), c.id);
    } catch (e) {
      console.error("[plan]", c.id, e.message);
      db.prepare("UPDATE planes_contenido SET estado = 'error', error = ? WHERE cliente_id = ?").run(texto(e.message, 300), c.id);
    } finally {
      enCursoPlan.delete(c.id);
    }
  })();
  return { ...obtenerPlan(c.id), _tarea: tarea };
}

export function obtenerPlan(cl) {
  const c = agencia.clienteRequerido(cl);
  const p = db.prepare("SELECT * FROM planes_contenido WHERE cliente_id = ?").get(c.id);
  return { cliente_id: c.id, cliente: c.nombre, estado: p?.estado || null, error: p?.error || null, creado: p?.creado || null, datos: json(p?.datos, null) };
}

/** Lo que DELTA puede contar en el chat. */
export function resumenPlan(cl) {
  const p = obtenerPlan(cl);
  if (!p.datos) return { cliente: p.cliente, estado: p.estado || "sin plan", error: p.error };
  const corto = (x) => ({ tipo: x.tipo, fecha: x.fecha?.slice(0, 10), texto: x.texto?.slice(0, 80), vistas: x.vistas, alcance: x.alcance, siguiente_paso: x.siguiente_paso });
  return { cliente: p.cliente, fecha: p.creado, resumen: p.datos.resumen, mejores: p.datos.mejores.map(corto), peores: p.datos.peores.map(corto), grabar: p.datos.grabar };
}

export function estado() {
  return { claude: hayClaude(), meta: meta.metaConectado?.() ?? false, ffmpeg: video.ffmpegListo(), tipos_toma: TIPOS_TOMA, campos_ficha: CAMPOS_FICHA, espacio_tomas: espacioTomas() };
}

export function iniciarEstudio() {
  db.prepare("UPDATE tomas SET estado = 'error', error = 'Se reinició DELTA mientras la veía. Bórrala y súbela de nuevo.' WHERE estado = 'viendo'").run();
  db.prepare("UPDATE planes_contenido SET estado = 'error', error = 'Se reinició DELTA mientras armaba el plan. Toca Actualizar.' WHERE estado = 'leyendo'").run();
  for (const f of fs.readdirSync(CARPETA_TOMAS)) if (f.startsWith("tmp-")) fs.rmSync(path.join(CARPETA_TOMAS, f), { force: true });
}
