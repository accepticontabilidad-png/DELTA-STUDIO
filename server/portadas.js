// Estudio de portadas del Editor de reels: DELTA saca cuadros del clip, Claude escoge las mejores caras
// (ojos abiertos, expresión, bien encuadrada) y el dueño arma la portada con texto grande, la última
// palabra en el color de la marca. Sale en vertical (la del reel) y en 4:5 (para el feed).
// La vista previa de la app y el PNG usan el mismo CSS (public/portada.css).
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import * as editor from "./editor.js";
import * as diseno from "./diseno.js";
import { obtenerPlan } from "./estudio-reels.js";

const CSS = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../public/portada.css"), "utf8");
const MODELO = () => process.env.DELTA_MODELO_EDITOR || process.env.DELTA_MODELO_VIRALES || "claude-sonnet-5-5";
export const PLANTILLAS = { arriba: "Texto arriba", abajo: "Texto abajo", centro: "En medio", caja: "En caja de color", limpio: "Limpio" };
const N_CUADROS = 12, N_CARAS = 8;

const json = (t, d) => { try { return JSON.parse(t) ?? d; } catch { return d; } };
const texto = (x, max) => String(x ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const nombre = (ext) => `${crypto.randomBytes(12).toString("hex")}.${ext}`;
const ahora = () => new Date().toISOString();
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

let claudeFalso = null, cuadrosFalso = null, renderFalso = null;
export const _dePrueba = ({ claude, cuadros, render } = {}) => { claudeFalso = claude || null; cuadrosFalso = cuadros || null; renderFalso = render || null; };

/** Tamaño de letra de una línea para que quepa a lo ancho (lo mismo en la app). */
export function tamLinea(l) {
  const base = { chico: 66, grande: 128, enorme: 190 }[l.tam] || 128;
  return Math.max(40, Math.min(base, Math.floor(980 / (0.6 * Math.max(3, String(l.t).length)))));
}

/** El HTML de la portada (la última palabra va en <em>, con el color de la marca). */
export function portadaHtml({ lineas = [], plantilla = "arriba", color = "#FFD84D", foto = "", formato = "vertical" }) {
  const ls = lineas.filter((l) => l.t);
  const cuerpo = ls.map((l, j) => {
    let t = esc(l.t);
    if (j === ls.length - 1) { const p = t.split(" "); const u = p.pop(); t = `${p.length ? `${p.join(" ")} ` : ""}<em>${u}</em>`; }
    return `<span class="pt-l pt-${esc(l.tam)}" style="font-size:${tamLinea(l)}px">${t}</span>`;
  }).join("");
  return `<div class="ptd pt-${esc(PLANTILLAS[plantilla] ? plantilla : "arriba")}${formato === "feed" ? " pt-feed" : ""}" style="--pt-color:${/^#[0-9a-f]{6}$/i.test(color) ? color : "#FFD84D"}">${foto ? `<img class="pt-foto" src="${foto}" alt="">` : ""}<div class="pt-velo"></div><div class="pt-texto">${cuerpo}</div></div>`;
}

const limpiarLineas = (ls) => (Array.isArray(ls) ? ls : []).map((l) => ({ t: texto(l?.t ?? l?.texto, 40).replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, "").trim(), tam: ["chico", "grande", "enorme"].includes(l?.tam) ? l.tam : "grande" })).filter((l) => l.t).slice(0, 4);

/** Momentos del clip crudo repartidos entre lo que se quedó en el reel. */
export function momentosDeCaras(piezas, n = N_CUADROS) {
  const total = piezas.reduce((s, p) => s + (p.b - p.a), 0);
  if (!total) return [];
  const out = [];
  for (let j = 0; j < n; j++) {
    let t = (total * (j + 0.5)) / n;
    for (const p of piezas) { const d = p.b - p.a; if (t <= d) { out.push(Math.round((p.a + Math.min(d - 0.05, Math.max(0.05, t))) * 100) / 100); break; } t -= d; }
  }
  return out;
}

async function sacarCuadro(original, t) {
  const f = nombre("jpg"), chica = nombre("jpg");
  const r = await editor._correr(["-ss", t.toFixed(2), "-i", original, "-frames:v", "1", "-filter_complex", "[0:v]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,setsar=1,split[a][b];[b]scale=270:-2[c]", "-map", "[a]", "-q:v", "3", path.join(editor.CARPETA, f), "-map", "[c]", "-frames:v", "1", "-q:v", "5", path.join(editor.CARPETA, chica)], { espera: 60e3 });
  if (r.codigo !== 0 || !fs.existsSync(path.join(editor.CARPETA, f))) { for (const x of [f, chica]) fs.rmSync(path.join(editor.CARPETA, x), { force: true }); return null; }
  return { f, chica: fs.existsSync(path.join(editor.CARPETA, chica)) ? chica : f, t };
}

const ESQUEMA = {
  type: "object",
  properties: {
    mejores: { type: "array", items: { type: "integer" }, description: `Números de los cuadros (0 a ${N_CUADROS - 1}) que sirven de portada, de la mejor a la peor, máx. ${N_CARAS}. Buenos: ojos abiertos, cara expresiva o sonriendo, boca cerrada o a medio gesto natural, nítida, sin manos tapando la cara.` },
  },
  required: ["mejores"],
  additionalProperties: false,
};

async function elegir(chicas) {
  if (claudeFalso) return claudeFalso({ chicas });
  const claude = new Anthropic();
  const r = await claude.messages.create({
    model: MODELO(),
    max_tokens: 600,
    system: "Eres editora de fotos para portadas de reels. Escoges los cuadros donde la persona sale mejor para la portada.",
    tools: [{ name: "elegir_caras", description: "Entrega los mejores cuadros", input_schema: ESQUEMA }],
    tool_choice: { type: "auto" },
    messages: [{ role: "user", content: [
      ...chicas.flatMap((b, j) => [{ type: "text", text: `Cuadro ${j}:` }, { type: "image", source: { type: "base64", media_type: "image/jpeg", data: b.toString("base64") } }]),
      { type: "text", text: "Entrega tu elección solo llamando a la herramienta elegir_caras." },
    ] }],
  });
  const b = r.content.find((x) => x.type === "tool_use");
  return b?.input || { mejores: [] };
}

const guardar = (id, p) => editor.poner(id, { portada: JSON.stringify(p) });

/** Busca las mejores caras del reel. Regresa enseguida; el trabajo va en la fila del editor. */
export function buscarCaras(id) {
  const r = editor.fila(id);
  if (!r) throw new Error("Ese reel ya no está");
  if (!editor.existe(r.original)) throw new Error(`El clip crudo solo se guarda ${editor.DIAS_ORIGINAL} días y el de este reel ya se borró.`);
  if (!r.edicion) throw new Error("Espera a que DELTA termine de editar el reel.");
  if (editor.enProceso(`p${r.id}`)) throw new Error("DELTA ya está buscando tus caras.");
  const previa = json(r.portada, {});
  const plan = json(r.plan, {});
  guardar(r.id, { ...previa, estado: "buscando", error: null, lineas: previa.lineas?.length ? previa.lineas : plan.portada?.length ? plan.portada : editor.lineasDe(plan.gancho_pantalla || r.titulo || ""), color: previa.color || r.color, plantilla: previa.plantilla || "arriba", feed: previa.feed !== false });
  const tarea = editor.registrar(`p${r.id}`, async () => {
    const viejas = (previa.caras || []).flatMap((c) => [c.f, c.chica]);
    try {
      const fresca = editor.fila(id);
      const l = editor.linea({ palabras: json(fresca.palabras, []), ed: json(fresca.edicion, {}), duracion: fresca.duracion_original });
      const tiempos = momentosDeCaras(l.piezas);
      const caras = [];
      for (const t of tiempos) {
        const c = cuadrosFalso ? await cuadrosFalso(t) : await sacarCuadro(editor.existe(fresca.original), t);
        if (c) caras.push(c);
      }
      if (!caras.length) throw new Error("No pude sacar cuadros del video.");
      let orden = caras.map((_, j) => j);
      if (process.env.ANTHROPIC_API_KEY || claudeFalso) {
        try {
          const e = await elegir(caras.map((c) => fs.readFileSync(path.join(editor.CARPETA, c.chica))));
          const buenos = [...new Set((e.mejores || []).map(Number).filter((n) => n >= 0 && n < caras.length))];
          if (buenos.length) orden = [...buenos, ...orden.filter((n) => !buenos.includes(n))];
        } catch (err) { console.error("[portadas] claude", err.message); }
      }
      const quedan = orden.slice(0, N_CARAS).map((n) => caras[n]);
      for (const c of caras) if (!quedan.includes(c)) for (const f of [c.f, c.chica]) { const p = editor.ruta(f); if (p) fs.rmSync(p, { force: true }); }
      for (const f of viejas) { const p = editor.ruta(f); if (p) fs.rmSync(p, { force: true }); }
      const actual = json(editor.fila(id)?.portada, {});
      guardar(id, { ...actual, estado: "listo", error: null, caras: quedan, cara: 0, creada: ahora() });
    } catch (e) {
      console.error("[portadas]", id, e.message);
      const actual = json(editor.fila(id)?.portada, {});
      guardar(id, { ...actual, estado: "error", error: texto(e.message || "No pude buscar tus caras.", 300) });
    }
  });
  return { ...editor.obtener(r.id), _tarea: tarea };
}

/** Guarda lo que el dueño eligió (cara, palabras, color, plantilla). */
export function cambiar(id, { cara, lineas, color, plantilla, feed } = {}) {
  const r = editor.fila(id);
  if (!r) throw new Error("Ese reel ya no está");
  const p = json(r.portada, {});
  if (cara !== undefined) { const n = Number(cara); if (Number.isInteger(n) && n >= 0 && n < (p.caras || []).length) p.cara = n; }
  if (lineas !== undefined) p.lineas = limpiarLineas(lineas);
  if (color !== undefined && /^#[0-9a-f]{6}$/i.test(String(color))) p.color = String(color).toUpperCase();
  if (plantilla !== undefined && PLANTILLAS[plantilla]) p.plantilla = plantilla;
  if (feed !== undefined) p.feed = Boolean(feed);
  guardar(r.id, p);
  return editor.obtener(r.id);
}

/** Hace los PNG de la portada (vertical y, si se pidió, 4:5). */
export async function hacer(id) {
  const r = editor.fila(id);
  if (!r) throw new Error("Ese reel ya no está");
  const p = json(r.portada, {});
  const cara = (p.caras || [])[p.cara ?? 0];
  const foto = cara && editor.existe(cara.f);
  if (!foto) throw new Error("Primero toca «Buscar mis caras» para escoger la foto.");
  if (!limpiarLineas(p.lineas).length) throw new Error("Escribe el texto de la portada.");
  if (!renderFalso && !diseno.puedeRenderizar()) throw new Error("El servidor no tiene el navegador para hacer la imagen.");
  const datos = `data:image/jpeg;base64,${fs.readFileSync(foto).toString("base64")}`;
  const base = { lineas: limpiarLineas(p.lineas), plantilla: p.plantilla, color: p.color || r.color, foto: datos };
  const hacerUno = async (formato, alto) => {
    if (renderFalso) return renderFalso({ ...base, formato });
    const { pngs } = await diseno.renderizar({ css: CSS, slides: [portadaHtml({ ...base, formato })], ancho: 1080, alto });
    return pngs[0];
  };
  const vertical = nombre("png");
  fs.writeFileSync(path.join(editor.CARPETA, vertical), await hacerUno("vertical", 1920));
  let feed = null;
  if (p.feed !== false) { feed = nombre("png"); fs.writeFileSync(path.join(editor.CARPETA, feed), await hacerUno("feed", 1350)); }
  for (const f of [p.vertical, p.feed_archivo]) { const x = editor.ruta(f); if (x) fs.rmSync(x, { force: true }); }
  guardar(r.id, { ...json(editor.fila(id).portada, {}), vertical, feed_archivo: feed, hecha: ahora() });
  return editor.obtener(r.id);
}

/** Las miniaturas del Instagram del cliente (del Plan de contenido) para ver cómo queda en el perfil. */
export function perfil(clienteId) {
  try {
    const d = obtenerPlan(clienteId).datos;
    if (!d) return { imagenes: [], cuenta: null };
    const lista = [...(d.mejores || []), ...(d.peores || [])].filter((x) => x.imagen).sort((a, b) => String(b.fecha || "").localeCompare(String(a.fecha || "")));
    return { imagenes: lista.slice(0, 8).map((x) => x.imagen), cuenta: typeof d.cuenta === "string" ? d.cuenta : d.cuenta?.usuario || d.cuenta?.username || null };
  } catch { return { imagenes: [], cuenta: null }; }
}
