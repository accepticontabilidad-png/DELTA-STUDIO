// Estudio de reels: Calendario del mes, Biblioteca de tomas, Plan de contenido y Ficha de marca.
const $ = (s) => document.querySelector(s);

export function iniciarEstudioReels(h) {
  const { api, esc, guardado, avisar } = h;
  let clientes = [];
  const cifra = (n) => (n === null || n === undefined ? "—" : Number(n) >= 1e6 ? `${(n / 1e6).toFixed(1)} M` : Number(n) >= 1e4 ? `${Math.round(n / 1e3)} mil` : Number(n).toLocaleString("es-MX"));
  const fechaCorta = (iso) => { try { return new Date(iso).toLocaleDateString("es-MX", { day: "numeric", month: "short" }); } catch { return ""; } };

  async function prepararClientes() {
    if (!clientes.length) clientes = (await api("/cuentas")).filter((c) => c.estado !== "terminado");
  }
  // Un mismo cliente elegido en las 4 pantallas (y en el editor)
  const clienteElegido = () => guardado.get("delta_est_cliente") || guardado.get("delta_ed_cliente") || String(clientes[0]?.id || "");
  function llenarSelect(sel, { todos = false } = {}) {
    const elegido = sel.dataset.listo ? sel.value : (todos ? (guardado.get("delta_cm_cliente") || "") : clienteElegido());
    sel.innerHTML = (todos ? `<option value="">Todos los clientes</option>` : "") + clientes.map((c) => `<option value="${c.id}" ${String(c.id) === String(elegido) ? "selected" : ""}>${esc(c.nombre)}</option>`).join("");
    if (!todos && !sel.value && clientes[0]) sel.value = String(clientes[0].id);
    sel.dataset.listo = "1";
  }

  // =================================================================
  //  Calendario del mes
  // =================================================================
  let mesCm = null;
  const TIPOS_CM = { pieza: "Contenido", reel: "Reel editado", ganchos: "Prueba de ganchos", guion: "Guion / viral", toma: "Toma nueva" };
  const moverMes = (m, d) => { const [a, mm] = m.split("-").map(Number); const x = new Date(Date.UTC(a, mm - 1 + d, 1)); return x.toISOString().slice(0, 7); };

  async function cargarCalendario() {
    if (h.esEquipo?.()) return;
    await prepararClientes();
    llenarSelect($("#cm-cliente"), { todos: true });
    const q = new URLSearchParams();
    if (mesCm) q.set("mes", mesCm);
    if ($("#cm-cliente").value) q.set("cliente", $("#cm-cliente").value);
    const d = await api(`/calendario-contenido?${q}`);
    mesCm = d.mes;
    const [a, m] = d.mes.split("-").map(Number);
    $("#cm-hoy").textContent = new Date(Date.UTC(a, m - 1, 15)).toLocaleDateString("es-MX", { month: "long", year: "numeric", timeZone: "UTC" });
    $("#cm-leyenda").innerHTML = Object.entries(TIPOS_CM).map(([k, n]) => `<span class="cm-tipo t-${k}"><i></i>${n} <b>${d.totales[{ pieza: "piezas", reel: "reels", ganchos: "ganchos", guion: "guiones", toma: "tomas" }[k]] || 0}</b></span>`).join("");
    const dias = new Date(Date.UTC(a, m, 0)).getUTCDate();
    const primero = (new Date(Date.UTC(a, m - 1, 1)).getUTCDay() + 6) % 7; // lunes = 0
    const porDia = new Map();
    for (const it of d.items) { if (!porDia.has(it.dia)) porDia.set(it.dia, []); porDia.get(it.dia).push(it); }
    let html = "";
    for (let k = 0; k < primero; k++) html += `<div class="cm-dia vacio"></div>`;
    for (let n = 1; n <= dias; n++) {
      const dia = `${d.mes}-${String(n).padStart(2, "0")}`;
      const its = porDia.get(dia) || [];
      html += `<div class="cm-dia ${dia === d.hoy ? "hoy" : ""} ${its.length ? "con" : ""}">
        <span class="cm-num">${n}</span>
        ${its.slice(0, 4).map((i) => `<button type="button" class="cm-item t-${esc(i.tipo)}" data-cm-ir="${esc(i.ir)}" data-cm-tipo="${esc(i.tipo)}" data-cm-id="${i.id}" title="${esc(`${TIPOS_CM[i.tipo]} · ${i.cliente} · ${i.titulo} — ${i.detalle || ""}`)}"><i></i><span>${esc(i.titulo)}</span></button>`).join("")}
        ${its.length > 4 ? `<button type="button" class="cm-mas" data-cm-dia="${dia}">+${its.length - 4} más</button>` : ""}
      </div>`;
    }
    $("#cm-mes").innerHTML = html;
    $("#cm-mes").dataset.items = JSON.stringify(d.items);
  }
  $("#cm-antes").addEventListener("click", () => { mesCm = moverMes(mesCm, -1); cargarCalendario().catch((e) => avisar(e.message)); });
  $("#cm-despues").addEventListener("click", () => { mesCm = moverMes(mesCm, 1); cargarCalendario().catch((e) => avisar(e.message)); });
  $("#cm-hoy").addEventListener("click", () => { mesCm = null; cargarCalendario().catch((e) => avisar(e.message)); });
  $("#cm-cliente").addEventListener("change", (e) => { guardado.set("delta_cm_cliente", e.target.value); cargarCalendario().catch((err) => avisar(err.message)); });
  $("#cm-mes").addEventListener("click", (e) => {
    const mas = e.target.closest("[data-cm-dia]");
    if (mas) {
      const items = JSON.parse($("#cm-mes").dataset.items || "[]").filter((i) => i.dia === mas.dataset.cmDia);
      avisar(items.map((i) => `${TIPOS_CM[i.tipo]}: ${i.titulo} (${i.cliente})`).join(" · "));
      return;
    }
    const b = e.target.closest("[data-cm-ir]");
    if (!b) return;
    if (b.dataset.cmIr === "editor" && h.abrirReel) h.abrirReel(Number(b.dataset.cmId));
    else location.hash = `#/${b.dataset.cmIr}`;
  });

  // =================================================================
  //  Biblioteca de tomas
  // =================================================================
  let tipoTm = "";
  let infoTm = null;
  let subiendoTm = false;
  let relojTm = null;
  async function cargarTomas() {
    if (h.esEquipo?.()) return;
    await prepararClientes();
    llenarSelect($("#tm-cliente"));
    const q = new URLSearchParams({ cliente: $("#tm-cliente").value });
    if (tipoTm) q.set("tipo", tipoTm);
    const b = $("#tm-buscar").value.trim();
    if (b) q.set("buscar", b);
    infoTm = await api(`/tomas?${q}`);
    const total = Object.values(infoTm.por_tipo).reduce((s, n) => s + n, 0);
    $("#tm-tipos").innerHTML = `<button type="button" class="rd-pestana ${tipoTm ? "" : "activa"}" data-tm-tipo="">Todas <small>${total}</small></button>` +
      Object.entries(infoTm.tipos).map(([k, t]) => `<button type="button" class="rd-pestana ${tipoTm === k ? "activa" : ""}" data-tm-tipo="${esc(k)}" title="${esc(t.detalle)}">${esc(t.nombre)} <small>${infoTm.por_tipo[k] || 0}</small></button>`).join("");
    const e = infoTm.espacio;
    $("#tm-espacio").textContent = `Ocupado: ${(e.usados_mb / 1024).toFixed(1)} de ${(e.max_mb / 1024).toFixed(0)} GB.`;
    $("#tm-lista").innerHTML = infoTm.tomas.length ? infoTm.tomas.map(tarjetaToma).join("")
      : `<p class="pg-vacio rd-vacio">${b || tipoTm ? "No encontré tomas así." : "Sube los clips de este cliente (puedes elegir varios a la vez) y DELTA los acomoda por tipo."}</p>`;
    clearTimeout(relojTm);
    if (infoTm.tomas.some((t) => t.estado === "viendo")) relojTm = setTimeout(() => { if (location.hash === "#/tomas") cargarTomas().catch(() => {}); }, 4e3);
  }
  function tarjetaToma(t) {
    return `<article class="rd-card tm-card ${t.estado === "error" ? "con-error" : ""}" data-tm="${t.id}">
      <div class="rd-media tm-media">
        ${t.miniatura_url ? `<img src="${esc(t.miniatura_url)}" alt="" loading="lazy" />` : ""}
        ${t.duracion ? `<span class="tm-dur">${t.duracion} s</span>` : ""}
        <span class="vl-formato-chip">${esc(t.tipo_nombre)}</span>
        <button type="button" class="tm-play" data-tm-ver aria-label="Ver la toma">▶</button>
      </div>
      <div class="rd-cuerpo">
        ${t.estado === "viendo" ? `<div class="vl-trabajando"><div class="az-carga-icono" aria-hidden="true"><i></i><i></i><i></i></div><small>DELTA la está viendo…</small></div>`
          : t.estado === "error" ? `<div class="vl-error"><b>No se pudo</b><small>${esc(t.error || "")}</small></div>`
          : `<p class="tm-desc">${esc(t.descripcion || t.nombre || "")}</p>${t.etiquetas?.length ? `<div class="tm-etq">${t.etiquetas.map((x) => `<span>${esc(x)}</span>`).join("")}</div>` : ""}`}
        <div class="tm-acciones">
          <select data-tm-cambiar aria-label="Cambiar tipo">${Object.entries(infoTm.tipos).map(([k, x]) => `<option value="${esc(k)}" ${k === t.tipo ? "selected" : ""}>${esc(x.nombre)}</option>`).join("")}</select>
          <button type="button" class="tb-link" data-tm-editar title="Mandarla al Editor de reels">Editar</button>
          <a class="tb-link" href="${esc(t.video_url)}?descargar=1" download>Bajar</a>
          <button type="button" class="tb-link peligro" data-tm-borrar aria-label="Borrar">✕</button>
        </div>
      </div>
    </article>`;
  }
  function subirUna(f, cliente, k, n) {
    return new Promise((ok, mal) => {
      const x = new XMLHttpRequest();
      x.open("POST", `/api/tomas?${new URLSearchParams({ cliente, nombre: f.name })}`);
      x.withCredentials = true;
      x.setRequestHeader("Content-Type", "application/octet-stream");
      x.setRequestHeader("X-Delta", "1");
      x.upload.onprogress = (e) => { if (e.lengthComputable) { const p = Math.round((e.loaded / e.total) * 100); $("#tm-barra-p").value = p; $("#tm-subiendo-txt").textContent = p < 100 ? `Subiendo ${k} de ${n}: ${p} %` : `DELTA está viendo la toma ${k} de ${n}…`; } };
      x.onload = () => { let d = {}; try { d = JSON.parse(x.responseText); } catch {} if (x.status < 300) ok(d); else mal(new Error(d.error || "No pude subir el video.")); };
      x.onerror = () => mal(new Error("Se cortó la conexión mientras subía. Intenta de nuevo."));
      x.send(f);
    });
  }
  $("#tm-archivos").addEventListener("change", async (e) => {
    const lista = [...e.target.files].filter((f) => /^video\//.test(f.type) || /\.(mov|mp4|m4v|webm|mkv)$/i.test(f.name));
    e.target.value = "";
    if (!lista.length || subiendoTm) return;
    const cliente = $("#tm-cliente").value;
    if (!cliente) { avisar("Primero da de alta un cliente."); return; }
    subiendoTm = true;
    $("#tm-subiendo").hidden = false;
    const fallas = [];
    for (let k = 0; k < lista.length; k++) {
      try { await subirUna(lista[k], cliente, k + 1, lista.length); } catch (err) { fallas.push(`${lista[k].name}: ${err.message}`); }
      cargarTomas().catch(() => {});
    }
    subiendoTm = false;
    $("#tm-subiendo").hidden = true;
    if (fallas.length) avisar(fallas.join(" · "));
  });
  let buscarReloj = null;
  $("#tm-buscar").addEventListener("input", () => { clearTimeout(buscarReloj); buscarReloj = setTimeout(() => cargarTomas().catch(() => {}), 300); });
  $("#tm-tipos").addEventListener("click", (e) => { const b = e.target.closest("[data-tm-tipo]"); if (!b) return; tipoTm = b.dataset.tmTipo; cargarTomas().catch(() => {}); });
  $("#tm-cliente").addEventListener("change", (e) => { guardado.set("delta_est_cliente", e.target.value); cargarTomas().catch(() => {}); });
  $("#tm-lista").addEventListener("change", async (e) => {
    const s = e.target.closest("[data-tm-cambiar]");
    if (!s) return;
    try { await api(`/tomas/${s.closest("[data-tm]").dataset.tm}`, { method: "PATCH", body: { tipo: s.value } }); cargarTomas().catch(() => {}); } catch (err) { avisar(err.message); }
  });
  $("#tm-lista").addEventListener("click", async (e) => {
    const card = e.target.closest("[data-tm]");
    if (!card) return;
    const id = card.dataset.tm;
    if (e.target.closest("[data-tm-ver]")) {
      const m = card.querySelector(".tm-media");
      m.innerHTML = `<video src="/api/tomas/${id}/video" controls autoplay playsinline></video>`;
      return;
    }
    if (e.target.closest("[data-tm-borrar]")) {
      if (!confirm("¿Borrar esta toma de la biblioteca?")) return;
      try { await api(`/tomas/${id}`, { method: "DELETE" }); cargarTomas().catch(() => {}); } catch (err) { avisar(err.message); }
      return;
    }
    if (e.target.closest("[data-tm-editar]")) {
      try { const r = await api(`/tomas/${id}/editar`, { method: "POST", body: {} }); avisar("Listo: DELTA la está editando en el Editor de reels."); h.abrirReel?.(r.id); } catch (err) { avisar(err.message); }
    }
  });

  // =================================================================
  //  Plan de contenido
  // =================================================================
  let relojPl = null;
  async function cargarPlan() {
    if (h.esEquipo?.()) return;
    await prepararClientes();
    llenarSelect($("#pl-cliente"));
    const c = $("#pl-cliente").value;
    if (!c) { $("#pl-cuerpo").innerHTML = `<p class="pg-vacio">Primero da de alta un cliente.</p>`; return; }
    const p = await api(`/plan-contenido/${encodeURIComponent(c)}`);
    pintarPlan(p);
  }
  function tarjetaPub(x, mide, bien) {
    const n = x[mide];
    return `<article class="pl-pub ${bien ? "bien" : "mal"}">
      <a class="pl-img" href="${esc(x.enlace || "#")}" target="_blank" rel="noopener noreferrer">${x.imagen ? `<img src="${esc(x.imagen)}" alt="" loading="lazy" referrerpolicy="no-referrer" />` : `<span>${esc(x.tipo)}</span>`}</a>
      <div class="pl-txt">
        <div class="pl-num"><b>${cifra(n)}</b> <small>${esc(mide)}</small>${x.guardados !== null && x.guardados !== undefined ? ` · <small>${cifra(x.guardados)} guardados</small>` : ""}${x.compartidos ? ` · <small>${cifra(x.compartidos)} compartidos</small>` : ""}</div>
        <small class="tenue">${esc([x.tipo, fechaCorta(x.fecha)].join(" · "))}</small>
        <p class="pl-caption">${esc((x.texto || "").slice(0, 110))}</p>
        ${x.por_que ? `<p class="pl-porque">${esc(x.por_que)}</p>` : ""}
        ${x.siguiente_paso ? `<p class="pl-paso"><small>Siguiente paso</small>${esc(x.siguiente_paso)}</p>` : ""}
      </div>
    </article>`;
  }
  function pintarPlan(p) {
    clearTimeout(relojPl);
    const caja = $("#pl-cuerpo");
    $("#pl-actualizar").disabled = p.estado === "leyendo";
    if (p.estado === "leyendo") {
      caja.innerHTML = `<div class="panel vl-trabajando"><div class="az-carga-icono" aria-hidden="true"><i></i><i></i><i></i></div><small>DELTA está leyendo el Instagram de ${esc(p.cliente)} y comparando sus publicaciones…</small></div>`;
      relojPl = setTimeout(() => { if (location.hash === "#/plan") cargarPlan().catch(() => {}); }, 4e3);
      return;
    }
    const d = p.datos;
    const err = p.estado === "error" ? `<p class="cp-aviso">${esc(p.error)}</p>` : "";
    if (!d) { caja.innerHTML = `${err}<p class="pg-vacio panel">Toca “Actualizar con Instagram” y DELTA compara las publicaciones que más le funcionaron a ${esc(p.cliente)} con las que menos, te dice el siguiente paso de cada una y qué grabar después.</p>`; return; }
    caja.innerHTML = `${err}
      <div class="panel pl-resumen"><div class="ag-cabeza"><h2>Cómo va ${esc(d.cuenta || p.cliente)}</h2><span class="tb-hora">${esc(fechaCorta(p.creado))} · ${d.revisadas} publicaciones · promedio ${cifra(d.promedio)} ${esc(d.mide)}</span></div>${d.resumen ? `<p>${esc(d.resumen)}</p>` : ""}</div>
      <div class="pl-cols">
        <div class="panel"><div class="ag-cabeza"><h2>Lo que más funcionó</h2></div><div class="pl-lista">${d.mejores.map((x) => tarjetaPub(x, d.mide, true)).join("") || `<p class="tenue">—</p>`}</div></div>
        <div class="panel"><div class="ag-cabeza"><h2>Lo que menos</h2></div><div class="pl-lista">${d.peores.map((x) => tarjetaPub(x, d.mide, false)).join("") || `<p class="tenue">—</p>`}</div></div>
      </div>
      ${d.grabar?.length ? `<div class="panel"><div class="ag-cabeza"><h2>Qué grabar después</h2></div><ol class="pl-grabar">${d.grabar.map((g) => `<li><b>${esc(g.titulo)}</b><span>Gancho: “${esc(g.gancho)}”</span><small class="tenue">${esc(g.por_que)}</small></li>`).join("")}</ol></div>` : ""}
      ${d.sin_claude ? `<p class="tenue chico tb-nota">Sin la llave de Claude solo se ordenan por números, sin explicación ni siguiente paso.</p>` : ""}`;
  }
  $("#pl-cliente").addEventListener("change", (e) => { guardado.set("delta_est_cliente", e.target.value); cargarPlan().catch((err) => avisar(err.message)); });
  $("#pl-actualizar").addEventListener("click", async () => {
    try { pintarPlan(await api(`/plan-contenido/${encodeURIComponent($("#pl-cliente").value)}`, { method: "POST" })); } catch (err) { avisar(err.message); }
  });

  // =================================================================
  //  Ficha de marca
  // =================================================================
  let fichaActual = null;
  async function cargarFicha() {
    if (h.esEquipo?.()) return;
    await prepararClientes();
    llenarSelect($("#mf-cliente"));
    const c = $("#mf-cliente").value;
    if (!c) { $("#mf-campos").innerHTML = `<p class="pg-vacio">Primero da de alta un cliente.</p>`; return; }
    fichaActual = await api(`/marca/${encodeURIComponent(c)}`);
    pintarFicha(fichaActual.datos);
    $("#mf-msg").textContent = fichaActual.actualizado ? `Guardada el ${fechaCorta(fichaActual.actualizado)}.` : "Todavía no tiene ficha.";
    $("#mf-msg").classList.remove("ok");
  }
  function pintarFicha(datos, marcados = new Set()) {
    const largos = new Set(["historias", "frases", "evitar", "quien", "publico"]);
    $("#mf-campos").innerHTML = Object.entries(fichaActual.campos).map(([k, c]) => `
      <label class="vl-campo mf-campo ${largos.has(k) ? "ancho" : ""} ${marcados.has(k) ? "nuevo" : ""}">
        <span><b>${esc(c.nombre)}</b> <small class="tenue">${esc(c.ayuda)}</small></span>
        <textarea data-mf="${esc(k)}" rows="${k === "historias" ? 6 : largos.has(k) ? 4 : 2}" maxlength="${c.largo}">${esc(datos[k] || "")}</textarea>
      </label>`).join("");
  }
  $("#mf-cliente").addEventListener("change", (e) => { guardado.set("delta_est_cliente", e.target.value); cargarFicha().catch((err) => avisar(err.message)); });
  $("#mf-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const datos = Object.fromEntries([...document.querySelectorAll("[data-mf]")].map((t) => [t.dataset.mf, t.value]));
    try {
      fichaActual = await api(`/marca/${encodeURIComponent($("#mf-cliente").value)}`, { method: "PUT", body: datos });
      $("#mf-msg").textContent = "Guardada. DELTA ya la usa para este cliente.";
      $("#mf-msg").classList.add("ok");
      document.querySelectorAll(".mf-campo.nuevo").forEach((x) => x.classList.remove("nuevo"));
    } catch (err) { $("#mf-msg").textContent = err.message; }
  });
  $("#mf-borrador").addEventListener("click", async () => {
    const b = $("#mf-borrador");
    b.disabled = true;
    $("#mf-msg").textContent = "DELTA está leyendo lo que sabe de este cliente…";
    $("#mf-msg").classList.remove("ok");
    try {
      const r = await api(`/marca/${encodeURIComponent($("#mf-cliente").value)}/borrador`, { method: "POST" });
      const antes = Object.fromEntries([...document.querySelectorAll("[data-mf]")].map((t) => [t.dataset.mf, t.value]));
      const cambiados = new Set(Object.keys(r.borrador).filter((k) => (r.borrador[k] || "") !== (antes[k] || "")));
      pintarFicha({ ...antes, ...r.borrador }, cambiados);
      $("#mf-msg").textContent = cambiados.size
        ? `Llené ${cambiados.size} campo${cambiados.size === 1 ? "" : "s"} (en color) con ${[r.uso_guia ? "su guía de marca" : "", r.reels_leidos ? `${r.reels_leidos} reels` : ""].filter(Boolean).join(" y ") || "lo que sé"}. Revísalos y toca Guardar.`
        : "No encontré nada nuevo que agregar. Escríbele sus historias y frases a mano.";
    } catch (err) { $("#mf-msg").textContent = err.message; }
    b.disabled = false;
  });

  return { cargarCalendario, cargarTomas, cargarPlan, cargarFicha };
}
