import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { DatabaseSync } from "node:sqlite";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "delta-resp-"));
const { db } = await import("../server/db.js");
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
