import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "delta-er-"));
process.env.ZONA_HORARIA = "America/Mexico_City";
delete process.env.ANTHROPIC_API_KEY;
await import("../server/db.js");
const { db } = await import("../server/db.js");
const agencia = await import("../server/agencia.js");
const editor = await import("../server/editor.js");
await import("../server/virales.js");
const meta = await import("../server/meta.js");
const contenido = await import("../server/contenido.js");
const er = await import("../server/estudio-reels.js");

const c = agencia.crearCliente({ nombre: "Kardia Estudio" });
const otro = agencia.crearCliente({ nombre: "Otro Cliente" });

test("la ficha de marca se guarda por cliente, recorta y se vuelve texto para Claude", () => {
  assert.equal(er.textoFicha(c.id), "");
  const f = er.guardarFicha(c.id, { quien: "Cardiólogo en Puebla", frases: "Tu corazón no espera\nCuídate hoy", raro: "no se guarda", tono: "x".repeat(900) });
  assert.equal(f.datos.quien, "Cardiólogo en Puebla");
  assert.equal(f.datos.tono.length, er.CAMPOS_FICHA.tono.largo);
  assert.equal(f.datos.raro, undefined);
  assert.ok(f.llena);
  // Guardar un campo no borra los demás
  er.guardarFicha(c.id, { metas: "Más citas" });
  const t = er.textoFicha(c.id);
  assert.match(t, /FICHA DE MARCA/);
  assert.match(t, /Cardiólogo en Puebla/);
  assert.match(t, /Más citas/);
  assert.equal(er.textoFicha(otro.id), "");
});

test("el borrador de la ficha usa Claude, no la guarda y respeta lo que ya está", async () => {
  er._dePrueba({ claude: async ({ nombre }) => (nombre === "entregar_ficha" ? { quien: "", publico: "Adultos de 40+", metas: "", historias: "", frases: "", tono: "Cercano", evitar: "", cta: "" } : null) });
  const b = await er.borradorFicha(c.id);
  assert.equal(b.borrador.quien, "Cardiólogo en Puebla", "si Claude lo deja vacío se queda lo que había");
  assert.equal(b.borrador.publico, "Adultos de 40+");
  assert.equal(er.fichaMarca(c.id).datos.publico, "", "el borrador no se guarda solo");
  er._dePrueba({});
});

test("el calendario junta piezas, reels, ganchos, guiones y tomas en su día local", () => {
  contenido.crearContenido({ cliente: c.id, titulo: "Reel de presión", formato: "reel", red: "instagram", etapa: "planeado", publicar: "2026-12-10" });
  contenido.crearContenido({ cliente: c.id, titulo: "Otro mes", formato: "reel", red: "instagram", etapa: "planeado", publicar: "2027-01-03" });
  // 2026-12-15 02:00 UTC es 14 de diciembre en la Ciudad de México
  db.prepare("INSERT INTO reels_editados (cliente_id, titulo, estilo, estado, creado, duracion_final, ganchos) VALUES (?,?,?,?,?,?,?)")
    .run(c.id, "Mitos del colesterol", "clasico", "listo", "2026-12-15T02:00:00.000Z", 31, JSON.stringify({ estado: "listo", terminado: "2026-12-16T18:00:00.000Z", versiones: [{ nombre: "Dato fuerte" }, { nombre: "Pregunta" }] }));
  db.prepare("INSERT INTO tomas (cliente_id, tipo, descripcion, estado, archivo, creado) VALUES (?,?,?,?,?,?)").run(c.id, "lugar", "Consultorio", "lista", "x.clip", "2026-12-20T17:00:00.000Z");
  db.prepare("INSERT INTO reels_editados (cliente_id, titulo, estilo, estado, creado) VALUES (?,?,?,?,?)").run(otro.id, "De otro", "clasico", "listo", "2026-12-15T18:00:00.000Z");
  const cal = er.calendario({ mes: "2026-12", cliente: c.id });
  const por = (t) => cal.items.filter((i) => i.tipo === t);
  assert.deepEqual(por("pieza").map((i) => i.dia), ["2026-12-10"]);
  assert.deepEqual(por("reel").map((i) => i.dia), ["2026-12-14"]);
  assert.deepEqual(por("ganchos").map((i) => [i.dia, i.detalle]), [["2026-12-16", "Prueba de 3 ganchos: Dato fuerte, Pregunta"]]);
  assert.deepEqual(por("toma").map((i) => i.dia), ["2026-12-20"]);
  assert.equal(cal.totales.reels, 1, "solo los del cliente elegido");
  assert.equal(er.calendario({ mes: "2026-12" }).totales.reels, 2);
});

test("la biblioteca de tomas guarda el clip, saca miniatura, clasifica y busca por etiquetas", async () => {
  const jpg = `data:image/jpeg;base64,${Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(200, 1)]).toString("base64")}`;
  er._dePrueba({
    abrir: async () => ({ duracion: 12.4, cuadros: [jpg, jpg] }),
    claude: async ({ nombre }) => (nombre === "clasificar_toma" ? { tipo: "camara", descripcion: "Doctor con bata blanca en su consultorio", etiquetas: ["bata blanca", "consultorio", "escritorio"] } : null),
  });
  const tmp = path.join(os.tmpdir(), `toma-${Date.now()}.mov`);
  fs.writeFileSync(tmp, Buffer.alloc(5000, 3));
  const t = await er.subirToma({ archivo: tmp, cliente: c.id, nombre: "IMG_0001.MOV" });
  assert.ok(!fs.existsSync(tmp));
  assert.equal(t.estado, "lista");
  assert.equal(t.tipo, "camara");
  assert.equal(t.duracion, 12);
  assert.ok(er.archivoToma(t.id, "miniatura"));
  assert.equal(er.listarTomas({ cliente: c.id, buscar: "BATA consultorio" }).tomas.length, 1);
  assert.equal(er.listarTomas({ cliente: c.id, buscar: "playa" }).tomas.length, 0);
  assert.equal(er.listarTomas({ cliente: c.id }).por_tipo.camara, 1);
  assert.equal(er.cambiarToma(t.id, { tipo: "apoyo" }).tipo, "apoyo");
  assert.throws(() => er.cambiarToma(t.id, { tipo: "raro" }), /no válido/);
  const copia = er.copiaTemporal(t.id);
  assert.ok(fs.existsSync(copia.ruta));
  fs.rmSync(copia.ruta);
  er.borrarToma(t.id);
  assert.equal(er.archivoToma(t.id, "video"), null);
  er._dePrueba({});
});

test("la biblioteca no pasa del tope de espacio", async () => {
  process.env.BIBLIOTECA_MAX_GB = "0.000001";
  const tmp = path.join(os.tmpdir(), `toma-grande-${Date.now()}.mp4`);
  fs.writeFileSync(tmp, Buffer.alloc(20000, 1));
  await assert.rejects(er.subirToma({ archivo: tmp, cliente: c.id }), /Borra tomas viejas/);
  assert.ok(!fs.existsSync(tmp));
  delete process.env.BIBLIOTECA_MAX_GB;
});

test("el plan elige lo mejor y lo peor (sin juzgar lo recién publicado) y guarda el siguiente paso", async () => {
  const hace = (d) => new Date(Date.now() - d * 864e5).toISOString();
  const pubs = [
    { id: "a", fecha: hace(10), tipo: "reel", vistas: 50000, texto: "Mito 1", imagen: "https://scontent.cdninstagram.com/a.jpg" },
    { id: "b", fecha: hace(9), tipo: "reel", vistas: 300, texto: "Flop" },
    { id: "c", fecha: hace(8), tipo: "carrusel", vistas: 9000, texto: "Carrusel" },
    { id: "d", fecha: hace(7), tipo: "reel", vistas: 1200, texto: "Normal" },
    { id: "e", fecha: hace(0.5), tipo: "reel", vistas: 10, texto: "Recién" },
  ];
  const { mejores, peores } = er.elegirExtremos(pubs, { n: 2 });
  assert.deepEqual(mejores.map((p) => p.id), ["a", "c"]);
  assert.deepEqual(peores.map((p) => p.id), ["b", "d"]);

  meta._publicacionesDePrueba(async () => ({ conectado: true, cuenta: "@kardia", publicaciones: pubs }));
  er._bajarDePrueba(async () => new Response(Buffer.from([0xff, 0xd8, 0xff, 1, 2]), { headers: { "content-type": "image/jpeg" } }));
  er._dePrueba({ claude: async ({ nombre }) => (nombre === "entregar_plan" ? { resumen: "Los mitos funcionan.", publicaciones: [{ id: "a", por_que: "Rompe un mito", siguiente_paso: "Haz la parte 2" }], grabar: [{ titulo: "Mito 2", gancho: "Nadie te lo dice", por_que: "Por el de a" }] } : null) });
  const r = er.pedirPlan(c.id);
  assert.equal(r.estado, "leyendo");
  assert.throws(() => er.pedirPlan(c.id), /ya está armando/);
  await r._tarea;
  const p = er.obtenerPlan(c.id);
  assert.equal(p.estado, "listo", p.error);
  assert.equal(p.datos.mejores[0].siguiente_paso, "Haz la parte 2");
  assert.match(p.datos.mejores[0].imagen, /^data:image\/jpeg;base64,/);
  assert.equal(p.datos.mide, "vistas");
  assert.equal(p.datos.grabar[0].titulo, "Mito 2");
  assert.equal(er.resumenPlan(c.id).mejores[0].siguiente_paso, "Haz la parte 2");

  meta._publicacionesDePrueba(async () => ({ conectado: false, publicaciones: [] }));
  await er.pedirPlan(otro.id)._tarea;
  assert.match(er.obtenerPlan(otro.id).error, /no tiene su Instagram conectado/);
  meta._publicacionesDePrueba(null);
  er._dePrueba({});
});

test("el editor y el laboratorio de virales leen la ficha de marca", async () => {
  const virales = await import("../server/virales.js");
  const h = virales.habilidadesPara(agencia.obtenerCliente(c.id), "guion");
  assert.equal(h[0].nombre, "ficha-de-marca");
  assert.match(h[0].texto, /Cardiólogo/);
});
