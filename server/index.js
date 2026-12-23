// Servidor de DELTA: sirve la app, la API del panel, el chat y el webhook de WhatsApp.
import express from "express";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { db, getAjuste, setAjuste } from "./db.js";
import { puedeVerCliente } from "./alcance.js";
import * as agenda from "./agenda.js";
import { hablarConDelta, inicioConversacion, nuevaConversacion } from "./cerebro.js";
import { iniciarVigilante, suscribirPantalla, avisar } from "./avisos.js";
import { whatsappConfigurado, verificarWebhook, crearReceptorWebhook } from "./whatsapp.js";
import { llavesPush, guardarSuscripcion } from "./push.js";
import { zonaHoraria } from "./tiempo.js";
import { guardarArchivo, infoArchivo, MAX_BYTES, MAX_POR_MENSAJE } from "./archivos.js";
import * as seg from "./seguridad.js";
import * as gmail from "./gmail.js";
import * as outlook from "./outlook.js";
import * as correo from "./correo.js";
import * as mercados from "./mercados.js";
import * as panorama from "./panorama.js";
import * as noticias from "./noticias.js";
import * as voz from "./voz.js";
import * as agencia from "./agencia.js";
import * as finanzas from "./finanzas.js";
import * as paidmedia from "./paidmedia.js";
import * as campanas from "./campanas.js";
import * as analizador from "./analizador.js";
import * as video from "./video.js";
import * as radar from "./radar.js";
import * as virales from "./virales.js";
import * as editor from "./editor.js";
import * as editorReferencias from "./editor-referencias.js";
import * as portadas from "./portadas.js";
import * as estudioReels from "./estudio-reels.js";
import * as contenido from "./contenido.js";
import * as reportes from "./reportes.js";
import * as tendencias from "./tendencias.js";
import * as seo from "./seo.js";
import * as crm from "./crm.js";
import * as crmReporte from "./crmreporte.js";
import * as crmExternos from "./crmexternos.js";
import * as equipo from "./equipo.js";
import { DEPARTAMENTOS, encargar, iniciarRutinas } from "./departamentos.js";
import * as diseno from "./diseno.js";
import * as habilidades from "./habilidades.js";
import * as higgsfield from "./higgsfield.js";
import * as meta from "./meta.js";
import * as mac from "./mac.js";
import * as respaldo from "./respaldo.js";

const aqui = path.dirname(fileURLToPath(import.meta.url));

try {
  seg.revisarClave();
} catch (e) {
  console.error("⛔ " + e.message);
  process.exit(1);
}

const app = express();
app.disable("x-powered-by");
// Detrás del servidor de la nube (Railway/Render) la conexión real llega por un proxy.
app.set("trust proxy", Number(process.env.PROXIES_DE_CONFIANZA ?? 1));
app.use(seg.cabeceras);
// Guardamos el cuerpo original para poder comprobar la firma de WhatsApp.
app.use(express.json({ limit: "200kb", verify: (req, _res, buf) => { req.cuerpoOriginal = buf; } }));

// ---------- Entrada (un solo usuario, protegido con clave) ----------
app.post("/api/entrar", async (req, res) => {
  const ip = req.ip;
  const espera = seg.bloqueado(ip);
  if (espera) return res.status(429).json({ error: `Demasiados intentos. Intente de nuevo en ${espera} min.` });

  // Alguien del equipo entra con su usuario y su clave; el dueño solo con su clave.
  const usuario = String(req.body?.usuario || "").trim();
  const persona = usuario ? equipo.verificarUsuario(usuario, String(req.body?.clave || "")) : null;
  if (usuario ? !persona : !seg.claveCorrecta(String(req.body?.clave || ""))) {
    const activoBloqueo = seg.registrarFallo(ip);
    await new Promise((r) => setTimeout(r, 600)); // frena a quien intenta adivinar
    if (activoBloqueo) {
      avisar(`⚠️ Alguien intentó entrar a DELTA con clave incorrecta varias veces (IP ${ip}). Lo bloqueé un rato.`, "Alerta de seguridad").catch(() => {});
    }
    return res.status(401).json({ error: usuario ? "Usuario o clave incorrectos" : "Clave incorrecta" });
  }
  const { id, expira } = seg.crearSesion(req.get("user-agent"), persona?.id ?? null);
  seg.ponerCookie(req, res, id, expira);
  res.json({ ok: true });
});

app.post("/api/salir", (req, res) => {
  seg.cerrarSesion(seg.leerCookie(req));
  seg.borrarCookie(res);
  res.json({ ok: true });
});

// ---------- WhatsApp ----------
app.get("/webhook/whatsapp", verificarWebhook);
app.post("/webhook/whatsapp", crearReceptorWebhook(hablarConDelta, crm.recibirWhatsApp));

// ---------- Correo: Google o Microsoft regresan aquí después de que el usuario da permiso ----------
// (Llegan desde fuera, así que no traen la cookie; se valida con el "estado" de un solo uso.)
function retornoOAuth(nombre, mod, clave) {
  return async (req, res) => {
    try {
      const cuenta = await mod.terminarConexion(req);
      avisar(`${nombre} conectado${cuenta ? ` (${cuenta})` : ""}. Ya puedo leer y ordenar ese correo.`, "Correo").catch(() => {});
      res.redirect(`/?correo=ok&cuenta=${clave}`);
    } catch (e) {
      console.error(`[${clave}]`, e.message);
      res.redirect(`/?correo=error&cuenta=${clave}&motivo=` + encodeURIComponent(e.message.slice(0, 200)));
    }
  };
}
const retornoGmail = retornoOAuth("Gmail", gmail, "gmail");
app.get("/oauth/google", async (req, res) => {
  // La misma dirección de regreso sirve para Gmail y para Google de SEO (Search Console y Analytics).
  if (!seo.esRetornoSeo(req)) return retornoGmail(req, res);
  try {
    const cuenta = await seo.terminarConexion(req);
    avisar(`Google conectado para SEO${cuenta ? ` (${cuenta})` : ""}. Ya puedo ver las visitas y posiciones de sus clientes.`, "SEO y web").catch(() => {});
    res.redirect("/?seo=ok#/seo");
  } catch (e) {
    console.error("[seo]", e.message);
    res.redirect("/?seo=error&motivo=" + encodeURIComponent(e.message.slice(0, 200)) + "#/seo");
  }
});
app.get("/oauth/microsoft", retornoOAuth("Hotmail", outlook, "outlook"));
// Meta (Facebook e Instagram de los clientes): mismo camino, regresa a Cuentas.
app.get("/oauth/meta", async (req, res) => {
  try {
    const nombre = await meta.terminarConexion(req);
    avisar(`Meta conectado${nombre ? ` (${nombre})` : ""}. Estoy buscando las páginas, Instagram y cuentas de anuncios de sus clientes.`, "Meta").catch(() => {});
    res.redirect("/?meta=ok#/cuentas");
  } catch (e) {
    console.error("[meta]", e.message);
    res.redirect("/?meta=error&motivo=" + encodeURIComponent(e.message.slice(0, 200)) + "#/cuentas");
  }
});

// ---------- Formulario público de prospectos de cada cliente (/p/<token>) ----------
app.get("/p/:token", (req, res) => {
  const x = crm.clientePorFormulario(req.params.token);
  if (!x) return res.status(404).type("text").send("Este formulario no existe o ya no está disponible.");
  res.set("X-Robots-Tag", "noindex").type("html").send(crm.paginaFormulario(x, { enviado: req.query.ok === "1" }));
});
app.post("/p/:token", express.urlencoded({ extended: false, limit: "20kb" }), (req, res) => {
  const x = crm.clientePorFormulario(req.params.token);
  if (!x) return res.status(404).type("text").send("Este formulario no existe o ya no está disponible.");
  try {
    crm.recibirFormulario(req.params.token, req.body || {}, req.ip);
    res.redirect(303, `/p/${req.params.token}?ok=1`);
  } catch (e) {
    res.status(400).type("html").send(crm.paginaFormulario(x, { error: e.message, datos: req.body || {} }));
  }
});

// ---------- Reporte mensual para el cliente (link que el dueño crea y puede quitar) ----------
app.get("/r/:token", (req, res) => {
  let d = null;
  try { d = reportes.porToken(req.params.token); } catch (e) { console.error("[reportes]", e.message); }
  res.setHeader("Cache-Control", "no-store");
  if (!d) return res.status(404).type("html").send('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Reporte</title><link rel="stylesheet" href="/reporte.css"><body class="rp-pagina"><article class="rp"><p class="rp-vacio">Este reporte ya no está disponible. Pídele a tu agencia un link nuevo.</p></article></body>');
  res.type("html").send(reportes.paginaReporte(d, { imprimir: req.query.imprimir === "1" }));
});

// ---------- La app DELTA Mac (se identifica con su propia llave, no con la sesión del navegador) ----------
app.post("/mac/vincular", async (req, res) => {
  const ip = req.ip;
  const espera = seg.bloqueado(ip);
  if (espera) return res.status(429).json({ error: `Demasiados intentos. Intente de nuevo en ${espera} min.` });
  try {
    res.json(mac.vincular(req.body || {}));
  } catch (e) {
    seg.registrarFallo(ip);
    await new Promise((r) => setTimeout(r, 600));
    res.status(400).json({ error: e.message });
  }
});
function conMac(fn) {
  return async (req, res) => {
    const llave = (req.get("authorization") || "").replace(/^Bearer\s+/i, "");
    const m = mac.macDeLlave(llave);
    if (!m) return res.status(401).json({ error: "Esta Mac ya no está vinculada. Vincúlela de nuevo desde DELTA → Ajustes → Mi Mac." });
    try { res.json(await fn(m, req, res)); } catch (e) { res.status(400).json({ error: e.message }); }
  };
}
app.get("/mac/ordenes", conMac(async (m, req, res) => {
  let cerrada = false;
  res.on("close", () => { if (!res.writableEnded) cerrada = true; });
  const ordenes = await mac.esperarOrdenes(m, { version: req.get("x-delta-mac-version") });
  // Si la Mac colgó mientras esperaba, la orden vuelve a la fila para la próxima vez.
  if (cerrada && ordenes.length) { mac.devolver(ordenes); return { ordenes: [] }; }
  return { ordenes, control_activo: mac.estado().control_activo };
}));
app.post("/mac/resultado", conMac((m, req) => mac.recibirResultado(m, req.body || {})));
app.post("/mac/despertar", conMac((m) => mac.despertar(m)));

// ---------- API del panel ----------
const api = express.Router();
api.use(seg.protegido);
api.use(equipo.autorizar); // alguien del equipo solo llega a sus secciones y sus clientes

// La dirección pública de la app (para armar links completos cuando DELTA los da por WhatsApp o por voz).
function guardarUrlBase(req) {
  if (process.env.URL_PUBLICA) return;
  const base = `${req.protocol}://${req.get("host")}`;
  if (/^https?:\/\/[\w.-]+(:\d+)?$/.test(base) && getAjuste("url_base") !== base) setAjuste("url_base", base);
}

const envolver = (fn) => async (req, res) => {
  try {
    res.json(await fn(req));
  } catch (e) {
    console.error(e);
    // Errores de la API de Claude u otros internos no se muestran tal cual.
    const interno = e?.status || e?.name === "APIError" || /Anthropic|ECONN|fetch/i.test(String(e?.constructor?.name) + e?.message);
    res.status(interno ? 502 : 400).json({ error: interno ? "DELTA no pudo completar eso ahora. Intente de nuevo." : e.message });
  }
};

api.post("/chat", envolver(async (req) => {
  const archivos = Array.isArray(req.body?.archivos) ? req.body.archivos : [];
  if (archivos.length > MAX_POR_MENSAJE) throw new Error(`Máximo ${MAX_POR_MENSAJE} archivos por mensaje`);
  if (archivos.some((id) => !infoArchivo(id))) throw new Error("Uno de los archivos ya no existe; adjúntelo de nuevo");
  let texto = String(req.body?.texto || "").trim();
  if (!texto && archivos.length) texto = "Revise lo que le adjunto, por favor.";
  if (!texto) throw new Error("Mensaje vacío");
  if (texto.length > 4000) throw new Error("Mensaje demasiado largo");
  const info = {};
  const respuesta = await hablarConDelta(texto, req.body?.canal === "voz" ? "voz" : "app", archivos, info);
  return { respuesta, hizo_cambio: Boolean(info.hizoCambio), abrir: info.abrir || null };
}));

api.get("/historial", envolver(() =>
  db.prepare("SELECT rol, texto, canal, fecha, archivos FROM conversacion WHERE id >= ? ORDER BY id DESC LIMIT 40")
    .all(inicioConversacion())
    .reverse()
    .map(({ archivos, ...m }) => ({ ...m, archivos: archivos ? JSON.parse(archivos).map(infoArchivo).filter(Boolean).map((a) => a.nombre) : [] })),
));

// Archivos adjuntos: llegan tal cual (sin JSON), uno por petición, y se guardan en privado.
api.post(
  "/archivos",
  express.raw({ type: () => true, limit: MAX_BYTES }),
  envolver((req) => guardarArchivo(req.body, decodeURIComponent(String(req.get("x-nombre") || "archivo")))),
);

// Empieza una conversación nueva: DELTA olvida la plática anterior (no la agenda ni su memoria).
api.post("/conversacion/nueva", envolver(() => { nuevaConversacion(); return { ok: true }; }));

api.get("/agenda", envolver((req) => agenda.agendaRango(String(req.query.desde || ""), String(req.query.hasta || ""))));

// Lo que ve alguien del equipo al entrar: sus tareas y los avisos de sus secciones. Nada personal del dueño.
function panelEquipo(u) {
  const tiene = (s) => u.secciones.includes(s);
  const tareas = agenda.listarTareas({ estado: "pendiente", asignada_a: u.id });
  const ahora = new Date().toISOString();
  return {
    rol: "equipo",
    usuario: { id: u.id, nombre: u.nombre, secciones: u.secciones, todos_los_clientes: u.clientes === null },
    zona_horaria: zonaHoraria(),
    tareas, eventos: [], recordatorios: [], memorias: [], avisos: [],
    hoy: { eventos: 0, vencidas: tareas.filter((t) => t.fecha_limite && t.fecha_limite < ahora).length, pendientes: tareas.length },
    conexiones: {},
    crm_sin_responder: tiene("crm") ? (() => { try { return crm.avisosCrm().sin_responder.filter((p) => puedeVerCliente(p.cliente_id)).length; } catch { return 0; } })() : 0,
    contenido_atrasado: tiene("contenido") ? (() => { try { return contenido.listarContenido().filter((p) => p.atrasada && puedeVerCliente(p.cliente_id)).length; } catch { return 0; } })() : 0,
  };
}

api.get("/panel", envolver((req) => {
  if (req.usuario) return panelEquipo(req.usuario);
  guardarUrlBase(req);
  const hoy = agenda.resumenDelDia();
  return {
    rol: "dueno",
    equipo: db.prepare("SELECT COUNT(*) n FROM usuarios WHERE activo = 1").get().n,
    zona_horaria: zonaHoraria(),
    hora_resumen: getAjuste("hora_resumen", process.env.HORA_RESUMEN || "08:00"),
    tareas: agenda.listarTareas({ estado: "pendiente", asignada_a: "dueno" }),
    eventos: agenda.listarEventos({}),
    recordatorios: agenda.listarRecordatorios(),
    memorias: agenda.listarMemorias(),
    avisos: db.prepare("SELECT * FROM avisos ORDER BY id DESC LIMIT 10").all(),
    voz: voz.estadoVoz(),
    hoy: { eventos: hoy.eventos.length, vencidas: hoy.tareas_vencidas.length, pendientes: hoy.total_pendientes },
    conexiones: {
      cerebro: Boolean(process.env.ANTHROPIC_API_KEY),
      whatsapp: whatsappConfigurado(),
      push: db.prepare("SELECT COUNT(*) n FROM suscripciones_push").get().n > 0,
      calendario: true,
      gmail: gmail.gmailConectado(),
      gmail_disponible: gmail.gmailDisponible(),
      gmail_cuenta: gmail.cuentaGmail(),
      outlook: outlook.outlookConectado(),
      outlook_disponible: outlook.outlookDisponible(),
      outlook_cuenta: outlook.cuentaOutlook(),
      higgsfield: higgsfield.higgsfieldDisponible(),
      meta: meta.metaConectado(),
      meta_disponible: meta.metaDisponible(),
      meta_usuario: meta.estado().usuario,
    },
    aprobaciones_pendientes: agencia.listarAprobaciones({ estado: "pendiente" }).length,
    pagos_vencidos: (finanzas.generarMensualidades(), finanzas.listarCobros({ estado: "vencido" }).length),
    contenido_atrasado: (() => { try { return contenido.listarContenido().filter((p) => p.atrasada).length; } catch { return 0; } })(),
    ideas_nuevas: (() => { try { return tendencias.ideasNuevas(); } catch { return 0; } })(),
    sitios_caidos: (() => { try { return seo.sitiosCaidos().length; } catch { return 0; } })(),
    crm_sin_responder: (() => { try { return crm.avisosCrm().sin_responder.length; } catch { return 0; } })(),
    anuncios_sin_resultados: (() => { try { return paidmedia.avisosParaPulso().sin_resultados.length; } catch { return 0; } })(),
  };
}));

api.post("/tareas", envolver((req) => agenda.crearTarea(req.body || {})));
api.patch("/tareas/:id", envolver((req) => agenda.actualizarTarea(Number(req.params.id), req.body || {})));
api.delete("/tareas/:id", envolver((req) => agenda.borrarTarea(Number(req.params.id))));
api.post("/eventos", envolver((req) => agenda.crearEvento(req.body || {})));
api.delete("/eventos/:id", envolver((req) => agenda.borrarEvento(Number(req.params.id))));
api.post("/recordatorios", envolver((req) => agenda.crearRecordatorio(req.body || {})));
api.delete("/recordatorios/:id", envolver((req) => agenda.cancelarRecordatorio(Number(req.params.id))));

api.post("/ajustes", envolver((req) => {
  const { zona_horaria, hora_resumen } = req.body || {};
  if (zona_horaria) {
    new Intl.DateTimeFormat("es", { timeZone: zona_horaria }); // valida
    setAjuste("zona_horaria", zona_horaria);
  }
  if (hora_resumen !== undefined) {
    if (hora_resumen && !/^\d{2}:\d{2}$/.test(hora_resumen)) throw new Error("Hora no válida (HH:MM)");
    setAjuste("hora_resumen", hora_resumen);
  }
  return { ok: true };
}));

api.get("/gmail/conectar", envolver((req) => ({ url: gmail.urlConexion(req) })));
api.post("/gmail/desconectar", envolver(() => { gmail.desconectar(); return { ok: true }; }));
api.get("/outlook/conectar", envolver((req) => ({ url: outlook.urlConexion(req) })));
api.post("/outlook/desconectar", envolver(() => { outlook.desconectar(); return { ok: true }; }));
api.get("/mercados", envolver(() => mercados.verMercados(null, "dia")));
api.get("/noticias", envolver(() => noticias.titulares(4)));
// Tableros de "Mercados y noticias"
api.get("/bolsa/tablero", envolver(() => mercados.tablero()));
api.get("/bolsa/velas/:simbolo", envolver((req) => mercados.velas(req.params.simbolo, String(req.query.periodo || "3m"))));
api.get("/noticias/mapa", envolver(() => panorama.mapa()));
api.get("/noticias/videos", envolver(() => panorama.videos()));
api.get("/noticias/resumen", envolver(() => panorama.resumen(false)));
api.post("/noticias/resumen", envolver(() => panorama.resumen(true)));
api.get("/correo", envolver(() => correo.recientes(25)));
api.get("/correo/mensaje", envolver((req) => correo.leerCorreo(String(req.query.id || ""))));
const datosCorreo = (b = {}) => {
  const texto = (x, max) => (x == null ? undefined : String(x).slice(0, max));
  return {
    cuenta: b.cuenta === "outlook" ? "outlook" : b.cuenta === "gmail" ? "gmail" : undefined,
    para: texto(b.para, 1000), cc: texto(b.cc, 1000), asunto: texto(b.asunto, 300),
    cuerpo: texto(b.cuerpo, 50000), responder_a: texto(b.responder_a, 300) || undefined,
  };
};
api.post("/correo/borrador", envolver((req) => correo.crearBorrador(datosCorreo(req.body))));
api.post("/correo/enviar", envolver((req) => correo.enviarAhora(datosCorreo(req.body))));

// ---------- Voz natural (ElevenLabs) ----------
api.get("/voz", envolver(() => voz.estadoVoz()));
api.post("/voz/encender", envolver((req) => voz.encenderVoz(Boolean(req.body?.activa))));
api.post("/voz/hablar", async (req, res) => {
  try {
    const audio = await voz.sintetizar(String(req.body?.texto || ""));
    res.set({ "Content-Type": "audio/mpeg", "Cache-Control": "private, max-age=86400" }).send(audio);
  } catch (e) {
    console.error("[voz]", e.message);
    res.status(503).json({ error: e.message });
  }
});
api.post(
  "/voz/escuchar",
  express.raw({ type: () => true, limit: voz.MAX_ESCUCHA }),
  async (req, res) => {
    try { res.json(await voz.transcribir(req.body)); } catch (e) {
      console.error("[oído]", e.message);
      res.status(503).json({ error: e.message });
    }
  },
);
api.post(
  "/voz/muestras",
  express.raw({ type: () => true, limit: voz.MAX_MUESTRA }),
  envolver((req) => voz.guardarMuestra(req.body)),
);
api.delete("/voz/muestras", envolver(() => { voz.borrarMuestras(); return voz.estadoVoz(); }));
api.post("/voz/crear", envolver((req) => voz.crearVoz({ nombre: req.body?.nombre, permiso: req.body?.permiso })));
api.delete("/voz", envolver(() => voz.borrarVoz()));

// ---------- Agencia ----------
api.get("/agencia", envolver(() => agencia.tablero()));
api.post("/clientes", envolver((req) => agencia.crearCliente(req.body || {})));
api.get("/clientes/:id", envolver((req) => agencia.fichaCliente(req.params.id)));
api.patch("/clientes/:id", envolver((req) => agencia.actualizarCliente(req.params.id, req.body || {})));
api.get("/cuentas", envolver((req) => (req.usuario
  // Al equipo solo le llega el nombre de sus clientes (sin pagos ni presupuestos)
  ? agencia.listarClientes().filter((c) => c.estado !== "terminado").map((c) => ({ id: c.id, nombre: c.nombre, estado: c.estado }))
  : agencia.cuentas())));

// ---------- Equipo (solo el dueño: el equipo no tiene permiso para estas rutas) ----------
api.get("/equipo", envolver(() => equipo.tableroEquipo()));
api.post("/equipo/personas", envolver((req) => equipo.crearUsuario(req.body || {})));
api.patch("/equipo/personas/:id", envolver((req) => equipo.actualizarUsuario(Number(req.params.id), req.body || {})));
api.delete("/equipo/personas/:id", envolver((req) => equipo.borrarUsuario(Number(req.params.id))));
api.get("/equipo/historial", envolver((req) => equipo.historial({ usuario: req.query.usuario ? String(req.query.usuario) : undefined, limite: req.query.limite })));
api.post("/clientes/:id/gasto", envolver((req) => agencia.registrarGasto({
  cliente: agencia.clienteRequerido(req.params.id).id, plataforma: req.body?.plataforma, monto: req.body?.monto, mes: req.body?.mes || undefined,
})));
// ---------- Finanzas de la agencia y Pulso ----------
api.get("/finanzas", envolver((req) => finanzas.finanzas(req.query.mes ? String(req.query.mes) : undefined)));
api.get("/pulso", envolver(() => finanzas.pulso()));
api.get("/analitica", envolver((req) => reportes.analitica(req.query.mes ? String(req.query.mes) : undefined)));
api.get("/reportes", envolver((req) => {
  const d = reportes.datosReporte(String(req.query.cliente || ""), req.query.mes ? String(req.query.mes) : undefined);
  return { ...d, html: reportes.htmlReporte(d), link: d.link ? reportes.urlCompleta(d.link) : null };
}));
api.get("/reportes/pagina", (req, res) => {
  try {
    const d = reportes.datosReporte(String(req.query.cliente || ""), req.query.mes ? String(req.query.mes) : undefined);
    res.setHeader("Cache-Control", "no-store");
    res.type("html").send(reportes.paginaReporte(d, { imprimir: req.query.imprimir === "1" }));
  } catch (e) { res.status(400).type("text").send(e.message); }
});
api.patch("/reportes", envolver((req) => reportes.guardarReporte(req.body || {})));
api.post("/reportes/link", envolver((req) => {
  guardarUrlBase(req);
  return reportes.crearLink(req.body || {});
}));
api.delete("/reportes/link", envolver((req) => reportes.quitarLink({ cliente: req.query.cliente, mes: req.query.mes })));
const periodoDe = (q) => ({ cliente: q.cliente ? String(q.cliente) : undefined, mes: q.mes ? String(q.mes) : undefined, desde: q.desde ? String(q.desde) : undefined, hasta: q.hasta ? String(q.hasta) : undefined });
api.get("/crm", envolver((req) => crm.tableroCrm(periodoDe(req.query))));
api.get("/crm/reporte", envolver((req) => crmReporte.reporteCrm(periodoDe(req.query))));
api.post("/crm/prospectos", envolver((req) => crm.crearProspecto(req.body || {})));
api.get("/crm/prospectos/:id", envolver((req) => crm.fichaProspecto(Number(req.params.id))));
api.patch("/crm/prospectos/:id", envolver((req) => {
  const b = req.body || {};
  if (b.mover) return crm.moverProspecto(Number(req.params.id), Number(b.mover));
  return crm.actualizarProspecto(Number(req.params.id), b);
}));
api.delete("/crm/prospectos/:id", envolver((req) => crm.borrarProspecto(Number(req.params.id))));
api.post("/crm/prospectos/:id/nota", envolver((req) => crm.notaProspecto(Number(req.params.id), req.body?.texto)));
api.post("/crm/prospectos/:id/sugerir", envolver((req) => crm.sugerirMensaje(Number(req.params.id), req.body || {})));
api.post("/crm/prospectos/:id/borrador", envolver((req) => crm.guardarBorrador(Number(req.params.id), req.body?.texto)));
api.delete("/crm/borradores/:id", envolver((req) => crm.descartarBorrador(Number(req.params.id))));
// Enviar SIEMPRE lo pide el dueño con un toque en la pantalla; DELTA no tiene herramienta para esto.
api.post("/crm/prospectos/:id/enviar", envolver((req) => crm.enviarWhatsAppProspecto(Number(req.params.id), req.body || {})));
api.post("/crm/prospectos/:id/enviado", envolver((req) => crm.marcarEnviado(Number(req.params.id), req.body || {})));
api.post("/crm/meta", envolver(async (req) => {
  const r = await crm.importarDeMeta(String(req.body?.cliente || ""));
  const faltan = await meta.permisosFaltantes();
  if (faltan) setAjuste("crm_meta_faltan", JSON.stringify(faltan));
  return { ...r, faltan: (faltan || []).map((k) => meta.PERMISOS_CRM[k]) };
}));
api.get("/crm/fuentes", envolver((req) => ({ fuentes: crmExternos.listarFuentes(String(req.query.cliente || "")), tipos: crmExternos.TIPOS })));
api.post("/crm/fuentes", envolver((req) => crmExternos.conectarFuente(req.body || {})));
api.post("/crm/fuentes/:id/sincronizar", envolver((req) => crmExternos.sincronizarFuente(Number(req.params.id))));
api.post("/crm/fuentes/:id/leer", envolver((req) => crmExternos.leerChatsEnFondo(Number(req.params.id), { max: 150 })));
api.put("/crm/fuentes/:id/venta-etiqueta", envolver((req) => crmExternos.ventaPorEtiqueta(Number(req.params.id), Boolean(req.body?.si))));
api.delete("/crm/fuentes/:id", envolver((req) => crmExternos.quitarFuente(Number(req.params.id))));
api.get("/crm/config", envolver((req) => ({ ...crm.configCrm(String(req.query.cliente || "")), whatsapp_token: Boolean(process.env.WHATSAPP_TOKEN) })));
api.put("/crm/config", envolver((req) => crm.configurarCrm(req.body || {})));
api.put("/crm/utilidad", envolver((req) => crm.guardarUtilidad(req.body || {})));
api.get("/seo", envolver((req) => seo.tableroSeo({ cliente: req.query.cliente ? String(req.query.cliente) : undefined })));
api.put("/seo/config", envolver((req) => seo.configurarSeo(req.body || {})));
api.post("/seo/revisar", envolver((req) => seo.revisarSitio(req.body?.cliente)));
api.get("/seo/propiedades", envolver(() => seo.propiedades()));
api.get("/seo/google/conectar", envolver((req) => ({ url: seo.urlConexion(req) })));
api.post("/seo/google/desconectar", envolver(() => { seo.desconectarGoogle(); return { ok: true }; }));
api.get("/tendencias", envolver((req) => tendencias.tableroTendencias({ cliente: req.query.cliente ? String(req.query.cliente) : undefined })));
api.put("/tendencias/config", envolver((req) => tendencias.configurarTendencias(req.body || {})));
api.post("/tendencias/buscar", envolver((req) => tendencias.buscarTendencias(req.body?.cliente)));
api.post("/tendencias/ideas/:id/contenido", envolver((req) => tendencias.ideaAContenido(Number(req.params.id), req.body || {})));
api.delete("/tendencias/ideas/:id", envolver((req) => tendencias.descartarIdea(Number(req.params.id))));
api.get("/contenido", envolver((req) => contenido.tableroContenido({ cliente: req.query.cliente ? String(req.query.cliente) : undefined, mes: req.query.mes ? String(req.query.mes) : undefined })));
api.post("/contenido", envolver((req) => contenido.crearContenido(req.body || {})));
api.patch("/contenido/:id", envolver((req) => {
  const b = req.body || {};
  if (b.mover) return contenido.moverContenido(Number(req.params.id), Number(b.mover));
  return contenido.actualizarContenido(Number(req.params.id), b);
}));
api.delete("/contenido/:id", envolver((req) => contenido.borrarContenido(Number(req.params.id))));
api.get("/paidmedia", envolver((req) => paidmedia.paidMedia(req.query.mes ? String(req.query.mes) : undefined)));
api.put("/paidmedia/resultados", envolver((req) => paidmedia.registrarResultados(req.body || {})));
api.delete("/paidmedia/resultados", envolver((req) => paidmedia.borrarResultados({ cliente: req.query.cliente, mes: req.query.mes })));
// Crear campañas (quedan EN PAUSA) y botones de Paid media. Solo el dueño: el equipo no tiene permiso para estas rutas.
// Encender, pausar y cambiar presupuesto SIEMPRE lo pide el dueño con un toque; DELTA (el chat) no tiene herramienta para esto.
api.get("/campanas", envolver(async (req) => ({ ...(await campanas.estado()), campanas: campanas.listar({ cliente: req.query.cliente || undefined }) })));
api.post("/campanas", envolver((req) => campanas.crear(req.body || {})));
api.get("/campanas/:id", envolver((req) => campanas.obtener(req.params.id) || Promise.reject(new Error("No existe esa campaña"))));
api.patch("/campanas/:id", envolver((req) => campanas.editar(req.params.id, req.body || {})));
api.delete("/campanas/:id", envolver((req) => campanas.descartar(req.params.id)));
api.post("/campanas/:id/imagen", envolver((req) => campanas.generarImagen(req.params.id, req.body || {})));
api.post("/campanas/:id/meta", envolver((req) => campanas.subirAMeta(req.params.id)));
api.post("/campanas/:id/encender", envolver((req) => campanas.encender(req.params.id)));
api.get("/paidmedia/campanas/:id/presupuesto", envolver((req) => campanas.presupuesto(req.params.id)));
api.put("/paidmedia/campanas/:id/presupuesto", envolver((req) => campanas.cambiarPresupuesto(req.params.id, req.body?.diario)));
api.put("/paidmedia/campanas/:id/estado", envolver((req) => campanas.cambiarEstado(req.params.id, Boolean(req.body?.activa))));

// Analizador de anuncios (solo el dueño). Los cuadros llegan en un cuerpo grande, así que no pasan por
// el lector de JSON general (200 kb): el navegador los manda como "application/x-delta-analisis".
api.get("/analisis", envolver((req) => ({ ...analizador.estado(), oido: voz.estadoVoz().oido, ffmpeg: video.ffmpegListo(), max_subida_mb: video.MAX_SUBIDA / 1048576, analisis: analizador.listar({ cliente: req.query.cliente || undefined }) })));
api.post(
  "/analisis",
  express.raw({ type: "application/x-delta-analisis", limit: analizador.MAX_CUERPO }),
  envolver((req) => {
    let datos;
    try { datos = JSON.parse(Buffer.isBuffer(req.body) ? req.body.toString("utf8") : "{}"); } catch { throw new Error("No pude leer el anuncio"); }
    return analizador.analizar(datos);
  }),
);
api.post(
  "/analisis/transcribir",
  express.raw({ type: () => true, limit: analizador.MAX_VIDEO }),
  async (req, res) => {
    // Si no hay ElevenLabs o falla, se sigue sin transcripción: el análisis no depende de esto.
    if (!voz.estadoVoz().oido) return res.json({ texto: "", sin_oido: true });
    try { res.json(await voz.transcribir(req.body)); } catch (e) {
      console.error("[analizador] transcribir", e.message);
      res.json({ texto: "", error: "No pude sacar lo que se dice en el video" });
    }
  },
);
// Plan B para videos que el navegador no puede abrir (HEVC del iPhone, ProRes, muy pesados) y para sacar
// el audio de videos de más de 25 MB: el servidor los abre con ffmpeg. ?cuadros=0 → solo el audio.
api.post("/analisis/video", async (req, res) => {
  let archivo = null;
  try {
    archivo = await video.recibirArchivo(req);
    const conCuadros = req.query.cuadros !== "0";
    const v = await video.abrirVideo(archivo.ruta, { cuadros: conCuadros, audio: voz.estadoVoz().oido, max_cuadros: analizador.MAX_CUADROS });
    let transcripcion = "";
    if (v.mp3) {
      try { transcripcion = (await voz.transcribir(v.mp3)).texto || ""; } catch (e) { console.error("[analizador] transcribir", e.message); }
    }
    res.json({ cuadros: v.cuadros, duracion: v.duracion, transcripcion });
  } catch (e) {
    console.error("[analizador] video", e.message);
    if (!res.headersSent) res.status(400).json({ error: e.message || "No pude abrir ese video" });
  } finally {
    if (archivo) fs.rmSync(archivo.ruta, { force: true });
  }
});
api.get("/analisis/:id", envolver((req) => analizador.obtener(req.params.id) || Promise.reject(new Error("No existe ese análisis"))));
api.delete("/analisis/:id", envolver((req) => analizador.borrar(req.params.id)));
api.post("/analisis/:id/reporte", envolver((req) => analizador.reporte(req.params.id, req.body || {})));
api.get("/analisis/:id/miniatura", (req, res) => {
  const p = analizador.miniatura(req.params.id);
  if (!p) return res.status(404).end();
  res.set({ "Cache-Control": "private, max-age=86400" }).sendFile(path.resolve(p));
});
// Radar de competencia (solo el dueño): anuncios de la competencia con 90+ días activos (Apify) y por qué funcionan.
api.get("/radar", envolver((req) => ({ ...radar.estado(), ...(req.query.cliente ? radar.tablero(req.query.cliente) : {}) })));
api.post("/radar/competidores", envolver((req) => radar.agregarCompetidor(req.body || {})));
api.delete("/radar/competidores/:id", envolver((req) => radar.quitarCompetidor(req.params.id)));
api.post("/radar/buscar", envolver((req) => radar.buscar(req.body || {})));
api.put("/radar/anuncios/:id/tablero", envolver((req) => radar.guardar(req.params.id, Boolean(req.body?.guardado))));
api.delete("/radar/anuncios/:id", envolver((req) => radar.borrar(req.params.id)));
api.get("/radar/anuncios/:id/miniatura", (req, res) => {
  const p = radar.miniatura(req.params.id);
  if (!p) return res.status(404).end();
  res.set({ "Cache-Control": "private, max-age=86400" }).sendFile(path.resolve(p));
});
// Laboratorio de virales (solo el dueño): link de un reel/TikTok/YouTube viral → patrón y guion o carrusel para un cliente.
api.get("/virales", envolver((req) => ({ ...virales.estado(), virales: virales.listar({ cliente: req.query.cliente || undefined }) })));
api.post("/virales", envolver((req) => virales.crear(req.body || {})));
api.get("/virales/:id", envolver((req) => virales.obtener(req.params.id) || Promise.reject(new Error("Ese viral ya no está"))));
api.post("/virales/:id/recrear", envolver((req) => virales.recrear(req.params.id, req.body || {})));
api.post("/virales/:id/reintentar", envolver((req) => virales.reintentar(req.params.id)));
api.post("/virales/:id/contenido", envolver((req) => virales.mandarAContenido(req.params.id, req.body || {})));
api.delete("/virales/:id", envolver((req) => virales.borrar(req.params.id)));
api.get("/virales/:id/miniatura", (req, res) => {
  const p = virales.miniatura(req.params.id);
  if (!p) return res.status(404).end();
  res.set({ "Cache-Control": "private, max-age=86400" }).sendFile(path.resolve(p));
});
// Editor de reels (solo el dueño): sube el clip crudo → DELTA lo edita copiando un estilo; luego se cambia frase por frase.
const mandarArchivo = (res, p, { descargar, tipo } = {}) => {
  if (!p) return res.status(404).end();
  if (descargar) res.attachment(descargar);
  res.set({ "Cache-Control": "private, max-age=3600" });
  if (tipo) res.type(tipo);
  res.sendFile(path.resolve(p));
};
api.get("/editor", envolver((req) => ({ ...editor.estado(), reels: editor.listar({ cliente: req.query.cliente || undefined }) })));
api.get("/editor/estilo/:cliente", envolver((req) => editor.estiloDeCliente(agencia.clienteRequerido(req.params.cliente).id)));
// "Que se vea como": estilos de la casa y reels de ejemplo que DELTA estudió
api.get("/editor/referencias", envolver((req) => editorReferencias.listar({ cliente: req.query.cliente || undefined })));
api.post("/editor/referencias", async (req, res) => {
  let archivo = null;
  try {
    archivo = await video.recibirArchivo(req);
    const { _tarea, ...r } = editorReferencias.subir({ archivo: archivo.ruta, cliente: req.query.cliente || undefined, nombre: req.query.nombre });
    archivo = null;
    res.json(r);
  } catch (e) {
    console.error("[referencias] subir", e.message);
    if (!res.headersSent) res.status(400).json({ error: e.message || "No pude recibir ese video" });
  } finally {
    if (archivo) fs.rmSync(archivo.ruta, { force: true });
  }
});
api.patch("/editor/referencias/:id", envolver((req) => editorReferencias.renombrar(req.params.id, req.body?.nombre)));
api.delete("/editor/referencias/:id", envolver((req) => editorReferencias.borrar(req.params.id)));
api.get("/editor/referencias/:id/miniatura", (req, res) => mandarArchivo(res, editorReferencias.miniatura(req.params.id)));
// El clip llega tal cual (sin JSON); cliente, estilo, color y título van en la dirección.
api.post("/editor", async (req, res) => {
  let archivo = null;
  try {
    agencia.clienteRequerido(req.query.cliente);
    archivo = await video.recibirArchivo(req);
    const q = req.query;
    const r = await editor.crear({ archivo: archivo.ruta, cliente: q.cliente, referencia: q.referencia || undefined, estilo: q.estilo || undefined, color: q.color || undefined, gancho: q.gancho !== "0", titulo: q.titulo, mantener: q.mantener === "1" });
    archivo = null;
    res.json(r);
  } catch (e) {
    console.error("[editor] subir", e.message);
    if (!res.headersSent) res.status(400).json({ error: e.message || "No pude recibir ese video" });
  } finally {
    if (archivo) fs.rmSync(archivo.ruta, { force: true });
  }
});
api.get("/editor/:id", envolver((req) => editor.obtenerCompleto(req.params.id) || Promise.reject(new Error("Ese reel ya no está"))));
api.put("/editor/:id/edicion", envolver((req) => editor.guardarEdicion(req.params.id, req.body || {}) && editor.obtenerCompleto(req.params.id)));
api.post("/editor/:id/pedir", envolver(async (req) => { const r = await editor.pedir(req.params.id, req.body?.texto); return { respuesta: r.respuesta, reel: editor.obtenerCompleto(req.params.id) }; }));
api.post("/editor/:id/armar", envolver((req) => editor.armarDeNuevo(req.params.id)));
api.post("/editor/:id/rehacer", envolver((req) => editor.rehacer(req.params.id, req.body || {})));
api.post("/editor/:id/reintentar", envolver((req) => editor.reintentar(req.params.id)));
api.post("/editor/:id/contenido", envolver((req) => editor.mandarAContenido(req.params.id)));
api.delete("/editor/:id", envolver((req) => editor.borrar(req.params.id)));
api.get("/editor/:id/video", (req, res) => mandarArchivo(res, editor.archivo(req.params.id, "video"), { descargar: req.query.descargar && `reel-${Number(req.params.id)}.mp4` }));
api.get("/editor/:id/vista", (req, res) => mandarArchivo(res, editor.archivo(req.params.id, "vista"), { tipo: "video/mp4" }));
api.get("/editor/:id/miniatura", (req, res) => mandarArchivo(res, editor.archivo(req.params.id, "miniatura")));
// Imágenes para poner encima (capturas, fotos)
api.post("/editor/:id/imagen", async (req, res) => {
  let archivo = null;
  try {
    archivo = await video.recibirArchivo(req);
    if (fs.statSync(archivo.ruta).size > editor.MAX_IMAGEN_MB * 1048576) throw new Error(`La imagen pesa más de ${editor.MAX_IMAGEN_MB} MB.`);
    res.json(editor.subirImagen(req.params.id, fs.readFileSync(archivo.ruta), req.query.tipo || req.get("x-tipo")));
  } catch (e) {
    if (!res.headersSent) res.status(400).json({ error: e.message || "No pude recibir esa imagen" });
  } finally {
    if (archivo) fs.rmSync(archivo.ruta, { force: true });
  }
});
api.get("/editor/:id/imagen/:f", (req, res) => mandarArchivo(res, editor.archivo(req.params.id, "imagen", req.params.f)));
api.post("/editor/:id/ganchos", envolver((req) => editor.crearGanchos(req.params.id)));
api.get("/editor/:id/gancho/:n", (req, res) => mandarArchivo(res, editor.archivo(req.params.id, req.query.miniatura ? "gancho_miniatura" : "gancho", req.params.n), { descargar: req.query.descargar && `reel-${Number(req.params.id)}-gancho-${Number(req.params.n)}.mp4` }));
// Estudio de portadas
api.post("/editor/:id/portada/caras", envolver((req) => { const { _tarea, ...r } = portadas.buscarCaras(req.params.id); return r; }));
api.put("/editor/:id/portada", envolver((req) => portadas.cambiar(req.params.id, req.body || {})));
api.post("/editor/:id/portada/hacer", envolver((req) => portadas.hacer(req.params.id)));
api.get("/editor/:id/portada/cara/:n", (req, res) => mandarArchivo(res, editor.archivo(req.params.id, req.query.chica ? "cara_chica" : "cara", req.params.n)));
api.get("/editor/:id/portada/vertical", (req, res) => mandarArchivo(res, editor.archivo(req.params.id, "portada_vertical"), { descargar: req.query.descargar && `portada-reel-${Number(req.params.id)}.png` }));
api.get("/editor/:id/portada/feed", (req, res) => mandarArchivo(res, editor.archivo(req.params.id, "portada_feed"), { descargar: req.query.descargar && `portada-reel-${Number(req.params.id)}-4x5.png` }));
api.get("/editor/:id/perfil", envolver((req) => { const r = editor.obtener(req.params.id); if (!r) throw new Error("Ese reel ya no está"); return portadas.perfil(r.cliente_id); }));
// Estudio de reels (solo el dueño): ficha de marca, calendario del mes, biblioteca de tomas y plan de contenido.
api.get("/marca/:cliente", envolver((req) => estudioReels.fichaMarca(req.params.cliente)));
api.put("/marca/:cliente", envolver((req) => estudioReels.guardarFicha(req.params.cliente, req.body || {})));
api.post("/marca/:cliente/borrador", envolver((req) => estudioReels.borradorFicha(req.params.cliente)));
api.get("/calendario-contenido", envolver((req) => estudioReels.calendario({ mes: req.query.mes, cliente: req.query.cliente || undefined })));
api.get("/tomas", envolver((req) => ({ ...estudioReels.listarTomas({ cliente: req.query.cliente || undefined, tipo: req.query.tipo || undefined, buscar: req.query.buscar || undefined }), max_subida_mb: video.MAX_SUBIDA / 1048576 })));
api.post("/tomas", async (req, res) => {
  let archivo = null;
  try {
    agencia.clienteRequerido(req.query.cliente);
    archivo = await video.recibirArchivo(req);
    const r = await estudioReels.subirToma({ archivo: archivo.ruta, cliente: req.query.cliente, nombre: req.query.nombre });
    archivo = null;
    res.json(r);
  } catch (e) {
    console.error("[tomas] subir", e.message);
    if (!res.headersSent) res.status(400).json({ error: e.message || "No pude recibir ese video" });
  } finally {
    if (archivo) fs.rmSync(archivo.ruta, { force: true });
  }
});
api.patch("/tomas/:id", envolver((req) => estudioReels.cambiarToma(req.params.id, req.body || {})));
api.delete("/tomas/:id", envolver((req) => estudioReels.borrarToma(req.params.id)));
api.post("/tomas/:id/editar", envolver(async (req) => {
  const b = req.body || {};
  const t = estudioReels.copiaTemporal(req.params.id);
  const e = editor.estiloDeCliente(t.cliente_id);
  return editor.crear({ archivo: t.ruta, cliente: t.cliente_id, referencia: b.referencia || e.referencia, color: b.color || e.color, gancho: b.gancho ?? e.gancho, titulo: b.titulo, mantener: b.mantener ?? e.mantener });
}));
for (const cual of ["video", "miniatura"]) {
  api.get(`/tomas/:id/${cual}`, (req, res) => {
    const a = estudioReels.archivoToma(req.params.id, cual);
    if (!a) return res.status(404).end();
    if (req.query.descargar) res.attachment(a.nombre || `toma-${req.params.id}.mp4`);
    res.set({ "Cache-Control": "private, max-age=3600" });
    // Los clips se guardan sin extensión: se le dice al navegador que es video
    if (cual === "video") res.type("video/mp4");
    res.sendFile(path.resolve(a.ruta));
  });
}
api.get("/plan-contenido/:cliente", envolver((req) => estudioReels.obtenerPlan(req.params.cliente)));
api.post("/plan-contenido/:cliente", envolver((req) => { const { _tarea, ...r } = estudioReels.pedirPlan(req.params.cliente); return r; }));
api.post("/cobros", envolver((req) => finanzas.registrarCobro(req.body || {})));
api.patch("/cobros/:id", envolver((req) => {
  const b = req.body || {};
  if (b.pagado !== undefined) return finanzas.marcarPagado(Number(req.params.id), b.pagado);
  return finanzas.actualizarCobro(Number(req.params.id), b);
}));
api.delete("/cobros/:id", envolver((req) => finanzas.borrarCobro(Number(req.params.id))));
api.post("/gastos", envolver((req) => finanzas.registrarGastoAgencia(req.body || {})));
api.delete("/gastos/:id", envolver((req) => finanzas.borrarGasto(Number(req.params.id))));
// Junta con el cliente: es un evento normal de la agenda, ligado al cliente (avisa igual que los demás).
api.post("/clientes/:id/junta", envolver((req) => {
  const c = agencia.clienteRequerido(req.params.id);
  const titulo = String(req.body?.titulo || "").trim().slice(0, 200) || `Junta con ${c.nombre}`;
  if (!req.body?.inicio) throw new Error("La junta necesita fecha y hora");
  return agenda.crearEvento({ titulo, inicio: String(req.body?.inicio || ""), lugar: req.body?.lugar ? String(req.body.lugar).slice(0, 200) : undefined, cliente: c.nombre });
}));
// Meta: qué páginas, Instagram y cuentas de anuncios encontró DELTA y de qué cliente es cada una.
api.get("/meta", envolver(() => meta.estado()));
api.get("/meta/conectar", envolver((req) => ({ url: meta.urlConexion(req) })));
api.post("/meta/desconectar", envolver(() => { meta.desconectar(); return { ok: true }; }));
api.post("/meta/actualizar", envolver(() => meta.actualizarTodo()));
api.patch("/meta/activos/:id", envolver((req) => meta.ligar(req.params.id, req.body?.cliente_id ?? null)));
api.post("/clientes/:id/meta", envolver(async (req) => {
  const c = agencia.clienteRequerido(req.params.id);
  await meta.sincronizarCliente(c.id);
  return agencia.metaDeCliente(c.id);
}));
api.post("/proyectos", envolver((req) => agencia.crearProyecto(req.body || {})));
api.patch("/proyectos/:id", envolver((req) => agencia.actualizarProyecto(Number(req.params.id), req.body || {})));
api.get("/departamentos", envolver(() => {
  const trabajos = agencia.listarTrabajos({ limite: 100 });
  return DEPARTAMENTOS.map(({ id, nombre, resumen }) => {
    const suyos = trabajos.filter((t) => t.departamento === id);
    return {
      id, nombre, resumen,
      trabajando: suyos.filter((t) => t.estado === "en_proceso").length,
      ultimo: suyos[0] ? { fecha: suyos[0].terminado || suyos[0].creado, estado: suyos[0].estado } : null,
      trabajos: suyos.slice(0, 6).map(({ resultado, ...t }) => ({ ...t, extracto: (resultado || "").slice(0, 200) })),
    };
  });
}));
api.post("/departamentos/:id/encargo", envolver((req) => encargar({
  departamento: req.params.id,
  encargo: String(req.body?.encargo || "").slice(0, 4000),
  cliente: req.body?.cliente || undefined,
  origen: "app",
})));
api.get("/trabajos/:id", envolver((req) => {
  const t = agencia.obtenerTrabajo(req.params.id);
  if (!t) throw new Error("No existe ese trabajo");
  return t;
}));
api.get("/aprobaciones", envolver((req) => agencia.listarAprobaciones({ estado: String(req.query.estado || "pendiente") })));
api.post("/aprobaciones/:id", envolver((req) => agencia.resolverAprobacion(Number(req.params.id), req.body?.decision, req.body?.comentario)));

// ---------- Estudio de diseño ----------
api.get("/diseno", envolver((req) => ({
  piezas: diseno.listarPiezas({ trabajo_id: req.query.trabajo || undefined }),
  higgsfield: higgsfield.estado(),
  puede_renderizar: diseno.puedeRenderizar(),
  habilidades: habilidades.activas().length,
})));
api.delete("/diseno/piezas/:id", envolver((req) => diseno.borrarPieza(req.params.id)));
// Respaldo: copia completa de los datos para guardarla en la computadora (solo el dueño).
api.get("/respaldo", envolver(() => respaldo.estadoRespaldo()));
api.put("/respaldo/correo", envolver((req) => respaldo.activarCorreoSemanal(Boolean(req.body?.activo))));
api.post("/respaldo/correo/enviar", envolver(() => respaldo.enviarRespaldoPorCorreo()));
api.get("/respaldo/descargar", (req, res) => {
  try {
    const r = respaldo.crearRespaldo();
    res.set({ "Content-Type": "application/gzip", "Content-Disposition": `attachment; filename="${r.nombre}"`, "Cache-Control": "private, no-store" }).send(r.datos);
  } catch (e) { console.error("[respaldo]", e); res.status(500).json({ error: "No pude armar la copia. Intente de nuevo." }); }
});
api.get("/diseno/piezas/:id/zip", (req, res) => {
  try {
    const z = diseno.zipDePieza(req.params.id);
    res.set({ "Content-Type": "application/zip", "Content-Disposition": `attachment; filename="${z.nombre}"`, "Cache-Control": "private, no-store" }).send(z.datos);
  } catch (e) { res.status(404).json({ error: e.message }); }
});
api.get("/diseno/piezas/:id/:archivo", (req, res) => {
  const a = diseno.archivoDePieza(req.params.id, req.params.archivo);
  if (!a) return res.status(404).json({ error: "No existe" });
  if (req.query.descargar) res.attachment(`${a.pieza.titulo.replace(/[^\w\sáéíóúñü-]/gi, "").trim() || "diseno"}-${req.params.archivo}`);
  res.set({ "Content-Type": a.tipo, "Cache-Control": "private, max-age=300" }).sendFile(path.resolve(a.ruta));
});
api.get("/diseno/medios/:id", (req, res) => {
  const a = diseno.archivoDeMedio(req.params.id);
  if (!a) return res.status(404).json({ error: "No existe" });
  res.set({ "Content-Type": a.tipo, "Cache-Control": "private, max-age=3600" }).sendFile(path.resolve(a.ruta));
});

// ---------- Habilidades (las skills del dueño) ----------
api.get("/habilidades", envolver(() => habilidades.listar()));
api.post(
  "/habilidades",
  express.raw({ type: () => true, limit: 15 * 1024 * 1024 }),
  envolver((req) => habilidades.importar(req.body, decodeURIComponent(String(req.get("x-nombre") || "")))),
);
api.patch("/habilidades/:nombre", envolver((req) => habilidades.cambiar(req.params.nombre, Boolean(req.body?.activa))));
api.delete("/habilidades/:nombre", envolver((req) => habilidades.borrar(req.params.nombre)));

api.get("/push/llave", envolver(() => ({ llave: llavesPush().publicKey })));
api.post("/push/suscribir", envolver((req) => { guardarSuscripcion(req.body); return { ok: true }; }));
api.post("/salir-de-todo", (_req, res) => {
  seg.cerrarTodas();
  seg.borrarCookie(res);
  res.json({ ok: true });
});
api.post("/push/prueba", envolver(async () => { await avisar("Prueba de aviso. Si ves esto, todo funciona perfecto."); return { ok: true }; }));

// Mi Mac (solo el dueño: el equipo no tiene permiso para estas rutas)
api.get("/mac", envolver(() => mac.estado()));
api.post("/mac/codigo", envolver(() => mac.nuevoCodigo()));
api.post("/mac/desvincular", envolver((req) => mac.desvincular(req.body?.id)));
api.post("/mac/control", envolver((req) => mac.activarControl(Boolean(req.body?.activo))));
api.get("/mac/despertar", envolver(() => mac.despertarReciente()));

// Avisos en tiempo real para la pantalla abierta
api.get("/vivo", (req, res) => {
  res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
  res.flushHeaders();
  const quitar = suscribirPantalla((d) => res.write(`data: ${JSON.stringify(d)}\n\n`));
  const latido = setInterval(() => res.write(": ok\n\n"), 25000);
  req.on("close", () => { quitar(); clearInterval(latido); });
});

// Errores al recibir datos (por ejemplo, un archivo demasiado grande).
api.use((err, _req, res, _next) => {
  const grande = err?.type === "entity.too.large";
  res.status(grande ? 413 : 400).json({ error: grande ? "El archivo es demasiado grande." : "No se pudo recibir eso." });
});

app.use("/api", api);

// ---------- App (PWA) ----------
app.use(express.static(path.join(aqui, "..", "public"), { extensions: ["html"] }));
app.get("/salud", (_req, res) => res.json({ ok: true }));

const PUERTO = Number(process.env.PORT || 3000);
app.listen(PUERTO, () => {
  console.log(`DELTA en línea: http://localhost:${PUERTO}`);
  iniciarVigilante();
  iniciarRutinas();
  meta.iniciarMeta();
  reportes.iniciarReportes();
  tendencias.iniciarTendencias();
  seo.iniciarSeo();
  crm.iniciarCrm();
  radar.iniciarRadar();
  virales.iniciarVirales();
  editor.iniciarEditor();
  estudioReels.iniciarEstudio();
  // Kommo, GoHighLevel y Pancake de los clientes: cada hora (solo lectura)
  setTimeout(() => crmExternos.sincronizarTodas().catch(() => {}), 120e3);
  setInterval(() => crmExternos.sincronizarTodas().catch(() => {}), 3600e3);
});
