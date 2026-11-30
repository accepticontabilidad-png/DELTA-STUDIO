import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "delta-vr-"));
process.env.ZONA_HORARIA = "America/Mexico_City";
delete process.env.ANTHROPIC_API_KEY;
delete process.env.APIFY_TOKEN;
delete process.env.ELEVENLABS_API_KEY;
await import("../server/db.js");
const agencia = await import("../server/agencia.js");
const virales = await import("../server/virales.js");
const contenido = await import("../server/contenido.js");

const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(300, 7)]);
const jpgUrl = `data:image/jpeg;base64,${jpg.toString("base64")}`;

// Lo que regresan los actores (recortado de corridas reales)
const IG = { type: "Video", shortCode: "ABC123xyz", caption: "3 errores al cuidar tu piel", url: "https://www.instagram.com/p/ABC123xyz/", commentsCount: 30, likesCount: 6279, videoPlayCount: 526097, videoDuration: 21.7, ownerUsername: "dermaviral", ownerFullName: "Derma Viral", timestamp: "2026-11-20T14:00:05.000Z", videoUrl: "https://scontent-muc2-1.cdninstagram.com/v.mp4", displayUrl: "https://scontent-muc2-1.cdninstagram.com/a.jpg", musicInfo: { song_name: "Original audio", artist_name: "dermaviral" } };
const IG_CARRUSEL = { type: "Sidecar", caption: "Guarda esto", likesCount: 100, commentsCount: 4, displayUrl: "https://scontent.cdninstagram.com/0.jpg", childPosts: [{ displayUrl: "https://scontent.cdninstagram.com/1.jpg" }, { displayUrl: "https://scontent.cdninstagram.com/2.jpg" }] };
const TT = { text: "Coach, I'll be right back", webVideoUrl: "https://www.tiktok.com/@khaby.lame/video/7709194461913419038", diggCount: 239200, shareCount: 3619, playCount: 2700000, collectCount: 11652, commentCount: 5069, isSlideshow: false, createTimeISO: "2026-11-17T17:32:13.000Z",
  authorMeta: { name: "khaby.lame", nickName: "Khabane lame", fans: 162900000 },
  videoMeta: { duration: 27, coverUrl: "https://p16-common-sign.tiktokcdn-eu.com/c.image", downloadAddr: "https://api.apify.com/v2/key-value-stores/x/records/video.mp4?signature=s", subtitleLinks: [{ language: "eng-US", downloadLink: "https://api.apify.com/v2/key-value-stores/x/records/sub.vtt?signature=s" }] } };
const YT = { title: "Never Gonna Give You Up", type: "video", url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", thumbnailUrl: "https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg", viewCount: 1842540012, likes: 19000000, numberOfSubscribers: 4560000, duration: "00:03:33", commentsCount: 2462901, channelName: "Rick Astley", text: "The official video",
  subtitles: [{ type: "user_generated", language: "en", plaintext: "♪ We're no strangers to love ♪\n♪ You know the rules ♪" }, { type: "user_generated", language: "es-419", plaintext: "Conocemos bien el amor\nTú conoces las reglas" }, { type: "auto_generated", language: "en", plaintext: "[Music]\nWe're no strangers" }] };

let corridas = [];
let items = { instagram: [IG], tiktok: [TT], youtube: [YT] };
let claudeLlamadas = [];
const prueba = {
  apify: async (ruta, op = {}) => {
    if (ruta.startsWith("/acts/")) {
      const plat = ruta.includes("instagram") ? "instagram" : ruta.includes("tiktok") ? "tiktok" : "youtube";
      corridas.push({ plat, entrada: JSON.parse(op.body) });
      return { data: { id: `run-${plat}`, status: "SUCCEEDED", defaultDatasetId: `ds-${plat}`, usageTotalUsd: 0.004 } };
    }
    if (ruta.startsWith("/actor-runs/")) return { data: { id: "x", status: "SUCCEEDED", defaultDatasetId: "ds-instagram" } };
    if (ruta.startsWith("/datasets/")) return items[ruta.split("ds-")[1].split("/")[0]];
    throw new Error("ruta rara " + ruta);
  },
  bajar: async (url) => (url.endsWith(".vtt?signature=s") ? Buffer.from("WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nCoach I'll be right back\n\n00:00:02.000 --> 00:00:03.000\nCoach I'll be right back") : jpg),
  abrir: async () => ({ duracion: 22, cuadros: [jpgUrl, jpgUrl, jpgUrl], mp3: Buffer.alloc(1000, 1) }),
  transcribir: async () => "Tres errores que cometes al lavarte la cara",
  claude: async (ctx) => {
    claudeLlamadas.push(ctx);
    const rec = ctx.formato === "carrusel"
      ? { titulo: "Errores en consulta", slides: [{ titulo: "3 errores", texto: "", visual: "Doctora" }, { titulo: "Error 1", texto: "No revisarte", visual: "Ícono" }], cta: "Agenda", caption: "Guárdalo", hashtags: ["salud", "#endometriosis"], riesgos: [] }
      : { titulo: "3 errores", duracion: "30 s", gancho: "Si te duele cada mes, no es normal", gancho_pantalla: "No es normal", escenas: [{ tiempo: "0-3 s", se_ve: "Doctora a cámara", se_dice: "Si te duele…", texto_pantalla: "No es normal" }], cta: "Agenda tu valoración", caption: "Texto", hashtags: ["endometriosis"], consejos_grabacion: ["Luz natural"], riesgos: ["Sin promesas de cura"] };
    return ctx.tipo === "analisis"
      ? { patron: { titular: "Lista de errores que te hace sentir identificado", por_que: "Porque…", lectura_numeros: "Vistas altas", gancho: { texto: "3 errores", tipo: "Error común", por_que: "Curiosidad" }, estructura: [{ parte: "Gancho (0-3 s)", que_pasa: "Lista" }], formula: "Error común + por qué + qué hacer", emocion: "Identificación", recursos: ["Subtítulos"] }, recreacion: rec }
      : { recreacion: rec };
  },
};
virales._dePrueba(prueba);

const c = agencia.crearCliente({ nombre: "Endo Woman", industria: "Centro ginecológico", servicios: "Endometriosis" });

test("reconoce links de Instagram, TikTok y YouTube", () => {
  assert.deepEqual(virales.leerLink("https://www.instagram.com/reel/ABC123xyz/?igsh=xx"), { plataforma: "instagram", url: "https://www.instagram.com/p/ABC123xyz/", clave: "ig:ABC123xyz" });
  assert.equal(virales.leerLink("instagram.com/p/DgVocasBJxY").url, "https://www.instagram.com/p/DgVocasBJxY/");
  assert.equal(virales.leerLink("Mira esto https://www.tiktok.com/@khaby.lame/video/7709194461913419038?is_from_webapp=1 jaja").url, "https://www.tiktok.com/@khaby.lame/video/7709194461913419038");
  assert.equal(virales.leerLink("https://vm.tiktok.com/ZMabc123/").plataforma, "tiktok");
  assert.equal(virales.leerLink("https://youtu.be/dQw4w9WgXcQ?si=1").url, "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  assert.equal(virales.leerLink("https://www.youtube.com/shorts/dQw4w9WgXcQ").url, "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  assert.throws(() => virales.leerLink("https://www.instagram.com/dermaviral/"), /publicación/);
  assert.throws(() => virales.leerLink("https://facebook.com/x"), /Instagram, TikTok y YouTube/);
  assert.throws(() => virales.leerLink(""), /Pega/);
});

test("lee los números de cada red", () => {
  const ig = virales.leerPublicacion("instagram", IG);
  assert.equal(ig.tipo, "video");
  assert.equal(ig.vistas, 526097);
  assert.equal(ig.likes, 6279);
  const car = virales.leerPublicacion("instagram", IG_CARRUSEL);
  assert.equal(car.tipo, "carrusel");
  assert.equal(car.fotos.length, 2);
  const tt = virales.leerPublicacion("tiktok", TT);
  assert.equal(tt.compartidos, 3619);
  assert.equal(tt.guardados, 11652);
  assert.equal(tt.seguidores, 162900000);
  assert.match(tt.video_url, /api\.apify\.com/);
  const yt = virales.leerPublicacion("youtube", YT);
  assert.equal(yt.duracion, 213);
  assert.equal(yt.subtitulos, "Conocemos bien el amor Tú conoces las reglas");
  const m = virales.metricas(tt);
  assert.ok(m.interaccion_pct > 9 && m.interaccion_pct < 10);
  assert.equal(virales.leerPublicacion("instagram", { error: "not found" }), null);
});

test("limpia subtítulos", () => {
  assert.equal(virales.limpiarSubtitulos("WEBVTT\n\n1\n00:00:00.000 --> 00:00:02.000\nHola\n\n00:00:02.000 --> 00:00:03.000\nHola\n[Música]\nAdiós ♪"), "Hola Adiós");
});

test("un reel de Instagram: lee, transcribe, saca el patrón y lo recrea como guion", async () => {
  const v = await virales.crear({ link: "https://www.instagram.com/reel/ABC123xyz/", cliente: "Endo Woman", formato: "guion", nota: "Promover la valoración" });
  assert.equal(v.estado, "leyendo");
  await virales.procesar(v.id) || await new Promise((ok) => setTimeout(ok, 50));
  for (let i = 0; i < 50 && virales.obtener(v.id).estado !== "lista" && virales.obtener(v.id).estado !== "error"; i++) await new Promise((ok) => setTimeout(ok, 20));
  const r = virales.obtener(v.id);
  assert.equal(r.estado, "lista", r.error);
  assert.equal(r.datos.vistas, 526097);
  assert.equal(r.datos.duracion, 22);
  assert.equal(r.transcripcion, "Tres errores que cometes al lavarte la cara");
  assert.equal(r.datos.transcripcion_de, "audio");
  assert.equal(r.patron.formula, "Error común + por qué + qué hacer");
  assert.equal(r.recreaciones.guion.gancho, "Si te duele cada mes, no es normal");
  assert.deepEqual(r.recreaciones.guion.hashtags, ["#endometriosis"]);
  assert.ok(r.miniatura_url);
  assert.ok(fs.existsSync(virales.miniatura(v.id)));
  assert.deepEqual(corridas[0].entrada.directUrls, ["https://www.instagram.com/p/ABC123xyz/"]);
  const ctx = claudeLlamadas.at(-1);
  assert.equal(ctx.imagenes.length, 3);
  assert.equal(ctx.nota, "Promover la valoración");

  // El otro formato
  const r2 = await virales.recrear(v.id, { formato: "carrusel" });
  assert.equal(r2.recreaciones.carrusel.slides.length, 2);
  assert.ok(r2.recreaciones.guion);
  assert.deepEqual(claudeLlamadas.at(-1).patron.formula, "Error común + por qué + qué hacer");

  // A Contenido
  const r3 = virales.mandarAContenido(v.id, { formato: "carrusel" });
  const pieza = contenido.obtenerContenido(r3.contenido_id);
  assert.equal(pieza.formato, "carrusel");
  assert.equal(pieza.red, "instagram");
  assert.equal(pieza.etapa, "planeado");
  assert.match(pieza.notas, /Error 1/);
});

test("Instagram con video sin sonido usa el audio aparte", async () => {
  items.instagram = [{ ...IG, audioUrl: "https://scontent-muc2-1.cdninstagram.com/audio.mp4" }];
  virales._dePrueba({ ...prueba, abrir: async () => ({ duracion: 22, cuadros: [jpgUrl], mp3: null }), transcribir: async (b) => (b.length ? "Lo que dice la narradora" : "") });
  const v = await virales.crear({ link: "https://www.instagram.com/reel/SINSONIDO1/", cliente: c.id });
  for (let i = 0; i < 50 && !["lista", "error"].includes(virales.obtener(v.id).estado); i++) await new Promise((ok) => setTimeout(ok, 20));
  const r = virales.obtener(v.id);
  assert.equal(r.estado, "lista", r.error);
  assert.equal(r.transcripcion, "Lo que dice la narradora");
  assert.equal(r.datos.audio_url, undefined);
  items.instagram = [IG];
  virales._dePrueba(prueba);
});

test("TikTok usa los subtítulos y YouTube la portada", async () => {
  const a = await virales.crear({ link: TT.webVideoUrl, cliente: c.id, formato: "carrusel" });
  await virales.procesar(a.id);
  for (let i = 0; i < 50 && !["lista", "error"].includes(virales.obtener(a.id).estado); i++) await new Promise((ok) => setTimeout(ok, 20));
  const ra = virales.obtener(a.id);
  assert.equal(ra.estado, "lista", ra.error);
  assert.equal(ra.transcripcion, "Coach I'll be right back");
  assert.equal(ra.datos.transcripcion_de, "subtitulos");
  assert.ok(ra.recreaciones.carrusel);
  assert.equal(corridas.at(-1).entrada.shouldDownloadVideos, true);

  const b = await virales.crear({ link: "https://youtu.be/dQw4w9WgXcQ", cliente: c.id });
  await virales.procesar(b.id);
  for (let i = 0; i < 50 && !["lista", "error"].includes(virales.obtener(b.id).estado); i++) await new Promise((ok) => setTimeout(ok, 20));
  const rb = virales.obtener(b.id);
  assert.equal(rb.estado, "lista", rb.error);
  assert.equal(rb.datos.imagenes, 1);
  assert.match(rb.transcripcion, /Conocemos/);
  assert.equal(rb.formato, "guion");
});

test("si la publicación no existe queda el error en español y se puede reintentar", async () => {
  items.instagram = [{ error: "not_found", errorDescription: "Post not found" }];
  const v = await virales.crear({ link: "https://www.instagram.com/p/NOEXISTE1/", cliente: c.id });
  await virales.procesar(v.id);
  for (let i = 0; i < 50 && !["lista", "error"].includes(virales.obtener(v.id).estado); i++) await new Promise((ok) => setTimeout(ok, 20));
  const r = virales.obtener(v.id);
  assert.equal(r.estado, "error");
  assert.match(r.error, /No pude leer esa publicación de Instagram/);
  items.instagram = [IG];
  virales.reintentar(v.id);
  for (let i = 0; i < 50 && !["lista", "error"].includes(virales.obtener(v.id).estado); i++) await new Promise((ok) => setTimeout(ok, 20));
  assert.equal(virales.obtener(v.id).estado, "lista");
  await assert.rejects(() => virales.recrear(99999), /ya no está/);
  assert.equal(virales.listar({ cliente: "Endo Woman" }).length >= 3, true);
  assert.ok(virales.resumen({ limite: 2 })[0].patron);
  virales.borrar(v.id);
  assert.equal(virales.obtener(v.id), null);
});
