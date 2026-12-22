import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { DatabaseSync } from "node:sqlite";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "delta-resp-"));
const await_db = await import("../server/db.js");
const { db } = await_db;
const respaldo = await import("../server/respaldo.js");

test("el respaldo trae toda la base y se puede abrir", () => {
  db.prepare("INSERT INTO tareas (titulo) VALUES (?)").run("Llamar a cliente");
  assert.equal(respaldo.estadoRespaldo().ultimo, null);
  const r = respaldo.crearRespaldo();
  assert.match(r.nombre, /^delta-respaldo-\d{4}-\d{2}-\d{2}\.db\.gz$/);
  const archivo = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "delta-resp-abrir-")), "copia.db");
  fs.writeFileSync(archivo, zlib.gunzipSync(r.datos));
  const copia = new DatabaseSync(archivo);
  assert.equal(copia.prepare("SELECT titulo FROM tareas").get().titulo, "Llamar a cliente");
  copia.close();
  assert.ok(respaldo.estadoRespaldo().ultimo);
});

test("la copia por correo no lleva contraseñas ni permisos", () => {
  const { setAjuste } = await_db;
  setAjuste("gmail_refresh", "secreto-gmail");
  setAjuste("meta_token", "secreto-meta");
  setAjuste("zona_horaria", "America/Mexico_City");
  const r = respaldo.crearRespaldo({ sinSecretos: true });
  const archivo = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "delta-resp-sin-")), "copia.db");
  fs.writeFileSync(archivo, zlib.gunzipSync(r.datos));
  const copia = new DatabaseSync(archivo);
  const claves = copia.prepare("SELECT clave FROM ajustes").all().map((x) => x.clave);
  assert.ok(!claves.includes("gmail_refresh") && !claves.includes("meta_token"));
  assert.ok(claves.includes("zona_horaria"));
  assert.equal(copia.prepare("SELECT titulo FROM tareas").get().titulo, "Llamar a cliente");
  copia.close();
  // La base de verdad sigue intacta
  assert.equal(db.prepare("SELECT valor FROM ajustes WHERE clave = 'gmail_refresh'").get().valor, "secreto-gmail");
});

test("sin Gmail conectado no intenta mandar la copia semanal", async () => {
  await respaldo.respaldoSemanalSiToca();
  assert.equal(respaldo.estadoRespaldo().correo.ultimo, null);
  await assert.rejects(respaldo.enviarRespaldoPorCorreo(), /conecte su Gmail/);
});
