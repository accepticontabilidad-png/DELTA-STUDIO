import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "delta-ed2-"));
process.env.ZONA_HORARIA = "America/Mexico_City";
delete process.env.ANTHROPIC_API_KEY;
delete process.env.ELEVENLABS_API_KEY;
await import("../server/db.js");
const agencia = await import("../server/agencia.js");
const editor = await import("../server/editor.js");
const refs = await import("../server/editor-referencias.js");
const portadas = await import("../server/portadas.js");

const hayFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
const cliente = agencia.crearCliente({ nombre: "Clínica Editor Dos" });
const P = (t, inicio, fin) => ({ t, inicio, fin });
const PALABRAS = [
  P("Estas", 0.5, 0.7), P("son", 0.75, 0.9), P("5", 0.95, 1.1), P("formas", 1.15, 1.5), P("de", 1.55, 1.6), P("usar", 1.65, 1.9), P("IA.", 1.95, 2.3),
  P("Primero,", 2.9, 3.3), P("planear", 3.35, 3.7), P("tu", 3.75, 3.85), P("contenido.", 3.9, 4.5),
  P("Segundo,", 5.2, 5.6), P("hacer", 5.65, 5.9), P("portadas.", 5.95, 6.6),
  P("Tercero,", 7.3, 7.7), P("reciclar", 7.75, 8.2), P("todo.", 8.25, 8.8),
];

test("las frases llevan k (su milisegundo) y se pueden partir sin mover las demás", () => {
  const f = editor.frases(PALABRAS);
  assert.deepEqual(f.map((x) => x.k), [500, 2900, 5200, 7300]);
  const p = editor.frases(PALABRAS, { partir: [3.72] });
  assert.deepEqual(p.map((x) => x.k), [500, 2900, 3750, 5200, 7300]);
  assert.equal(p[1].texto, "Primero, planear");
});

test("las piezas respetan velocidad y acercamiento, sin huecos entre frases que se tocan", () => {
  const f = editor.frases(PALABRAS);
  const ed = { ...editor.edicionVacia(), fuera: [2900], vel: { 5200: 1.5 }, zoom: [7300] };
  const pz = editor.piezas(f, ed, 10);
  assert.equal(pz.length, 3);
  assert.deepEqual(pz.map((p) => [p.vel, p.zoom]), [[1, 0], [1.5, 0], [1, 1]]);
  for (const p of pz) for (const t of [p.a, p.b]) assert.ok(Math.abs(t * 30 - Math.round(t * 30)) < 1e-9);
  // La pieza rápida dura menos en el reel
  const d = pz[1].r1 - pz[1].r0;
  assert.ok(Math.abs(d - (pz[1].b - pz[1].a) / 1.5) < 0.04);
  assert.equal(pz[0].r0, 0);
  assert.ok(Math.abs(pz[1].r0 - pz[0].r1) < 1e-6);
  // Las frases 5200 y 7300 se tocan (0.7 s de silencio > 0.3): van separadas; con unir grande se parten a la mitad
  const pegadas = editor.piezas(f, { ...editor.edicionVacia(), vel: { 5200: 1.3 } }, 10, { unir: 1 });
  for (let j = 1; j < pegadas.length; j++) assert.ok(pegadas[j].a >= pegadas[j - 1].b - 1e-9, "no se enciman");
});

test("limpiarEdicion descarta frases que no existen y nunca deja el reel vacío", () => {
  const { ed, lista } = editor.limpiarEdicion({
    fuera: [500, 2900, 5200, 7300], vel: { 2900: 1.3, 999: 1.5, 5200: 7 }, zoom: [2900, 1],
    textos: [{ k: 500, hasta: 2900, lineas: [{ t: "5 formas 🔥", tam: "enorme" }, { t: "", tam: "chico" }] }, { k: 500, lineas: [{ t: "repetido" }] }, { k: 42, lineas: [{ t: "x" }] }],
    encimas: [{ k: 2900, tipo: "imagen", ref: "aaaaaaaaaaaaaaaaaaaaaaaa.png" }, { k: 5200, tipo: "imagen", ref: "no-es-mia.png" }, { k: 7300, tipo: "toma", ref: 5 }],
    subtitulos: "raro", color: "rojo", volumen: 9,
  }, PALABRAS, { imagenes: ["aaaaaaaaaaaaaaaaaaaaaaaa.png"], tomaOk: (id) => id === 5 });
  assert.equal(lista.length, 4);
  assert.deepEqual(ed.fuera, []);
  assert.deepEqual(ed.vel, { 2900: 1.3 });
  assert.deepEqual(ed.zoom, [2900]);
  assert.equal(ed.textos.length, 1);
  assert.deepEqual(ed.textos[0], { k: 500, hasta: 2900, lineas: [{ t: "5 formas", tam: "enorme" }], pos: null });
  assert.deepEqual(ed.encimas.map((e) => e.k), [2900, 7300]);
  assert.equal(ed.subtitulos, "clasico");
  assert.equal(ed.color, "#FFD84D");
  assert.equal(ed.volumen, 2);
});

test("la línea de tiempo pone el primer título desde el segundo 0 y no deja que se encimen", () => {
  const ed = { ...editor.edicionVacia({ subtitulos: "minimal" }), textos: [{ k: 500, hasta: 2900, lineas: [{ t: "5 formas", tam: "enorme" }] }, { k: 2900, hasta: 2900, lineas: [{ t: "planear", tam: "grande" }] }], encimas: [{ k: 5200, tipo: "imagen", ref: "x.png" }] };
  const l = editor.linea({ palabras: PALABRAS, ed, duracion: 10 });
  assert.equal(l.titulos[0].t0, 0);
  assert.ok(l.titulos[0].t1 <= l.titulos[1].t0);
  assert.equal(l.encimas.length, 1);
  assert.ok(l.encimas[0].t1 - l.encimas[0].t0 >= 1.59);
  assert.ok(l.subs.length > 0);
  assert.equal(l.frases.length, 4);
});

test("los títulos del .ass llevan la última palabra en color y una línea por evento", () => {
  const ass = editor.armarAss({ estilo: "ninguno", color: "#FF0080", palabras: [], titulos: [{ t0: 0, t1: 2, lineas: [{ t: "estas son", tam: "chico" }, { t: "5 formas", tam: "enorme" }], pos: "arriba" }] });
  const ev = ass.split("[Events]")[1];
  assert.equal((ev.match(/Dialogue: 2/g) || []).length, 2);
  assert.match(ev, /5 \{\\c&H008000FF\}formas/);
  assert.doesNotMatch(ev, /Dialogue: 0/);
  assert.doesNotMatch(ev, /Gancho,,/); // con títulos no va la caja del gancho
  const a = editor.acomodoTitulo([{ t: "una línea larguísima de verdad", tam: "enorme" }]);
  assert.ok(a[0].fs < editor.TAM_TITULO.enorme, "se achica para caber");
});

test("el filtro por piezas acelera, acerca y pone las encimas antes de los subtítulos", () => {
  const x = editor.filtroPiezas({ piezas: [{ a: 0, b: 1, vel: 1, zoom: 0 }, { a: 2, b: 3, vel: 1.5, zoom: 1 }], ancho: 1080, alto: 1920, ass: "/tmp/a.ass", encimas: [{ tipo: "imagen", t0: 0.5, t1: 1.5 }, { tipo: "toma", t0: 1, t1: 2 }], volumen: 0.8 });
  assert.match(x, /split=2\[s0\]\[s1\]/);
  assert.match(x, /atempo=1\.5/);
  assert.match(x, /setpts=\(PTS-STARTPTS\)\/1\.5/);
  assert.match(x, /crop=1080:1920:\(iw-ow\)\/2/);
  assert.match(x, /\[1:v\].*\[2:v\]/s);
  assert.match(x, /concat=n=2:v=1:a=1/);
  assert.ok(x.indexOf("subtitles") > x.lastIndexOf("overlay"));
  assert.match(x, /volume=0\.80/);
});

test("estilos: los de la casa, fichas limpias y el ritmo de un reel de ejemplo", async () => {
  const l = refs.listar();
  assert.ok(l.casa.find((x) => x.clave === "casa:titulos"));
  assert.equal(refs.referencia("nada").clave, "casa:titulos");
  assert.equal(refs.referencia("casa:limpio").datos.textos, "nunca");
  assert.deepEqual(refs.cortesDe("pts_time:1.0 x pts_time:1.1 pts_time:3.5"), [1, 3.5]);
  assert.equal(Math.round(refs.ritmoDe([1, 3.5], 6).ritmo_seg * 10) / 10, 2);
  const d = refs.limpiarDatos({ textos: "raro", subtitulos: "resaltado", color: "#ff00aa", ritmo_seg: 99 });
  assert.equal(d.textos, "inicio");
  assert.equal(d.color, "#FF00AA");
  assert.equal(d.ritmo_seg, 15);
  // Subir uno (el estudio de mentira) y usarlo
  refs._dePrueba({ analizar: async () => ({ nombre: "Rosa", descripcion: "Títulos rosas arriba", textos: "cada_idea", subtitulos: "ninguno", color: "#FF8FD0", acercamientos: "seguido", encimas: "a_veces", ritmo_seg: 1.8 }) });
  const tmp = path.join(os.tmpdir(), `ref-${Date.now()}`);
  fs.writeFileSync(tmp, "x");
  const r = refs.subir({ archivo: tmp, cliente: cliente.id });
  assert.equal(r.estado, "viendo");
  await r._tarea;
  const lista = refs.listar({ cliente: cliente.id }).tuyos;
  assert.equal(lista[0].estado, "lista");
  assert.equal(lista[0].nombre, "Rosa");
  assert.equal(refs.referencia(lista[0].clave).datos.ritmo_seg, 1.8);
  assert.ok(!fs.existsSync(tmp), "el reel de ejemplo se borra");
  refs.borrar(lista[0].id);
  refs._dePrueba({});
});

test("de clip crudo a reel con títulos, acercamientos e imagen encima; cambios, pídele a DELTA y portada", { skip: !hayFfmpeg && "no hay ffmpeg" }, async () => {
  const crudo = path.join(os.tmpdir(), `crudo2-${Date.now()}.mp4`);
  const r = spawnSync("ffmpeg", ["-hide_banner", "-y", "-f", "lavfi", "-i", "testsrc=size=360x640:rate=30:duration=10", "-f", "lavfi", "-i", "sine=frequency=330:duration=10", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-shortest", crudo]);
  assert.equal(r.status, 0, String(r.stderr).slice(-500));
  let visto = null;
  editor._dePrueba({
    transcribir: async () => ({ palabras: PALABRAS }),
    claude: async (x) => {
      visto = x;
      return { quitar: [], por_que: "Títulos en cada idea.", gancho_pantalla: "5 formas de usar IA", resaltar: [], titulo: "5 formas", caption: "Guárdalo",
        textos: [{ frase: 0, hasta: 0, lineas: [{ texto: "estas son", tam: "chico" }, { texto: "5 formas", tam: "enorme" }] }, { frase: 2, hasta: 2, lineas: [{ texto: "portadas", tam: "grande" }] }],
        acercar: [1, 3], encimas: [{ frase: 2, toma: 999 }], portada: [{ texto: "5 formas", tam: "enorme" }, { texto: "de usar IA", tam: "grande" }] };
    },
  });
  const nuevo = await editor.crear({ archivo: crudo, cliente: cliente.id, referencia: "casa:titulos", color: "#FF8FD0" });
  assert.equal(nuevo.referencia.clave, "casa:titulos");
  await editor.procesar(nuevo.id);
  let reel = editor.obtenerCompleto(nuevo.id);
  assert.equal(reel.estado, "listo", reel.error);
  assert.match(visto.ref.nombre, /Títulos grandes/);
  assert.equal(reel.edicion.subtitulos, "ninguno");
  assert.deepEqual(reel.edicion.zoom, [2900, 7300]);
  assert.equal(reel.edicion.textos.length, 2);
  assert.deepEqual(reel.edicion.encimas, [], "la toma 999 no es del cliente");
  assert.ok(reel.vista_url, "hay copia para la vista previa");
  assert.ok(editor.archivo(reel.id, "vista"));
  assert.equal(reel.linea.piezas.length, 4);
  const info = spawnSync("ffmpeg", ["-hide_banner", "-i", editor.archivo(reel.id, "video")]).stderr.toString();
  assert.match(info, /1080x1920/);

  // Cambios desde la pantalla: quitar una frase, acelerar otra y poner una imagen encima
  const png = path.join(os.tmpdir(), `img-${Date.now()}.png`);
  spawnSync("ffmpeg", ["-hide_banner", "-y", "-f", "lavfi", "-i", "color=c=red:s=400x300", "-frames:v", "1", png]);
  const img = editor.subirImagen(reel.id, fs.readFileSync(png), "image/png");
  assert.throws(() => editor.subirImagen(reel.id, Buffer.from("x"), "text/plain"), /JPG, PNG/);
  editor.guardarEdicion(reel.id, { fuera: [5200], vel: { 7300: 1.5 }, encimas: [{ k: 2900, tipo: "imagen", ref: img.ref }] });
  reel = editor.obtenerCompleto(reel.id);
  assert.equal(reel.pendiente, true);
  assert.equal(reel.linea.encimas.length, 1);
  const antes = reel.duracion_final;
  editor.armarDeNuevo(reel.id);
  await editor.procesar(reel.id, { rehacer: true });
  reel = editor.obtenerCompleto(reel.id);
  assert.equal(reel.estado, "listo", reel.error);
  assert.equal(reel.pendiente, false);
  assert.ok(reel.duracion_final < antes - 1, `${reel.duracion_final} < ${antes}`);

  // Pídele a DELTA
  editor._dePrueba({ claude: async ({ tipo, pedido }) => {
    assert.equal(tipo, "pedido");
    assert.match(pedido, /más grande/);
    return { respuesta: "Puse el título en mayúsculas.", quitar: [2], velocidad: [], acercar: [0], textos: [{ frase: 0, hasta: 1, lineas: [{ texto: "5 FORMAS", tam: "enorme" }] }], encimas: [], subtitulos: "resaltado", color: "#00FF00", posicion: "centro", mayusculas: true };
  } });
  const p = await editor.pedir(reel.id, "pon el título más grande");
  assert.equal(p.respuesta, "Puse el título en mayúsculas.");
  const ed = editor.obtenerCompleto(reel.id).edicion;
  assert.deepEqual(ed.zoom, [500]);
  assert.equal(ed.subtitulos, "resaltado");
  assert.equal(ed.posicion, "centro");
  assert.deepEqual(ed.encimas.map((e) => e.tipo), ["imagen"], "la imagen del dueño se queda");

  // Portada: caras del clip (Claude escoge), cambiar palabras y hacer los PNG
  portadas._dePrueba({ claude: async ({ chicas }) => { assert.ok(chicas.length >= 6); return { mejores: [3, 1] }; }, render: async () => fs.readFileSync(png) });
  const conCaras = portadas.buscarCaras(reel.id);
  assert.equal(conCaras.portada.estado, "buscando");
  await conCaras._tarea;
  let pt = editor.obtener(reel.id).portada;
  assert.equal(pt.estado, "listo", pt.error);
  assert.equal(pt.caras.length, 8);
  assert.deepEqual(pt.lineas.map((l) => l.t), ["5 formas", "de usar IA"]);
  assert.ok(editor.archivo(reel.id, "cara", 0));
  portadas.cambiar(reel.id, { cara: 2, plantilla: "caja", color: "#ffd84d", lineas: [{ t: "5 formas 🔥", tam: "enorme" }] });
  await portadas.hacer(reel.id);
  pt = editor.obtener(reel.id).portada;
  assert.equal(pt.cara, 2);
  assert.equal(pt.plantilla, "caja");
  assert.deepEqual(pt.lineas, [{ t: "5 formas", tam: "enorme" }]);
  assert.ok(pt.vertical_url && pt.feed_url);
  const html = portadas.portadaHtml({ lineas: [{ t: "<b>5</b> formas", tam: "enorme" }], plantilla: "caja", color: "#FFD84D", formato: "feed" });
  assert.match(html, /pt-feed/);
  assert.match(html, /<em>formas<\/em>/);
  assert.doesNotMatch(html, /<b>5/);

  const archivos = [editor.archivo(reel.id, "cara", 0), editor.archivo(reel.id, "portada_vertical"), editor.archivo(reel.id, "imagen", img.ref), editor.archivo(reel.id, "vista")];
  editor.borrar(reel.id);
  for (const a of archivos) assert.ok(!fs.existsSync(a), `se borró ${a}`);
  portadas._dePrueba({});
});
