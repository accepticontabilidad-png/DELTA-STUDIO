import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "delta-an-"));
process.env.ZONA_HORARIA = "America/Mexico_City";
delete process.env.ANTHROPIC_API_KEY;
const { db } = await import("../server/db.js");
const agencia = await import("../server/agencia.js");
const analizador = await import("../server/analizador.js");

// Un JPG mínimo (solo importa que empiece como JPG).
const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(300, 7)]).toString("base64");
const llamadas = [];
const reportes = [];
analizador._dePrueba({
  calificar: async (ctx) => {
    llamadas.push(ctx);
    return {
      titular: "Te está costando dinero: no dice qué hacer",
      resumen: "Buen gancho, pero nadie sabe cómo agendar.",
      dimensiones: {
        gancho: { calificacion: 5, explicacion: "Detiene", mejora: "Igual" },
        guion: { calificacion: 4, explicacion: "Claro", mejora: "Más corto" },
        llamada: { calificacion: 2, explicacion: "No hay", mejora: "Escríbenos por WhatsApp" },
        ritmo: { calificacion: 3, explicacion: "Lento", mejora: "Cortar intro" },
        visual: { calificacion: 9, explicacion: "Doctor real", mejora: "Subtítulos" },
      },
      publico: "Mamás de Puebla",
      primeros_segundos: "Se ve la clínica",
      riesgos: [],
    };
  },
  reportar: async (ctx) => {
    reportes.push(ctx);
    return { error_1: { titulo: "Pides cita sin decir cómo", texto: "Pon el WhatsApp." }, hooks: ["A", "B", "C", "D"], cta: "Agenda por WhatsApp", texto_mejorado: "Texto nuevo" };
  },
});

const c = agencia.crearCliente({ nombre: "Clínica Sonrisa" });
db.prepare("INSERT INTO meta_fotos (cliente_id, fecha, datos) VALUES (?, '2026-11-01', ?)").run(c.id, JSON.stringify({ anuncios: { campanas: [{ nombre: "WhatsApp limpieza", gasto: 1000, conversaciones: 50 }] } }));

test("califica una imagen: promedio de las 5, titular y miniatura", async () => {
  const a = await analizador.analizar({ tipo: "imagen", cuadros: [`data:image/jpeg;base64,${jpg}`], cliente: "Clínica Sonrisa", nombre: "Post limpieza", texto_anuncio: "Agenda hoy" });
  assert.equal(a.cliente, "Clínica Sonrisa");
  // 5,4,2,3 y 9→5: (5+4+2+3+5)/5 = 3.8
  assert.equal(a.calificacion, 3.8);
  assert.equal(a.nivel, "amarillo");
  assert.equal(a.dimensiones.find((d) => d.clave === "visual").calificacion, 5);
  assert.deepEqual(a.dimensiones.map((d) => d.clave), ["gancho", "guion", "llamada", "ritmo", "visual"]);
  assert.equal(a.dimensiones.find((d) => d.clave === "guion").nombre, "Mensaje", "en una imagen el guion se llama Mensaje");
  assert.equal(a.dimensiones.find((d) => d.clave === "llamada").mejora, "Escríbenos por WhatsApp");
  assert.match(a.titular, /costando dinero/);
  assert.equal(a.veredicto, a.titular);
  assert.equal(a.reporte, undefined, "el reporte llega hasta contestar las 4 preguntas");
  assert.equal(a.primeros_segundos, "", "una imagen no lleva 'primeros segundos'");
  assert.ok(a.miniatura_url);
  assert.ok(fs.existsSync(analizador.miniatura(a.id)));
  assert.match(llamadas.at(-1).funciono[0], /WhatsApp limpieza/, "usa lo que le funcionó al cliente");
  assert.equal(analizador.listar({ cliente: "Clínica Sonrisa" }).length, 1);
});

test("video: manda varios cuadros y la transcripción", async () => {
  const a = await analizador.analizar({ tipo: "video", cuadros: [jpg, jpg, jpg], transcripcion: "Hola, soy la doctora" });
  assert.equal(a.tipo, "video");
  assert.equal(a.cliente, null);
  assert.equal(llamadas.at(-1).cuadros.length, 3);
  assert.equal(llamadas.at(-1).transcripcion, "Hola, soy la doctora");
  assert.equal(a.primeros_segundos, "Se ve la clínica");
  assert.equal(a.dimensiones.find((d) => d.clave === "guion").nombre, "Guion");
});

test("reporte: con las 4 respuestas guarda el error #1, 3 ganchos y la nueva llamada", async () => {
  const [a] = analizador.listar({ cliente: "Clínica Sonrisa" });
  await assert.rejects(analizador.reporte(a.id, { objetivo: "otro", plataforma: "feed" }), /objetivo/);
  await assert.rejects(analizador.reporte(a.id, { objetivo: "cita" }), /dónde corre/);
  const r = await analizador.reporte(a.id, { objetivo: "cita", plataforma: "reels", publico: "Mamás de 30", oferta: "Limpieza $600" });
  assert.equal(r.reporte.error_1.titulo, "Pides cita sin decir cómo");
  assert.equal(r.reporte.hooks.length, 3);
  assert.equal(r.reporte.cta, "Agenda por WhatsApp");
  assert.deepEqual(r.respuestas, { objetivo: "cita", plataforma: "reels", publico: "Mamás de 30", oferta: "Limpieza $600" });
  assert.equal(r.calificacion, 3.8, "el diagnóstico no cambia");
  assert.ok(reportes.at(-1).imagen, "manda la miniatura del anuncio");
  assert.equal(analizador.obtener(a.id).reporte.cta, "Agenda por WhatsApp", "queda guardado");
  await assert.rejects(analizador.reporte(99999, { objetivo: "cita", plataforma: "feed" }), /No existe/);
});

test("rechaza lo que no es imagen, demasiados cuadros o nada", async () => {
  await assert.rejects(analizador.analizar({ tipo: "imagen", cuadros: [] }), /Sube la imagen/);
  await assert.rejects(analizador.analizar({ tipo: "imagen", cuadros: [Buffer.alloc(300, 1).toString("base64")] }), /JPG, PNG o WEBP/);
  await assert.rejects(analizador.analizar({ tipo: "video", cuadros: Array(7).fill(jpg) }), /Máximo 6/);
  await assert.rejects(analizador.analizar({ tipo: "imagen", cuadros: [jpg], cliente: "No existe" }));
});

test("borrar quita el análisis y su miniatura", async () => {
  const [a] = analizador.listar();
  const archivo = analizador.miniatura(a.id);
  analizador.borrar(a.id);
  assert.equal(analizador.obtener(a.id), null);
  assert.equal(fs.existsSync(archivo), false);
  assert.throws(() => analizador.borrar(a.id), /No existe/);
});
