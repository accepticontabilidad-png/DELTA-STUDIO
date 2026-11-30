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
analizador._dePrueba({
  calificar: async (ctx) => {
    llamadas.push(ctx);
    return {
      veredicto: "Buen gancho, oferta floja.",
      dimensiones: { gancho: { calificacion: 5, comentario: "Detiene" }, mensaje: { calificacion: 4, comentario: "Claro" }, oferta: { calificacion: 2, comentario: "No hay oferta" }, llamada: { calificacion: 3, comentario: "Débil" }, confianza: { calificacion: 9, comentario: "Doctor real" } },
      lo_bueno: ["La foto"],
      corregir: [{ que: "Sin oferta", como: "Pon revisión gratis", prioridad: "baja" }, { que: "CTA", como: "Escríbenos por WhatsApp", prioridad: "alta" }],
      ganchos: ["a", "b", "c", "d"],
      texto_mejorado: "Texto nuevo",
      publico: "Mamás de Puebla",
      primeros_segundos: "Se ve la clínica",
      riesgos: [],
    };
  },
});

const c = agencia.crearCliente({ nombre: "Clínica Sonrisa" });
db.prepare("INSERT INTO meta_fotos (cliente_id, fecha, datos) VALUES (?, '2026-11-01', ?)").run(c.id, JSON.stringify({ anuncios: { campanas: [{ nombre: "WhatsApp limpieza", gasto: 1000, conversaciones: 50 }] } }));

test("califica una imagen: promedio de las 5, ordena qué corregir y guarda miniatura", async () => {
  const a = await analizador.analizar({ tipo: "imagen", cuadros: [`data:image/jpeg;base64,${jpg}`], cliente: "Clínica Sonrisa", nombre: "Post limpieza", texto_anuncio: "Agenda hoy" });
  assert.equal(a.cliente, "Clínica Sonrisa");
  // 5,4,2,3 y 9→5: (5+4+2+3+5)/5 = 3.8
  assert.equal(a.calificacion, 3.8);
  assert.equal(a.nivel, "amarillo");
  assert.equal(a.dimensiones.find((d) => d.clave === "confianza").calificacion, 5);
  assert.deepEqual(a.corregir.map((x) => x.prioridad), ["alta", "baja"]);
  assert.equal(a.ganchos.length, 3);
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
