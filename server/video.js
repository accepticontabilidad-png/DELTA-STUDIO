// Videos que el navegador no puede abrir (HEVC/H.265 del iPhone, ProRes, MOV raros, videos muy pesados):
// el servidor los abre con ffmpeg, saca los cuadros como JPG y el audio como MP3 chiquito para transcribir.
// El archivo se guarda solo mientras se procesa y se borra al terminar.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";

export const MAX_SUBIDA = 400 * 1024 * 1024; // 400 MB: un video de iPhone en 4K de ~1 minuto
const FFMPEG = () => process.env.FFMPEG_PATH || "ffmpeg";
const ESPERA_MS = 90_000;

let hayFfmpeg = null;
export function ffmpegListo() {
  if (hayFfmpeg === null) {
    try { hayFfmpeg = spawnSync(FFMPEG(), ["-version"], { timeout: 5000 }).status === 0; } catch { hayFfmpeg = false; }
  }
  return hayFfmpeg;
}
export const _dePrueba = ({ ffmpeg } = {}) => { hayFfmpeg = ffmpeg ?? null; };

/** Corre ffmpeg y regresa lo que escribe en la salida (Buffer) y sus avisos (texto). */
function correr(args, { max = 20 * 1024 * 1024 } = {}) {
  return new Promise((ok, mal) => {
    const p = spawn(FFMPEG(), ["-hide_banner", "-nostdin", ...args], { stdio: ["ignore", "pipe", "pipe"] });
    const partes = [];
    let largo = 0, err = "";
    const reloj = setTimeout(() => p.kill("SIGKILL"), ESPERA_MS);
    p.stdout.on("data", (d) => { largo += d.length; if (largo <= max) partes.push(d); else p.kill("SIGKILL"); });
    p.stderr.on("data", (d) => { if (err.length < 20000) err += d; });
    p.on("error", (e) => { clearTimeout(reloj); mal(e); });
    p.on("close", (codigo) => { clearTimeout(reloj); ok({ codigo, salida: Buffer.concat(partes), avisos: err }); });
  });
}

/** Guarda lo que manda el navegador en un archivo temporal, sin pasar de MAX_SUBIDA. */
export function recibirArchivo(req) {
  return new Promise((ok, mal) => {
    const ruta = path.join(os.tmpdir(), `delta-video-${crypto.randomBytes(8).toString("hex")}`);
    const f = fs.createWriteStream(ruta, { mode: 0o600 });
    let largo = 0, roto = false;
    const fallar = (e) => { if (roto) return; roto = true; f.destroy(); fs.rmSync(ruta, { force: true }); mal(e); };
    req.on("data", (d) => {
      largo += d.length;
      if (largo > MAX_SUBIDA) { fallar(new Error(`El video pesa más de ${MAX_SUBIDA / 1048576} MB. Recórtalo o expórtalo en 1080p.`)); req.resume(); }
    });
    req.on("error", fallar);
    f.on("error", fallar);
    f.on("finish", () => { if (!roto) ok({ ruta, largo }); });
    req.pipe(f);
  });
}

/** Duración en segundos según ffmpeg (0 si no la dice). */
function duracionDe(avisos) {
  const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(avisos);
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : 0;
}

/** Los mismos momentos que toma el navegador: el segundo 0 y repartidos a lo largo del video. */
export function momentos(dur, max = 6) {
  const n = Math.min(max, dur < 4 ? 2 : dur < 10 ? 4 : 6);
  if (!dur) return [0];
  return [0.05, ...Array.from({ length: n - 1 }, (_, i) => Math.max(0.1, Math.min(dur - 0.2, (dur * (i + 1)) / n)))];
}

/**
 * Abre el video con ffmpeg.
 * cuadros: si se sacan los cuadros (JPG, lado mayor 768 px). audio: si se saca el audio (MP3 mono).
 */
export async function abrirVideo(ruta, { cuadros = true, audio = true, max_cuadros = 6 } = {}) {
  if (!ffmpegListo()) throw new Error("El servidor no tiene ffmpeg para abrir este video.");
  const info = await correr(["-i", ruta], { max: 0 });
  const duracion = duracionDe(info.avisos);
  if (!/Stream #.*Video:/.test(info.avisos)) throw new Error("No encontré imagen en ese archivo. ¿Seguro que es un video?");

  const lista = [];
  if (cuadros) {
    // Lado mayor a 768 px; ffmpeg ya gira los videos verticales del celular.
    const escala = "scale='if(gt(iw,ih),min(768,iw),-2)':'if(gt(iw,ih),-2,min(768,ih))'";
    for (const t of momentos(duracion, max_cuadros)) {
      const r = await correr(["-ss", t.toFixed(2), "-i", ruta, "-frames:v", "1", "-vf", escala, "-q:v", "5", "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1"], { max: 1.4 * 1024 * 1024 });
      if (r.codigo === 0 && r.salida.length > 100) lista.push(`data:image/jpeg;base64,${r.salida.toString("base64")}`);
    }
    if (!lista.length) throw new Error("No pude sacar imágenes de ese video.");
  }

  let mp3 = null;
  if (audio && /Stream #.*Audio:/.test(info.avisos)) {
    const r = await correr(["-i", ruta, "-vn", "-ac", "1", "-ar", "16000", "-c:a", "libmp3lame", "-b:a", "48k", "-f", "mp3", "pipe:1"], { max: 24 * 1024 * 1024 });
    if (r.codigo === 0 && r.salida.length > 800) mp3 = r.salida;
  }
  return { duracion: Math.round(duracion), cuadros: lista, mp3 };
}
