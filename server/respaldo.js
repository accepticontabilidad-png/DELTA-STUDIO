// Respaldo de los datos de DELTA: una copia completa de la base (clientes, CRM, finanzas, agenda,
// tareas, contenido, ajustes…) que el dueño baja a su computadora. Los videos y fotos no van:
// pesan mucho y se pueden volver a generar o subir.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { db, getAjuste, setAjuste } from "./db.js";

function hoyLocal() {
  const zona = getAjuste("zona_horaria") || process.env.ZONA_HORARIA || "America/Mexico_City";
  try { return new Intl.DateTimeFormat("en-CA", { timeZone: zona }).format(new Date()); }
  catch { return new Date().toISOString().slice(0, 10); }
}

/** Arma la copia. Devuelve { nombre, datos } con la base comprimida (.db.gz). */
export function crearRespaldo() {
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "delta-respaldo-")), "delta.db");
  try {
    // VACUUM INTO saca una copia consistente aunque DELTA esté escribiendo en ese momento.
    db.prepare("VACUUM INTO ?").run(tmp);
    const datos = zlib.gzipSync(fs.readFileSync(tmp), { level: 9 });
    setAjuste("respaldo_ultimo", new Date().toISOString());
    return { nombre: `delta-respaldo-${hoyLocal()}.db.gz`, datos };
  } finally {
    fs.rmSync(path.dirname(tmp), { recursive: true, force: true });
  }
}

/** Para Ajustes: cuándo se bajó la última copia. */
export function estadoRespaldo() {
  return { ultimo: getAjuste("respaldo_ultimo") || null };
}
