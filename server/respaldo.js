// Respaldo de los datos de DELTA: una copia completa de la base (clientes, CRM, finanzas, agenda,
// tareas, contenido, ajustes…). El dueño la baja desde Ajustes, y DELTA además se la manda sola
// cada semana a su Gmail. Los videos y fotos no van: pesan mucho y se pueden volver a generar o subir.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { db, getAjuste, setAjuste } from "./db.js";
import * as gmail from "./gmail.js";

const SEMANA = 7 * 24 * 3600e3;
const MAX_ADJUNTO = 20 * 1024 * 1024; // Gmail acepta hasta 25 MB por correo

function hoyLocal() {
  const zona = getAjuste("zona_horaria") || process.env.ZONA_HORARIA || "America/Mexico_City";
  try { return new Intl.DateTimeFormat("en-CA", { timeZone: zona }).format(new Date()); }
  catch { return new Date().toISOString().slice(0, 10); }
}

// Lo que no debe viajar por correo: permisos de Gmail, Hotmail, Meta, CRMs externos, sesiones abiertas.
// Si algún día se restaura desde el correo, basta con volver a conectar esas cuentas.
function quitarSecretos(archivo) {
  const c = new DatabaseSync(archivo);
  try {
    const hay = (t) => c.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
    if (hay("ajustes")) c.exec("DELETE FROM ajustes WHERE clave LIKE '%refresh%' OR clave LIKE '%token%' OR clave IN ('vapid_privada', 'huella_clave')");
    if (hay("meta_activos")) c.exec("UPDATE meta_activos SET token = NULL");
    if (hay("crm_fuentes")) c.exec("UPDATE crm_fuentes SET token = ''");
    for (const t of ["sesiones", "suscripciones_push", "macs"]) if (hay(t)) c.exec(`DELETE FROM ${t}`);
    c.exec("VACUUM");
  } finally { c.close(); }
}

/** Arma la copia. Devuelve { nombre, datos } con la base comprimida (.db.gz). */
export function crearRespaldo({ sinSecretos = false } = {}) {
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "delta-respaldo-")), "delta.db");
  try {
    // VACUUM INTO saca una copia consistente aunque DELTA esté escribiendo en ese momento.
    db.prepare("VACUUM INTO ?").run(tmp);
    if (sinSecretos) quitarSecretos(tmp);
    const datos = zlib.gzipSync(fs.readFileSync(tmp), { level: 9 });
    if (!sinSecretos) setAjuste("respaldo_ultimo", new Date().toISOString());
    return { nombre: `delta-respaldo-${hoyLocal()}.db.gz`, datos };
  } finally {
    fs.rmSync(path.dirname(tmp), { recursive: true, force: true });
  }
}

/** Manda la copia (sin contraseñas ni permisos) al Gmail conectado del dueño. */
export async function enviarRespaldoPorCorreo() {
  if (!gmail.gmailConectado()) throw new Error("Primero conecte su Gmail en Ajustes → Conectar Gmail.");
  const para = gmail.cuentaGmail();
  if (!para) throw new Error("No sé cuál es su Gmail; vuelva a conectarlo en Ajustes.");
  const r = crearRespaldo({ sinSecretos: true });
  const mb = (r.datos.length / 1048576).toFixed(1);
  if (r.datos.length > MAX_ADJUNTO) {
    await gmail.enviarCorreo({
      para, asunto: `Respaldo de DELTA ${hoyLocal()}: muy grande para correo`,
      cuerpo: `Tu copia de esta semana pesa ${mb} MB y no cabe en un correo. Bájala desde DELTA → Ajustes → Descargar respaldo.`,
    });
    setAjuste("respaldo_correo_ultimo", new Date().toISOString());
    return { enviado: false, para, mb: Number(mb) };
  }
  await gmail.enviarCorreo({
    para,
    asunto: `Respaldo de DELTA ${hoyLocal()}`,
    cuerpo: [
      "Hola, te dejo la copia semanal de tus datos de DELTA: clientes, CRM, ventas, finanzas, agenda, tareas y contenido.",
      "",
      "No la borres. Si algún día algo le pasa a DELTA, con este archivo se recupera todo (luego solo vuelves a conectar Gmail, Meta y los CRM, porque por seguridad sus permisos no viajan en el correo).",
      "",
      "— DELTA",
    ].join("\n"),
    adjunto: { nombre: r.nombre, datos: r.datos, tipo: "application/gzip" },
  });
  setAjuste("respaldo_correo_ultimo", new Date().toISOString());
  return { enviado: true, para, mb: Number(mb) };
}

export const correoSemanalActivo = () => getAjuste("respaldo_correo", "si") === "si";
export function activarCorreoSemanal(si) { setAjuste("respaldo_correo", si ? "si" : "no"); return estadoRespaldo(); }

/** Lo llama el vigilante: una vez por semana, si está activo y Gmail conectado. */
export async function respaldoSemanalSiToca() {
  if (!correoSemanalActivo() || !gmail.gmailConectado()) return;
  const ultimo = Date.parse(getAjuste("respaldo_correo_ultimo") || "") || 0;
  if (Date.now() - ultimo < SEMANA) return;
  // Si falla, no reintenta cada 30 s: espera un día.
  setAjuste("respaldo_correo_ultimo", new Date(Date.now() - SEMANA + 24 * 3600e3).toISOString());
  await enviarRespaldoPorCorreo();
}

/** Para Ajustes. */
export function estadoRespaldo() {
  return {
    ultimo: getAjuste("respaldo_ultimo") || null,
    correo: { activo: correoSemanalActivo(), gmail: gmail.gmailConectado() ? gmail.cuentaGmail() : null, ultimo: getAjuste("respaldo_correo_ultimo") || null },
  };
}
