import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "delta-rd-"));
process.env.ZONA_HORARIA = "America/Mexico_City";
delete process.env.ANTHROPIC_API_KEY;
delete process.env.APIFY_TOKEN;
await import("../server/db.js");
const agencia = await import("../server/agencia.js");
const radar = await import("../server/radar.js");

const DIA = 864e5;
const hace = (d) => Math.floor((Date.now() - d * DIA) / 1000);
const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(300, 7)]);

// Lo que regresa el actor de Apify (mezcla de camelCase y guion bajo, como en la vida real)
const ITEMS = [
  { adArchiveID: "111", pageName: "Dental Rival", startDate: hace(200), isActive: true, collationId: "c1", collationCount: 3, publisherPlatform: ["FACEBOOK", "INSTAGRAM"],
    snapshot: { body: { text: "¿Te sangran las encías? Agenda tu valoración" }, title: "Valoración", cta_text: "Enviar mensaje", display_format: "IMAGE", images: [{ original_image_url: "https://scontent.fbcdn.net/a.jpg" }] } },
  { adArchiveID: "112", pageName: "Dental Rival", startDate: hace(150), isActive: true, collationId: "c1", collationCount: 3,
    snapshot: { body: { text: "Copia del mismo" }, images: [] } },
  { adArchiveID: "222", pageName: "Otra Clínica", startDate: hace(100), isActive: true,
    snapshot: { body: { text: "{{product.brand}}" }, cards: [{ body: "Blanqueamiento en 1 hora", video_preview_image_url: "https://scontent.fbcdn.net/b.jpg", video_hd_url: "https://video.fbcdn.net/b.mp4" }], displayFormat: "VIDEO" } },
  { adArchiveID: "333", pageName: "Nuevo", startDate: hace(20), isActive: true, snapshot: { body: { text: "Muy nuevo" } } },
  { adArchiveID: "444", pageName: "Apagado", startDate: hace(300), isActive: false, snapshot: { body: { text: "Ya no corre" } } },
  { error: "no ads", url: "https://www.facebook.com/x" },
];

let apifyLlamadas = [];
let estadoRun = "RUNNING";
radar._dePrueba({
  apify: async (ruta, op = {}) => {
    apifyLlamadas.push({ ruta, body: op.body ? JSON.parse(op.body) : null });
    if (ruta.startsWith("/acts/")) return { data: { id: "run1" } };
    if (ruta.startsWith("/actor-runs/")) return { data: { status: estadoRun, defaultDatasetId: "ds1", usageTotalUsd: 0.12 } };
    if (ruta.startsWith("/datasets/")) return ITEMS;
    throw new Error("ruta rara " + ruta);
  },
  bajar: async () => jpg,
  explicar: async ({ anuncios }) => ({
    anuncios: anuncios.map((a, i) => ({ n: i + 1, por_que_funciona: `Funciona ${a.ad_id}`, gancho: "Pregunta de dolor", angulo: "Miedo", oferta: "Valoración", idea_para_cliente: "Haz uno igual" })),
    patrones: { resumen: "Preguntan por el dolor.", repetir: ["Pregunta", "Doctor real"], hueco: "Nadie usa testimonios" },
  }),
});

const c = agencia.crearCliente ? agencia.crearCliente({ nombre: "Clínica Sonrisa", industria: "Dental" }) : null;
const clienteId = c?.id ?? agencia.clienteRequerido("Clínica Sonrisa").id;

test("limpia lo que se escribe como competidor", () => {
  assert.equal(radar.limpiarFuente("facebook.com/DentalRival"), "https://facebook.com/DentalRival");
  assert.equal(radar.limpiarFuente("https://www.instagram.com/dentalrival/"), "dentalrival");
  assert.equal(radar.limpiarFuente("@dentista puebla"), "dentista puebla");
  assert.throws(() => radar.limpiarFuente("https://google.com/x"), /Facebook/);
  assert.throws(() => radar.limpiarFuente(""), /link/);
  assert.match(radar.urlBusqueda("dentista puebla"), /country=MX&q=dentista%20puebla/);
  assert.equal(radar.urlBusqueda("https://www.facebook.com/x"), "https://www.facebook.com/x");
});

test("elige solo activos con 90+ días, uno por creativo, los más viejos primero", () => {
  const e = radar.elegir(ITEMS);
  assert.deepEqual(e.map((a) => a.ad_id), ["111", "222"]);
  assert.equal(e[0].variantes, 3);
  assert.equal(e[0].dias, 200);
  assert.deepEqual(e[0].plataformas, ["facebook", "instagram"]);
  assert.equal(e[1].texto, "Blanqueamiento en 1 hora", "sin plantillas de catálogo");
  assert.equal(e[1].formato, "video");
  assert.equal(e[1].video_url, "https://video.fbcdn.net/b.mp4");
});

test("sin llave de Apify avisa dónde ponerla", async () => {
  radar._dePrueba({ explicar: null });
  await assert.rejects(radar.buscar({ cliente: clienteId }), /APIFY_TOKEN/);
});

test("búsqueda completa: Apify → filtra → Claude → tablero", async () => {
  // volver a poner los falsos
  radar._dePrueba({
    apify: async (ruta, op = {}) => {
      apifyLlamadas.push({ ruta, body: op.body ? JSON.parse(op.body) : null });
      if (ruta.startsWith("/acts/")) return { data: { id: "run1" } };
      if (ruta.startsWith("/actor-runs/")) return { data: { status: estadoRun, defaultDatasetId: "ds1", usageTotalUsd: 0.12 } };
      if (ruta.startsWith("/datasets/")) return ITEMS;
      throw new Error("ruta rara");
    },
    bajar: async () => jpg,
    explicar: async ({ anuncios }) => ({
      anuncios: anuncios.map((a, i) => ({ n: i + 1, por_que_funciona: `Funciona ${a.ad_id}`, gancho: "Pregunta", angulo: "Miedo", oferta: "Valoración", idea_para_cliente: "Haz uno igual" })),
      patrones: { resumen: "Preguntan por el dolor.", repetir: ["Pregunta", "Doctor real"], hueco: "Nadie usa testimonios" },
    }),
  });
  await assert.rejects(radar.buscar({ cliente: clienteId }), /competencia/, "sin competidores no busca");
  radar.agregarCompetidor({ cliente: clienteId, fuente: "https://www.facebook.com/DentalRival" });
  radar.agregarCompetidor({ cliente: clienteId, fuente: "blanqueamiento puebla" });
  radar.agregarCompetidor({ cliente: clienteId, fuente: "blanqueamiento puebla" }); // repetido no cuenta
  assert.equal(radar.competidores(clienteId).length, 2);

  apifyLlamadas = [];
  const b = await radar.buscar({ cliente: clienteId });
  assert.equal(b.estado, "buscando");
  const arranque = apifyLlamadas.find((x) => x.ruta.startsWith("/acts/apify~facebook-ads-scraper/runs"));
  assert.equal(arranque.body.startUrls.length, 2);
  assert.equal(arranque.body.activeStatus, "active");
  assert.match(arranque.body.onlyAdsOlderThan, /^\d{4}-\d{2}-\d{2}$/);
  await assert.rejects(radar.buscar({ cliente: clienteId }), /en curso/);

  estadoRun = "SUCCEEDED";
  const fin = await radar.terminar(b.id, { status: "SUCCEEDED", defaultDatasetId: "ds1", usageTotalUsd: 0.12 });
  assert.equal(fin.estado, "lista");
  assert.equal(fin.aprobados, 2);
  assert.equal(fin.encontrados, 5);
  assert.equal(fin.costo_usd, 0.12);

  const t = radar.tablero(clienteId);
  assert.equal(t.tablero.length, 0);
  assert.equal(t.encontrados.length, 2);
  assert.equal(t.patrones.hueco, "Nadie usa testimonios");
  const [a] = t.encontrados;
  assert.equal(a.ad_id, "111");
  assert.equal(a.analisis.por_que_funciona, "Funciona 111");
  assert.equal(a.biblioteca_url, "https://www.facebook.com/ads/library/?id=111");
  assert.ok(radar.miniatura(a.id), "guarda la miniatura");

  radar.guardar(a.id, true);
  const t2 = radar.tablero(clienteId);
  assert.equal(t2.tablero.length, 1);
  assert.equal(t2.encontrados.length, 1);

  // Otra búsqueda no duplica y conserva el tablero
  const b2 = await radar.buscar({ cliente: clienteId });
  await radar.terminar(b2.id, { status: "SUCCEEDED", defaultDatasetId: "ds1" });
  const t3 = radar.tablero(clienteId);
  assert.equal(t3.tablero.length + t3.encontrados.length, 2);
  assert.equal(t3.tablero[0].ad_id, "111");

  const r = radar.resumen(clienteId);
  assert.equal(r.en_tablero.length, 1);
  assert.equal(r.patrones.resumen, "Preguntan por el dolor.");

  radar.borrar(t3.encontrados[0].id);
  assert.equal(radar.tablero(clienteId).encontrados.length, 0);
});

test("si Apify falla queda el error a la vista", async () => {
  const otro = agencia.crearCliente ? agencia.crearCliente({ nombre: "Kardia" }) : null;
  const id = otro?.id ?? agencia.clienteRequerido("Kardia").id;
  radar.agregarCompetidor({ cliente: id, fuente: "cardiólogo" });
  estadoRun = "FAILED";
  const b = await radar.buscar({ cliente: id });
  radar.seguir(b.id, { cada: 5 });
  await new Promise((ok) => setTimeout(ok, 3100));
  const t = radar.tablero(id);
  assert.equal(t.ultima.estado, "error");
  assert.match(t.ultima.error, /Apify/);
});

test("máximo de competidores y quitar", () => {
  const otro = agencia.crearCliente ? agencia.crearCliente({ nombre: "Lleno" }) : null;
  const id = otro?.id ?? agencia.clienteRequerido("Lleno").id;
  for (let i = 0; i < radar.MAX_COMPETIDORES; i++) radar.agregarCompetidor({ cliente: id, fuente: `comp ${i}` });
  assert.throws(() => radar.agregarCompetidor({ cliente: id, fuente: "uno más" }), /Máximo/);
  const [x] = radar.competidores(id);
  assert.equal(radar.quitarCompetidor(x.id).length, radar.MAX_COMPETIDORES - 1);
});

test("reconoce una llave de Apify mal pegada", () => {
  assert.equal(radar.llaveRara("apify_api_fpHt...p4Jz"), true, "la versión con puntos que se ve en pantalla");
  assert.equal(radar.llaveRara("apify_api_ abc"), true);
  assert.equal(radar.llaveRara("apify_api_" + "a1B2".repeat(9)), false);
  assert.equal(radar.llaveRara(""), false, "sin llave es otro aviso");
});
