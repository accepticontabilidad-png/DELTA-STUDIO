import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "delta-ed-"));
process.env.ZONA_HORARIA = "America/Mexico_City";
delete process.env.ANTHROPIC_API_KEY;
delete process.env.ELEVENLABS_API_KEY;
await import("../server/db.js");
const agencia = await import("../server/agencia.js");
const editor = await import("../server/editor.js");
const contenido = await import("../server/contenido.js");

const hayFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
const cliente = agencia.crearCliente({ nombre: "Clínica Prueba Editor" });

// Un clip donde la persona repite el inicio, dice "corta" y luego lo dice bien
const P = (t, inicio, fin) => ({ t, inicio, fin });
const PALABRAS = [
  P("Hola,", 0.5, 0.8), P("hoy", 0.85, 1.0), P("te", 1.05, 1.15), P("cuento", 1.2, 1.5),
  P("corta,", 2.6, 2.9), P("otra", 3.0, 3.2), P("vez.", 3.25, 3.5),
  P("Hola,", 4.8, 5.1), P("hoy", 5.15, 5.3), P("te", 5.35, 5.45), P("cuento", 5.5, 5.8), P("tres", 5.85, 6.05), P("errores", 6.1, 6.5), P("de", 6.55, 6.6), P("la", 6.65, 6.7), P("piel.", 6.75, 7.1),
  P("El", 8.6, 8.7), P("primero", 8.75, 9.1), P("es", 9.15, 9.25), P("no", 9.3, 9.45), P("usar", 9.5, 9.75), P("bloqueador.", 9.8, 10.4),
];

test("junta palabras en frases por pausas y puntos", () => {
  const f = editor.frases(PALABRAS);
  assert.deepEqual(f.map((x) => x.texto), ["Hola, hoy te cuento", "corta, otra vez.", "Hola, hoy te cuento tres errores de la piel.", "El primero es no usar bloqueador."]);
});

test("sin Claude quita la toma repetida y el 'corta'", () => {
  const f = editor.frases(PALABRAS);
  assert.deepEqual(editor.tomasMalasSinClaude(f).sort(), [0, 1]);
});

test("los tramos quedan en la rejilla de cuadros y se unen los que casi se tocan", () => {
  const f = editor.frases(PALABRAS);
  const t = editor.tramos(f, [0, 1], 12);
  assert.equal(t.length, 2);
  for (const { a, b } of t) {
    assert.ok(Math.abs(a * 30 - Math.round(a * 30)) < 1e-9 && Math.abs(b * 30 - Math.round(b * 30)) < 1e-9);
    assert.ok(b > a);
  }
  assert.ok(t[0].a > 4.6 && t[0].a < 4.8);
  // Las palabras pasan a la línea de tiempo nueva: la primera que se queda empieza casi en 0
  const w = editor.palabrasEnReel(PALABRAS, t);
  assert.equal(w[0].t, "Hola,");
  assert.ok(w[0].inicio < 0.2);
  assert.equal(w.length, 15);
  assert.ok(w.at(-1).fin <= t.reduce((s, x) => s + x.b - x.a, 0) + 1e-6);
});

test("limpiarPlan nunca deja el reel vacío ni acepta frases que no existen", () => {
  const f = editor.frases(PALABRAS);
  assert.deepEqual(editor.limpiarPlan({ quitar: [0, 1, 2, 3] }, f).quitar, []);
  assert.deepEqual(editor.limpiarPlan({ quitar: [1, 99, "0"] }, f).quitar, [1, 0]);
  assert.equal(editor.limpiarPlan({ gancho_pantalla: "3 errores 🔥 de tu piel" }, f).gancho_pantalla, "3 errores  de tu piel");
});

test("los subtítulos .ass traen el estilo, el gancho y no dejan pasar llaves", () => {
  const w = [P("Tres", 0, 0.3), P("{errores}", 0.35, 0.7), P("de", 0.75, 0.8), P("piel", 0.85, 1.2)];
  const ass = editor.armarAss({ estilo: "resaltado", color: "#FF0080", palabras: w, gancho_texto: "Esto daña tu piel", duracion: 5 });
  assert.match(ass, /PlayResX: 1080/);
  assert.match(ass, /Style: Gancho/);
  assert.match(ass, /Esto daña tu piel/);
  assert.match(ass, /8000FF/); // el color de la marca en orden BGR
  assert.doesNotMatch(ass.split("[Events]")[1], /\{errores\}/);
  const sin = editor.armarAss({ estilo: "solo_cortes", palabras: w, gancho_texto: "", duracion: 5 });
  assert.doesNotMatch(sin, /Dialogue/);
  assert.equal(editor.estiloValido("raro"), "clasico");
  assert.equal(editor.colorValido("rojo"), "#FFD84D");
});

test("el filtro usa el fondo borroso solo para videos acostados", () => {
  assert.doesNotMatch(editor.filtro({ lista: [{ a: 0, b: 1 }], ancho: 1080, alto: 1920 }), /boxblur/);
  assert.match(editor.filtro({ lista: [{ a: 0, b: 1 }], ancho: 1920, alto: 1080 }), /boxblur/);
});

test("de clip crudo a reel: corta, pone subtítulos, guarda el estilo del cliente y va a Contenido", { skip: !hayFfmpeg && "no hay ffmpeg" }, async () => {
  // Clip de 12 s acostado con un tono (para que tenga audio)
  const crudo = path.join(os.tmpdir(), `crudo-${Date.now()}.mp4`);
  const r = spawnSync("ffmpeg", ["-hide_banner", "-y", "-f", "lavfi", "-i", "testsrc=size=640x360:rate=30:duration=12", "-f", "lavfi", "-i", "sine=frequency=440:duration=12", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-shortest", crudo]);
  assert.equal(r.status, 0, String(r.stderr).slice(-500));
  editor._dePrueba({ transcribir: async () => ({ palabras: PALABRAS }), claude: async ({ lista }) => ({ quitar: [0, 1], por_que: "Quité la toma repetida.", gancho_pantalla: "3 errores de tu piel", resaltar: ["errores"], titulo: "Errores de piel", caption: "Guarda esto" }) });
  const nuevo = await editor.crear({ archivo: crudo, cliente: cliente.id, estilo: "caja", color: "#22AA88", titulo: "" });
  assert.equal(nuevo.estado, "en_fila");
  assert.ok(!fs.existsSync(crudo), "el clip temporal se mueve a la carpeta del editor");
  await editor.procesar(nuevo.id);
  const listo = editor.obtener(nuevo.id);
  assert.equal(listo.estado, "listo", listo.error);
  assert.equal(listo.titulo, "Errores de piel");
  assert.equal(listo.plan.tomas_quitadas, 2);
  assert.ok(listo.duracion_final > 4.3 && listo.duracion_final < 4.8, String(listo.duracion_final));
  const mp4 = editor.archivo(listo.id, "video");
  const info = spawnSync("ffmpeg", ["-hide_banner", "-i", mp4]).stderr.toString();
  assert.match(info, /1080x1920/);
  assert.match(info, /Audio: aac/);
  assert.ok(editor.archivo(listo.id, "miniatura"));
  assert.deepEqual(editor.estiloDeCliente(cliente.id), { estilo: "caja", color: "#22AA88", gancho: true });

  // Rehacer con otro estilo no vuelve a llamar a Claude
  let llamadas = 0;
  editor._dePrueba({ transcribir: async () => { throw new Error("no debe oír otra vez"); }, claude: async () => { llamadas++; return {}; } });
  editor.rehacer(listo.id, { estilo: "minimal", gancho: false });
  await editor.procesar(listo.id);
  const otra = editor.obtener(listo.id);
  assert.equal(otra.estado, "listo", otra.error);
  assert.equal(otra.estilo, "minimal");
  assert.equal(llamadas, 0);

  const enCt = editor.mandarAContenido(listo.id);
  assert.ok(enCt.contenido_id);
  const pieza = contenido.listarContenido({ cliente: cliente.id }).piezas?.find?.((p) => p.id === enCt.contenido_id)
    || contenido.obtenerContenido?.(enCt.contenido_id);
  if (pieza) assert.equal(pieza.etapa, "cliente");

  editor.borrar(listo.id);
  assert.equal(editor.obtener(listo.id), null);
});

test("rechaza videos sin sonido", { skip: !hayFfmpeg && "no hay ffmpeg" }, async () => {
  editor._dePrueba({ transcribir: async () => ({ palabras: PALABRAS }) });
  const mudo = path.join(os.tmpdir(), `mudo-${Date.now()}.mp4`);
  spawnSync("ffmpeg", ["-hide_banner", "-y", "-f", "lavfi", "-i", "testsrc=size=320x240:rate=30:duration=2", "-c:v", "libx264", "-preset", "ultrafast", mudo]);
  await assert.rejects(editor.crear({ archivo: mudo, cliente: cliente.id }), /no tiene sonido/);
  assert.ok(!fs.existsSync(mudo));
});
