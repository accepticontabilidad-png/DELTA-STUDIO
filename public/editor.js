// Editor de reels: nuevo proyecto ("que se vea como"), la lista de reels y la pantalla de edición
// (guion con tiempos, vista previa, línea de tiempo, pídele a DELTA), el estudio de portadas y exportar.
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];

export function iniciarEditor(h) {
  const { api, esc, guardado, avisar } = h;
  let info = null;
  let clientes = [];
  let refs = { casa: [], tuyos: [] };
  let refPestana = "casa";
  let refElegida = "";
  let filtro = guardado.get("delta_ed_filtro") || "";
  let archivo = null;
  let reloj = null;
  let subiendo = false;
  const ocupado = (r) => ["en_fila", "oyendo", "decidiendo", "armando"].includes(r.estado) || r.ganchos?.estado === "haciendo";
  const PASOS = { en_fila: "En fila…", oyendo: "Oyendo lo que dices…", decidiendo: "Editando como el estilo que elegiste…", armando: "Armando el video…" };
  const mmss = (s) => { const n = Math.max(0, Math.round(Number(s) || 0)); return `${Math.floor(n / 60)}:${String(n % 60).padStart(2, "0")}`; };
  const mmssd = (s) => { const n = Math.max(0, Number(s) || 0); return `${Math.floor(n / 60)}:${(n % 60).toFixed(1).padStart(4, "0")}`; };
  const fecha = (iso) => { try { return new Date(iso).toLocaleDateString("es-MX", { day: "numeric", month: "short" }); } catch { return ""; } };

  // =====================================================================
  //  Lista y nuevo proyecto
  // =====================================================================
  async function cargar() {
    if (h.esEquipo?.()) return;
    try {
      const [r, cs] = await Promise.all([api(`/editor${filtro ? `?cliente=${encodeURIComponent(filtro)}` : ""}`), clientes.length ? clientes : api("/cuentas")]);
      info = r;
      clientes = (cs || []).filter((c) => c.estado !== "terminado");
    } catch (e) { $("#ed-aviso").textContent = e.message; $("#ed-aviso").hidden = false; return; }
    pintar();
    cargarRefs().catch(() => {});
  }

  function pintar() {
    const r = info || {};
    const sel = $("#ed-cliente");
    const elegido = sel.value || filtro || guardado.get("delta_ed_cliente") || "";
    const antes = sel.value;
    sel.innerHTML = clientes.map((c) => `<option value="${c.id}" ${String(c.id) === String(elegido) ? "selected" : ""}>${esc(c.nombre)}</option>`).join("") || `<option value="">Primero da de alta un cliente</option>`;
    $("#ed-filtro").innerHTML = `<option value="">Todos los clientes</option>` + clientes.map((c) => `<option value="${c.id}" ${String(c.id) === filtro ? "selected" : ""}>${esc(c.nombre)}</option>`).join("");
    if (!antes) cargarEstiloCliente();
    $("#ed-dias").textContent = String(r.dias_original || 7);

    const avisos = [];
    if (r.ffmpeg === false) avisos.push("El servidor no tiene ffmpeg para armar los videos.");
    if (r.oido === false) avisos.push("Para que DELTA oiga el video falta la llave de ElevenLabs en Railway (ELEVENLABS_API_KEY).");
    if (r.claude === false) avisos.push("Sin la llave de Claude (ANTHROPIC_API_KEY) DELTA solo quita las tomas que se repiten igualito y no escribe títulos.");
    $("#ed-aviso").innerHTML = avisos.map(esc).join("<br>");
    $("#ed-aviso").hidden = !avisos.length;

    const lista = r.reels || [];
    $("#ed-n").textContent = lista.length ? String(lista.length) : "";
    $("#ed-lista").innerHTML = lista.length ? lista.map(tarjeta).join("")
      : `<p class="pg-vacio rd-vacio">${filtro ? "Todavía no hay reels de este cliente." : "Sube arriba tu primer clip y aquí aparece editado."}</p>`;
    clearTimeout(reloj);
    if (lista.some(ocupado)) reloj = setTimeout(() => { if (location.hash === "#/editor") cargar().catch(() => {}); }, 4e3);
  }

  function tarjeta(r) {
    return `<article class="rd-card vl-card ed-card ${r.estado === "error" ? "con-error" : ""}" data-ed="${r.id}" tabindex="0" role="button" aria-label="Abrir reel">
      <div class="rd-media ed-media">
        ${r.miniatura_url ? `<img src="${esc(r.miniatura_url)}?v=${encodeURIComponent(r.terminado || "")}" alt="" loading="lazy" />` : ""}
        ${r.estado === "listo" ? `<i class="az-play" aria-hidden="true">▶</i>` : ""}
        <span class="vl-formato-chip">${esc(r.estilo_nombre)}</span>
      </div>
      <div class="rd-cuerpo">
        <div class="rd-quien"><b>${esc(r.titulo || "Reel sin título")}</b><small class="tenue">${esc([r.cliente, fecha(r.creado)].filter(Boolean).join(" · "))}</small></div>
        ${ocupado(r) && r.ganchos?.estado !== "haciendo" ? `<div class="vl-trabajando"><div class="az-carga-icono" aria-hidden="true"><i></i><i></i><i></i></div><small>${PASOS[r.estado]}</small></div>`
          : r.estado === "error" ? `<div class="vl-error"><b>No se pudo</b><small>${esc(r.error || "")}</small>${r.tiene_original ? `<button type="button" class="tb-link" data-ed-reintentar>Reintentar</button>` : ""}</div>`
          : `<p class="ed-tiempos"><b>${mmss(r.duracion_original)}</b> → <b>${mmss(r.duracion_final)}</b>${r.plan?.tomas_quitadas ? ` · ${r.plan.tomas_quitadas} toma${r.plan.tomas_quitadas === 1 ? "" : "s"} fuera` : ""}</p>`}
        ${r.pendiente && r.estado === "listo" ? `<small class="ed-chip-g">Cambios sin armar</small>` : ""}
        ${r.ganchos?.estado === "listo" ? `<small class="ed-chip-g">3 ganchos listos</small>` : r.ganchos?.estado === "haciendo" ? `<small class="ed-chip-g">Armando ganchos…</small>` : ""}
        ${r.portada?.vertical_url ? `<small class="ed-chip-g">Portada lista</small>` : ""}
        ${r.contenido_id ? `<small class="vl-en-contenido">✓ En Contenido</small>` : ""}
      </div>
    </article>`;
  }

  async function cargarEstiloCliente() {
    const c = $("#ed-cliente").value;
    if (!c) return;
    try {
      const e = await api(`/editor/estilo/${encodeURIComponent(c)}`);
      refElegida = e.referencia; $("#ed-color").value = e.color; $("#ed-mantener").checked = e.mantener; // lo último que se usó con este cliente
      if (refElegida.startsWith("ref:")) refPestana = "tuyos";
      pintarRefs();
    } catch {}
  }

  // ---------- Que se vea como ----------
  let relojRefs = null;
  async function cargarRefs() {
    const c = $("#ed-cliente").value;
    refs = await api(`/editor/referencias${c ? `?cliente=${encodeURIComponent(c)}` : ""}`);
    pintarRefs();
    clearTimeout(relojRefs);
    if (refs.tuyos.some((x) => x.estado === "viendo")) relojRefs = setTimeout(() => { if (location.hash === "#/editor") cargarRefs().catch(() => {}); }, 4e3);
  }
  const MUESTRA = {
    "casa:titulos": `<span class="ed-mu-t"><small>estas son</small><b>5 formas</b><b>de <em class="ed-ac">cuidarte</em></b></span>`,
    "casa:completo": `<span class="ed-mu-t"><b>3 <em class="ed-ac">errores</em></b></span><span class="ed-mu-s">que cometes al dormir</span>`,
    "casa:resaltado": `<span class="ed-mu-s ed-mu-g">tres <em class="ed-ac">errores</em></span>`,
    "casa:clasico": `<span class="ed-mu-s ed-mu-g">TRES ERRORES</span>`,
    "casa:limpio": `<span class="ed-mu-s">✂︎</span>`,
  };
  function pintarRefs() {
    $$("[data-ed-refs]").forEach((b) => b.classList.toggle("activa", b.dataset.edRefs === refPestana));
    $("#ed-refs-n").textContent = refs.tuyos.length ? `(${refs.tuyos.length})` : "";
    const todas = [...refs.casa, ...refs.tuyos];
    if (!todas.some((x) => x.clave === refElegida && (!x.estado || x.estado === "lista"))) refElegida = refs.casa[0]?.clave || "casa:titulos";
    const color = $("#ed-color").value;
    const lista = refPestana === "casa" ? refs.casa : refs.tuyos;
    const cards = lista.map((x) => `
      <button type="button" class="ed-ref ${x.clave === refElegida ? "activa" : ""} ${x.estado === "error" ? "con-error" : ""}" data-ed-ref="${esc(x.clave)}" role="radio" aria-checked="${x.clave === refElegida}" ${x.estado && x.estado !== "lista" ? "disabled" : ""}>
        <span class="ed-ref-img">${x.miniatura_url ? `<img src="${esc(x.miniatura_url)}" alt="" loading="lazy" />` : `<span class="ed-mu">${MUESTRA[x.clave] || ""}</span>`}
          ${x.estado === "viendo" ? `<span class="ed-ref-viendo"><span class="az-carga-icono" aria-hidden="true"><i></i><i></i><i></i></span>Estudiando…</span>` : ""}</span>
        <b>${esc(x.nombre)}</b>
        <small>${esc(x.estado === "error" ? x.error || "No se pudo" : x.detalle || "")}</small>
        ${x.id ? `<span class="ed-ref-borrar" data-ed-ref-borrar="${x.id}" role="button" tabindex="0" aria-label="Borrar">×</span>` : ""}
      </button>`).join("");
    const subir = refPestana === "tuyos" ? `<button type="button" class="ed-ref ed-ref-nuevo" id="ed-ref-nuevo"><span class="ed-ref-img"><span class="ed-mu ed-mu-mas">+</span></span><b>Subir un reel de ejemplo</b><small>Uno que te guste (descárgalo de Instagram o TikTok). DELTA lo estudia y copia cómo está editado.</small></button>` : "";
    $("#ed-refs").innerHTML = cards + subir || `<p class="tenue">Aún no subes reels de ejemplo.</p>`;
    document.querySelectorAll("#ed-refs .ed-mu").forEach((m) => m.style.setProperty("--acento", color));
  }
  $$("[data-ed-refs]").forEach((b) => b.addEventListener("click", () => { refPestana = b.dataset.edRefs; pintarRefs(); }));
  $("#ed-refs").addEventListener("click", async (e) => {
    const borrar = e.target.closest("[data-ed-ref-borrar]");
    if (borrar) {
      e.stopPropagation();
      if (!confirm("¿Borrar este reel de ejemplo?")) return;
      try { await api(`/editor/referencias/${borrar.dataset.edRefBorrar}`, { method: "DELETE" }); await cargarRefs(); } catch (err) { avisar(err.message); }
      return;
    }
    if (e.target.closest("#ed-ref-nuevo")) { $("#ed-ref-archivo").click(); return; }
    const b = e.target.closest("[data-ed-ref]");
    if (!b || b.disabled) return;
    refElegida = b.dataset.edRef;
    pintarRefs();
  });
  $("#ed-ref-archivo").addEventListener("change", async (e) => {
    const f = e.target.files[0];
    e.target.value = "";
    if (!f) return;
    if (f.size > (info?.max_subida_mb || 400) * 1048576) { avisar("Ese video pesa demasiado."); return; }
    const nombre = (prompt("¿Cómo le llamamos a este estilo? (puedes dejarlo vacío)", "") || "").trim();
    const c = $("#ed-cliente").value;
    try {
      $("#ed-subiendo").hidden = false;
      await subir(`/api/editor/referencias?${new URLSearchParams({ nombre, ...(c ? { cliente: c } : {}) })}`, f, "Subiendo el reel de ejemplo");
      refPestana = "tuyos";
      await cargarRefs();
    } catch (err) { avisar(err.message); } finally { $("#ed-subiendo").hidden = true; }
  });

  // ---------- Elegir el video ----------
  function elegir(f) {
    if (!f) return;
    if (!/^video\//.test(f.type) && !/\.(mov|mp4|m4v|webm|mkv|avi|3gp)$/i.test(f.name)) { avisar("Ese archivo no es un video."); return; }
    const max = (info?.max_subida_mb || 400) * 1048576;
    if (f.size > max) { avisar(`Ese video pesa más de ${info?.max_subida_mb || 400} MB. Expórtalo en 1080p.`); return; }
    archivo = f;
    $("#ed-archivo-nombre").textContent = f.name;
    $("#ed-archivo-info").textContent = `${(f.size / 1048576).toFixed(1)} MB · listo para editar`;
    $("#ed-soltar").classList.add("con-archivo");
  }
  $("#ed-archivo").addEventListener("change", (e) => elegir(e.target.files[0]));
  const zona = $("#ed-soltar");
  ["dragenter", "dragover"].forEach((t) => zona.addEventListener(t, (e) => { e.preventDefault(); zona.classList.add("encima"); }));
  ["dragleave", "drop"].forEach((t) => zona.addEventListener(t, (e) => { e.preventDefault(); zona.classList.remove("encima"); }));
  zona.addEventListener("drop", (e) => elegir(e.dataTransfer.files[0]));
  $("#ed-color").addEventListener("input", pintarRefs);
  $("#ed-cliente").addEventListener("change", () => { guardado.set("delta_ed_cliente", $("#ed-cliente").value); cargarEstiloCliente(); cargarRefs().catch(() => {}); });
  $("#ed-filtro").addEventListener("change", (e) => { filtro = e.target.value; guardado.set("delta_ed_filtro", filtro); cargar().catch(() => {}); });

  // ---------- Subir ----------
  function subir(url, f, rotulo = "Subiendo", tipo = "application/octet-stream") {
    return new Promise((ok, mal) => {
      const x = new XMLHttpRequest();
      x.open("POST", url);
      x.withCredentials = true;
      x.setRequestHeader("Content-Type", tipo);
      x.setRequestHeader("X-Delta", "1");
      x.upload.onprogress = (e) => {
        if (!e.lengthComputable) return;
        const p = Math.round((e.loaded / e.total) * 100);
        $("#ed-barra").value = p;
        $("#ed-subiendo-txt").textContent = p < 100 ? `${rotulo} ${p} %…` : "Revisando…";
      };
      x.onload = () => {
        let d = {};
        try { d = JSON.parse(x.responseText); } catch {}
        if (x.status >= 200 && x.status < 300) ok(d);
        else mal(new Error(d.error || (x.status === 413 ? "El archivo es demasiado pesado." : "No pude subirlo.")));
      };
      x.onerror = () => mal(new Error("Se cortó la conexión mientras subía. Intenta de nuevo."));
      x.send(f);
    });
  }

  $("#ed-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (subiendo) return;
    const cliente = $("#ed-cliente").value;
    if (!archivo) { avisar("Primero elige el video."); return; }
    if (!cliente) { avisar("Elige para qué cliente es."); return; }
    const q = new URLSearchParams({ cliente, referencia: refElegida, color: $("#ed-color").value, mantener: $("#ed-mantener").checked ? "1" : "0", titulo: $("#ed-titulo").value.trim() });
    subiendo = true;
    $("#ed-ir").disabled = true;
    $("#ed-subiendo").hidden = false;
    $("#ed-barra").value = 0;
    try {
      const r = await subir(`/api/editor?${q}`, archivo, "Subiendo");
      archivo = null;
      $("#ed-archivo").value = "";
      $("#ed-titulo").value = "";
      $("#ed-archivo-nombre").textContent = "Elige o arrastra aquí tu video";
      $("#ed-archivo-info").textContent = "Listo, DELTA ya lo está editando. Puedes subir otro.";
      $("#ed-soltar").classList.remove("con-archivo");
      await cargar();
      if (r?.id) ver(r.id);
    } catch (err) {
      avisar(err.message);
    } finally {
      subiendo = false;
      $("#ed-ir").disabled = false;
      $("#ed-subiendo").hidden = true;
    }
  });

  $("#ed-lista").addEventListener("click", async (e) => {
    const card = e.target.closest("[data-ed]");
    if (!card) return;
    if (e.target.closest("[data-ed-reintentar]")) {
      e.stopPropagation();
      try { await api(`/editor/${card.dataset.ed}/reintentar`, { method: "POST" }); await cargar(); } catch (err) { avisar(err.message); }
      return;
    }
    ver(card.dataset.ed);
  });
  $("#ed-lista").addEventListener("keydown", (e) => { if (e.key === "Enter" && e.target.matches("[data-ed]")) ver(e.target.dataset.ed); });

  // =====================================================================
  //  Pantalla de edición
  // =====================================================================
  let actual = null;      // el reel completo
  let lin = null;         // la línea de tiempo (lo que se ve y cuándo)
  let sel = null;         // k de la frase elegida
  let tab = "editar";
  let modo = "previa";
  let relojD = null;
  let tomas = null;       // tomas de la biblioteca del cliente
  let tomasDe = null;
  const dlg = $("#dlg-reel");
  const vid = $("#e2-video");

  async function ver(id) {
    let r;
    try { r = await api(`/editor/${id}`); } catch (err) { avisar(err.message); return; }
    const nuevo = actual?.id !== r.id;
    actual = r;
    if (nuevo) { sel = null; tab = "editar"; modo = "previa"; vid.removeAttribute("src"); vid.load(); }
    pintarReel();
    if (!dlg.open) dlg.showModal();
    if (r.cliente_id !== tomasDe) cargarTomas(r.cliente_id);
  }

  async function cargarTomas(cliente) {
    tomasDe = cliente;
    try { tomas = (await api(`/tomas?cliente=${encodeURIComponent(cliente)}`)).tomas.filter((t) => t.estado === "lista" && t.miniatura_url); }
    catch { tomas = []; }
    pintarSel();
  }

  function pintarReel() {
    const r = actual;
    lin = r.linea;
    $("#e2-titulo").textContent = r.titulo || "Reel";
    $("#e2-sub").textContent = [r.cliente, r.referencia?.nombre || r.estilo_nombre].filter(Boolean).join(" · ");
    const trabajando = ocupado(r) && r.ganchos?.estado !== "haciendo";
    $("#e2-espera").hidden = !trabajando && r.estado !== "error";
    if (trabajando) { $("#e2-espera-txt").textContent = PASOS[r.estado] || "Trabajando…"; $("#e2-espera-sub").textContent = "Puedes cerrar esta ventana: DELTA sigue trabajando."; }
    if (r.estado === "error") { $("#e2-espera-txt").textContent = "No se pudo"; $("#e2-espera-sub").textContent = r.error || ""; }
    $(".e2").classList.toggle("ocupado", trabajando || r.estado === "error");
    const editable = r.estado === "listo" && r.linea && r.tiene_original;
    $("#e2-armar").hidden = !(r.pendiente && editable);
    $("#e2-estado").textContent = trabajando ? "" : r.pendiente ? "Tienes cambios sin armar" : r.estado === "listo" ? `Listo · ${mmss(r.duracion_final)}` : "";
    $$(".e2-tab").forEach((b) => b.classList.toggle("activa", b.dataset.e2Tab === tab));
    $$("[data-e2-panel]").forEach((p) => { p.hidden = p.dataset.e2Panel !== tab || trabajando || r.estado === "error"; });
    if (!trabajando && r.estado !== "error") {
      if (tab === "editar") pintarEditar();
      if (tab === "portada") pintarPortada();
      if (tab === "exportar") pintarExportar();
    }
    clearTimeout(relojD);
    if (ocupado(r) || r.portada?.estado === "buscando") relojD = setTimeout(() => { if (actual?.id === r.id && dlg.open) ver(r.id); }, 4e3);
  }

  $$(".e2-tab").forEach((b) => b.addEventListener("click", () => { tab = b.dataset.e2Tab; vid.pause(); pintarReel(); }));
  $("#e2-cerrar").addEventListener("click", () => dlg.close());
  dlg.addEventListener("close", () => { vid.pause(); $("#e2-armado").pause(); actual = null; clearTimeout(relojD); cargar().catch(() => {}); });
  dlg.addEventListener("cancel", (e) => { if (document.activeElement?.matches("input, textarea")) e.preventDefault(); });

  // ---------- Guardar cambios ----------
  let guardando = Promise.resolve();
  function guardar(cambios) {
    if (!actual) return guardando;
    const id = actual.id;
    guardando = guardando.then(async () => {
      try {
        const r = await api(`/editor/${id}/edicion`, { method: "PUT", body: cambios });
        if (actual?.id !== id) return;
        actual = r;
        const t = vid.currentTime;
        pintarReel();
        if (Math.abs(vid.currentTime - t) > 0.01) vid.currentTime = t;
      } catch (err) { avisar(err.message); }
    });
    return guardando;
  }
  const ed = () => actual?.edicion || {};

  $("#e2-armar").addEventListener("click", async () => {
    if (!actual) return;
    try { vid.pause(); actual = { ...actual, ...(await api(`/editor/${actual.id}/armar`, { method: "POST" })) }; await ver(actual.id); } catch (err) { avisar(err.message); }
  });

  // ---------- Editar: guion, frase elegida y todo el reel ----------
  function pintarEditar() {
    const r = actual;
    const editable = Boolean(r.linea) && r.tiene_original;
    if (!editable) {
      $("#e2-sin").hidden = false;
      $("#e2-sin").textContent = r.tiene_original ? "" : "El clip crudo ya se borró (se guarda unos días). Aquí puedes ver el video armado; para cambiar la edición súbelo de nuevo.";
      modo = "armado";
    } else $("#e2-sin").hidden = true;
    $$(".e2-ver-op").forEach((b) => { b.classList.toggle("activa", b.dataset.e2Ver === modo); b.disabled = b.dataset.e2Ver === "previa" ? !editable || !r.vista_url : !r.video_url; });
    if (modo === "previa" && !r.vista_url) modo = r.video_url ? "armado" : "previa";
    $("#e2-video").hidden = modo !== "previa";
    $("#e2-capa").hidden = modo !== "previa";
    $("#e2-controles").hidden = modo !== "previa";
    const arm = $("#e2-armado");
    arm.hidden = modo !== "armado";
    if (modo === "armado" && r.video_url) { const src = `${r.video_url}?v=${encodeURIComponent(r.terminado || "")}`; if (arm.getAttribute("src") !== src) arm.src = src; }
    if (modo === "previa" && r.vista_url && vid.getAttribute("src") !== r.vista_url) { vid.src = r.vista_url; vid.addEventListener("loadedmetadata", () => irA(0), { once: true }); }
    $("#e2-tel").classList.toggle("acostado", !r.vertical);
    $("#e2-tel").style.setProperty("--acento", ed().color || "#FFD84D");

    // Guion
    $("#e2-frases").innerHTML = (lin?.frases || []).map((f) => `
      <li class="e2-frase ${f.fuera ? "fuera" : ""} ${f.k === sel ? "elegida" : ""}" data-k="${f.k}" tabindex="0">
        <time>${f.fuera ? "fuera" : mmss(f.r0)}</time>
        <span>${esc(f.texto)}</span>
        <i>${[f.vel !== 1 ? `×${f.vel}` : "", f.zoom ? "🔍" : "", ed().textos?.some((t) => t.k === f.k) ? "T" : "", ed().encimas?.some((x) => x.k === f.k) ? "▣" : ""].filter(Boolean).join(" ")}</i>
      </li>`).join("");

    // Todo el reel
    const e = ed();
    $("#e2-subs").innerHTML = Object.entries(info?.estilos || {}).map(([k, x]) => `<option value="${esc(k)}" ${k === e.subtitulos ? "selected" : ""}>${esc(x.nombre)}</option>`).join("");
    $("#e2-pos").value = e.posicion || "arriba";
    $("#e2-color").value = e.color || "#FFD84D";
    $("#e2-mayus").checked = Boolean(e.mayusculas);
    $("#e2-vol").value = String(e.volumen ?? 1);
    $("#e2-pide-ir").disabled = !editable;
    pintarSel();
    pintarLinea();
    dibujar();
  }

  function frase(k) { return lin?.frases.find((f) => f.k === k) || null; }

  function pintarSel() {
    if (!actual?.linea) return;
    const f = frase(sel);
    const e = ed();
    $("#e2-sel").classList.toggle("sin", !f);
    $("#e2-sel-txt").textContent = f ? `«${f.texto}»` : "Toca una frase del guion o de la línea de tiempo.";
    $$("#e2-sel-botones button, #e2-sel .e2-bloque, #e2-sel .e2-fila").forEach((x) => { x.hidden = !f; });
    if (!f) return;
    $("#e2-quitar").textContent = f.fuera ? "Regresarla" : "Quitar";
    $("#e2-zoom").textContent = f.zoom ? "Sin acercar" : "Acercar";
    $("#e2-zoom").disabled = f.fuera;
    $("#e2-vel").innerHTML = (info?.velocidades || [1, 1.15, 1.3, 1.5]).map((v) => `<button type="button" class="e2-chip ${v === f.vel ? "activa" : ""}" data-vel="${v}" ${f.fuera ? "disabled" : ""}>×${v}</button>`).join("");
    const t = e.textos?.find((x) => x.k === f.k);
    $("#e2-t-quitar").hidden = !t;
    $("#e2-t-lineas").innerHTML = (t?.lineas || []).map((l, j) => filaLinea(l, j, "t")).join("") || `<small class="tenue">Sin título en esta frase.</small>`;
    $("#e2-t-mas").textContent = t ? "+ Línea" : "+ Poner título aquí";
    $("#e2-t-mas").hidden = (t?.lineas.length || 0) >= 4;
    $("#e2-t-hasta").closest(".e2-fila").hidden = !t;
    if (t) $("#e2-t-hasta").innerHTML = lin.frases.filter((x) => x.k >= f.k && !x.fuera).slice(0, 8).map((x) => `<option value="${x.k}" ${x.k === t.hasta ? "selected" : ""}>${esc(x.texto.slice(0, 40))}</option>`).join("");
    const en = e.encimas?.find((x) => x.k === f.k);
    $("#e2-e-quitar").hidden = !en;
    const imgs = actual.imagenes || [];
    $("#e2-tomas").innerHTML = [
      ...(tomas || []).filter((x) => x.tipo !== "camara").map((x) => `<button type="button" class="e2-toma ${en?.tipo === "toma" && en.ref === x.id ? "activa" : ""}" data-toma="${x.id}" title="${esc(x.descripcion || x.nombre || "")}"><img src="${esc(x.miniatura_url)}" alt="" loading="lazy" /></button>`),
      ...imgs.map((x) => `<button type="button" class="e2-toma ${en?.tipo === "imagen" && en.ref === x.ref ? "activa" : ""}" data-imagen="${esc(x.ref)}"><img src="${esc(x.url)}" alt="" loading="lazy" /></button>`),
    ].join("") || `<small class="tenue">Sube tomas de apoyo en la Biblioteca de tomas o una imagen aquí.</small>`;
  }

  const filaLinea = (l, j, pre) => `<div class="e2-t-linea" data-${pre}="${j}">
      <input type="text" maxlength="40" value="${esc(l.t)}" aria-label="Línea ${j + 1}" />
      <select aria-label="Tamaño">${["chico", "grande", "enorme"].map((x) => `<option value="${x}" ${x === l.tam ? "selected" : ""}>${x[0].toUpperCase() + x.slice(1)}</option>`).join("")}</select>
      <button type="button" class="tb-link" aria-label="Quitar línea">×</button>
    </div>`;

  function elegirFrase(k, { saltar = true } = {}) {
    sel = k;
    $$("#e2-frases .e2-frase").forEach((li) => li.classList.toggle("elegida", Number(li.dataset.k) === k));
    pintarSel();
    pintarLinea();
    const f = frase(k);
    if (saltar && f && !f.fuera && f.r0 !== null) irA(f.r0);
  }
  $("#e2-frases").addEventListener("click", (e) => { const li = e.target.closest("[data-k]"); if (li) elegirFrase(Number(li.dataset.k)); });
  $("#e2-frases").addEventListener("keydown", (e) => { if (e.key === "Enter") { const li = e.target.closest("[data-k]"); if (li) elegirFrase(Number(li.dataset.k)); } });

  $("#e2-quitar").addEventListener("click", () => {
    const f = frase(sel); if (!f) return;
    const fuera = new Set(ed().fuera);
    if (f.fuera) fuera.delete(f.k); else fuera.add(f.k);
    guardar({ fuera: [...fuera] });
  });
  $("#e2-zoom").addEventListener("click", () => {
    const f = frase(sel); if (!f) return;
    const z = new Set(ed().zoom);
    if (f.zoom) z.delete(f.k); else z.add(f.k);
    guardar({ zoom: [...z] });
  });
  $("#e2-partir").addEventListener("click", () => {
    const t = vid.currentTime;
    const f = lin?.frases.find((x) => t > x.inicio + 0.05 && t < x.fin - 0.05);
    if (!f) { avisar("Pon el video justo en medio de la frase que quieres partir (entre dos palabras)."); return; }
    sel = f.k;
    guardar({ partir: [...(ed().partir || []), Math.round(t * 1000) / 1000] });
  });
  $("#e2-vel").addEventListener("click", (e) => {
    const b = e.target.closest("[data-vel]"); const f = frase(sel); if (!b || !f) return;
    const vel = { ...ed().vel };
    const v = Number(b.dataset.vel);
    if (v === 1) delete vel[f.k]; else vel[f.k] = v;
    guardar({ vel });
  });

  // Título grande de la frase elegida
  function textosCon(fn) {
    const f = frase(sel); if (!f) return null;
    const textos = (ed().textos || []).map((t) => ({ ...t, lineas: t.lineas.map((l) => ({ ...l })) }));
    let t = textos.find((x) => x.k === f.k);
    if (!t) { t = { k: f.k, hasta: f.k, lineas: [] }; textos.push(t); }
    fn(t);
    return textos.filter((x) => x.lineas.some((l) => l.t.trim()));
  }
  const leerLineas = (cont, pre) => [...cont.querySelectorAll(`[data-${pre}]`)].map((d) => ({ t: d.querySelector("input").value, tam: d.querySelector("select").value }));
  let relojT = null;
  $("#e2-t-lineas").addEventListener("input", () => {
    clearTimeout(relojT);
    relojT = setTimeout(() => { const x = textosCon((t) => { t.lineas = leerLineas($("#e2-t-lineas"), "t"); }); if (x) guardar({ textos: x }); }, 700);
  });
  $("#e2-t-lineas").addEventListener("change", (e) => { if (e.target.matches("select")) { clearTimeout(relojT); const x = textosCon((t) => { t.lineas = leerLineas($("#e2-t-lineas"), "t"); }); if (x) guardar({ textos: x }); } });
  $("#e2-t-lineas").addEventListener("click", (e) => {
    const b = e.target.closest("button"); if (!b) return;
    const j = Number(b.closest("[data-t]").dataset.t);
    const x = textosCon((t) => { t.lineas = leerLineas($("#e2-t-lineas"), "t").filter((_, n) => n !== j); });
    if (x) guardar({ textos: x });
  });
  $("#e2-t-mas").addEventListener("click", () => {
    const f = frase(sel); if (!f) return;
    const palabras = f.texto.split(" ").slice(0, 3).join(" ").replace(/[.,;:]+$/, "");
    const x = textosCon((t) => { t.lineas = [...leerLineas($("#e2-t-lineas"), "t"), { t: t.lineas.length ? "texto" : palabras, tam: "grande" }]; });
    if (x) guardar({ textos: x });
  });
  $("#e2-t-quitar").addEventListener("click", () => { guardar({ textos: (ed().textos || []).filter((t) => t.k !== sel) }); });
  $("#e2-t-hasta").addEventListener("change", (e) => { const x = textosCon((t) => { t.hasta = Number(e.target.value); }); if (x) guardar({ textos: x }); });

  // Encima
  $("#e2-tomas").addEventListener("click", (e) => {
    const b = e.target.closest(".e2-toma"); const f = frase(sel); if (!b || !f) return;
    const nueva = b.dataset.toma ? { k: f.k, tipo: "toma", ref: Number(b.dataset.toma) } : { k: f.k, tipo: "imagen", ref: b.dataset.imagen };
    guardar({ encimas: [...(ed().encimas || []).filter((x) => x.k !== f.k), nueva] });
  });
  $("#e2-e-quitar").addEventListener("click", () => guardar({ encimas: (ed().encimas || []).filter((x) => x.k !== sel) }));
  $("#e2-img").addEventListener("change", async (e) => {
    const f = e.target.files[0]; e.target.value = "";
    if (!f || !actual) return;
    if (f.size > (info?.max_imagen_mb || 8) * 1048576) { avisar("Esa imagen pesa demasiado."); return; }
    try {
      const r = await subir(`/api/editor/${actual.id}/imagen?tipo=${encodeURIComponent(f.type)}`, f, "Subiendo imagen", "application/octet-stream");
      const k = sel;
      actual = await api(`/editor/${actual.id}`);
      if (k !== null) await guardar({ encimas: [...(ed().encimas || []).filter((x) => x.k !== k), { k, tipo: "imagen", ref: r.ref }] });
      else pintarReel();
    } catch (err) { avisar(err.message); }
  });

  // Todo el reel
  $("#e2-subs").addEventListener("change", (e) => guardar({ subtitulos: e.target.value }));
  $("#e2-pos").addEventListener("change", (e) => guardar({ posicion: e.target.value }));
  $("#e2-color").addEventListener("change", (e) => guardar({ color: e.target.value }));
  $("#e2-mayus").addEventListener("change", (e) => guardar({ mayusculas: e.target.checked }));
  $("#e2-vol").addEventListener("change", (e) => guardar({ volumen: Number(e.target.value) }));

  // Pídele a DELTA
  $("#e2-pide").addEventListener("submit", async (e) => {
    e.preventDefault();
    const t = $("#e2-pide-txt").value.trim();
    if (!t || !actual) return;
    const b = $("#e2-pide-ir");
    b.disabled = true; b.textContent = "Pensando…";
    $("#e2-pide-res").textContent = "";
    try {
      const r = await api(`/editor/${actual.id}/pedir`, { method: "POST", body: { texto: t } });
      actual = r.reel;
      $("#e2-pide-txt").value = "";
      $("#e2-pide-res").textContent = `${r.respuesta} Revisa la vista previa y toca «Armar video» cuando te guste.`;
      pintarReel();
    } catch (err) { $("#e2-pide-res").textContent = err.message; }
    finally { b.disabled = false; b.textContent = "Pedir cambio"; }
  });

  // ---------- Línea de tiempo ----------
  function pintarLinea() {
    if (!lin) { $("#e2-filas").innerHTML = ""; return; }
    const total = lin.duracion || 1;
    const pc = (t) => `${((t / total) * 100).toFixed(3)}%`;
    const bloques = (lista, clase, txt) => lista.map((x) => `<span class="e2-b ${clase(x)}" data-pos="${pc(x.t0 ?? x.r0)}" data-ancho="${pc((x.t1 ?? x.r1) - (x.t0 ?? x.r0))}" data-ir="${x.t0 ?? x.r0}" ${x.k !== undefined ? `data-bk="${x.k}"` : ""}>${txt(x)}</span>`).join("");
    const frasesEn = lin.frases.filter((f) => !f.fuera && f.r0 !== null).map((f) => ({ ...f, t0: f.r0, t1: f.r1 }));
    const ritmo = actual.ritmo_ref;
    const refBloques = ritmo ? Array.from({ length: Math.min(200, Math.ceil(total / ritmo)) }, (_, j) => ({ t0: j * ritmo, t1: Math.min(total, (j + 1) * ritmo) })) : [];
    $("#e2-filas").innerHTML = `
      ${ritmo ? `<div class="e2-f"><small>Ejemplo</small><div class="e2-pista">${bloques(refBloques, (x) => `ref c${Math.round(x.t0 / ritmo) % 4}`, () => "")}</div></div>` : ""}
      <div class="e2-f"><small>Tu reel</small><div class="e2-pista">${bloques(frasesEn, (x) => `fr c${x.i % 4} ${x.k === sel ? "elegida" : ""} ${x.zoom ? "zoom" : ""} ${x.vel !== 1 ? "rapida" : ""}`, (x) => esc(x.texto))}</div></div>
      <div class="e2-f"><small>Títulos</small><div class="e2-pista">${bloques(lin.titulos, (x) => `ti ${x.k === sel ? "elegida" : ""}`, (x) => esc(x.lineas.map((l) => l.t).join(" ")))}</div></div>
      <div class="e2-f"><small>Encima</small><div class="e2-pista">${bloques(lin.encimas, (x) => `en ${x.k === sel ? "elegida" : ""}`, () => "▣")}</div></div>`;
    // Posiciones por JS (la política de seguridad no deja estilos escritos en el HTML)
    $$("#e2-filas [data-pos]").forEach((b) => { b.style.left = b.dataset.pos; b.style.width = b.dataset.ancho; });
    const marcas = [];
    const paso = total > 90 ? 15 : total > 40 ? 10 : 5;
    for (let t = 0; t <= total; t += paso) marcas.push(`<span data-pos="${pc(t)}">${mmss(t)}</span>`);
    $("#e2-regla").innerHTML = marcas.join("");
    $$("#e2-regla [data-pos]").forEach((b) => { b.style.left = b.dataset.pos; });
  }
  $("#e2-filas").addEventListener("click", (e) => {
    const b = e.target.closest("[data-ir]");
    const pista = e.target.closest(".e2-pista");
    if (b?.dataset.bk) { elegirFrase(Number(b.dataset.bk), { saltar: false }); irA(Number(b.dataset.ir)); return; }
    if (pista && lin) { const r = pista.getBoundingClientRect(); irA(((e.clientX - r.left) / r.width) * lin.duracion); }
  });

  // ---------- Vista previa: el clip crudo saltándose lo cortado, con títulos y encimas ----------
  let animando = false;
  function piezaEn(t) { return lin?.piezas.find((p) => t >= p.a - 0.03 && t < p.b - 0.01) || null; }
  function tiempoReel() {
    const p = piezaEn(vid.currentTime);
    return p ? p.r0 + (vid.currentTime - p.a) / p.vel : 0;
  }
  function irA(r) {
    if (!lin?.piezas.length || !vid.src) return;
    const p = lin.piezas.find((x) => r >= x.r0 && r < x.r1) || lin.piezas.at(-1);
    const t = p.a + Math.max(0, Math.min(r, p.r1) - p.r0) * p.vel;
    try { vid.currentTime = Math.min(t, p.b - 0.02); } catch {}
    dibujar();
  }
  function cuadro() {
    if (!lin) return;
    const t = vid.currentTime;
    let p = piezaEn(t);
    if (!p && !vid.paused) {
      const sig = lin.piezas.find((x) => x.a > t - 0.01);
      if (sig) { vid.currentTime = sig.a; p = sig; }
      else { vid.pause(); irA(0); }
    }
    if (p && Math.abs(vid.playbackRate - p.vel) > 0.001) vid.playbackRate = p.vel;
    dibujar();
    if (!vid.paused) requestAnimationFrame(cuadro); else animando = false;
  }
  vid.addEventListener("play", () => { $("#e2-play").textContent = "❚❚"; if (!animando) { animando = true; requestAnimationFrame(cuadro); } });
  vid.addEventListener("pause", () => { $("#e2-play").textContent = "▶"; });
  vid.addEventListener("seeked", dibujar);
  $("#e2-play").addEventListener("click", () => { if (vid.paused) { if (tiempoReel() >= (lin?.duracion || 0) - 0.05) irA(0); vid.play().catch(() => {}); } else vid.pause(); });
  $("#e2-sonido").addEventListener("click", () => { vid.muted = !vid.muted; $("#e2-sonido").textContent = vid.muted ? "🔇" : "🔊"; });
  $("#e2-tel").addEventListener("click", (e) => { if (modo === "previa" && !e.target.closest("button")) $("#e2-play").click(); });
  $$(".e2-ver-op").forEach((b) => b.addEventListener("click", () => { modo = b.dataset.e2Ver; vid.pause(); $("#e2-armado").pause(); pintarEditar(); }));

  // Mismo acomodo que los títulos del video (lienzo de 1080 de ancho)
  const TAM = { chico: 64, grande: 124, enorme: 172 };
  function acomodo(lineas, pos, mayus) {
    const ls = lineas.map((l) => { const t = mayus ? l.t.toUpperCase() : l.t; return { t, fs: Math.max(44, Math.min(TAM[l.tam] || 124, Math.floor(980 / ((mayus ? 0.66 : 0.56) * Math.max(3, t.length))))) }; });
    const alto = ls.reduce((s, l) => s + l.fs * 1.04, 0);
    let y = pos === "centro" ? 960 - alto / 2 : pos === "abajo" ? 1536 - alto : 250;
    return ls.map((l) => { const o = { ...l, y }; y += l.fs * 1.04; return o; });
  }
  let tituloVisto = null, subVisto = null, encimaVista = null;
  function dibujar() {
    if (!lin || modo !== "previa") return;
    const r = tiempoReel() + 0.03; // un pelito adelante: al brincar a una frase, su título ya se ve
    const p = piezaEn(vid.currentTime);
    const tel = $("#e2-tel");
    const k = tel.clientWidth / 1080;
    tel.classList.toggle("zoom", Boolean(p?.zoom));
    $("#e2-tiempo").textContent = `${mmssd(Math.min(r, lin.duracion))} / ${mmssd(lin.duracion)}`;
    $("#e2-aguja").style.left = `calc(var(--e2-etq) + (100% - var(--e2-etq)) * ${(r / (lin.duracion || 1)).toFixed(4)})`;
    // Título
    const ti = lin.titulos.find((x) => r >= x.t0 && r < x.t1);
    const capa = $("#e2-titulo-capa");
    const claveT = ti ? `${ti.k}|${k}|${JSON.stringify(ti.lineas)}|${ed().posicion}|${ed().mayusculas}` : null;
    if (claveT !== tituloVisto) {
      tituloVisto = claveT;
      capa.innerHTML = "";
      if (ti) {
        const ac = acomodo(ti.lineas, ti.pos, ed().mayusculas);
        ac.forEach((l, j) => {
          const s = document.createElement("span");
          s.className = "e2-tl";
          if (j === ac.length - 1) { const partes = l.t.split(" "); const u = partes.pop(); s.textContent = partes.length ? `${partes.join(" ")} ` : ""; const em = document.createElement("em"); em.textContent = u; s.append(em); }
          else s.textContent = l.t;
          s.style.top = `${l.y * k}px`;
          s.style.fontSize = `${l.fs * k}px`;
          s.style.animationDelay = `${j * 0.1}s`;
          capa.append(s);
        });
      }
    }
    // Subtítulos
    const su = lin.subs.find((x) => r >= x.t0 && r < x.t1);
    const sub = $("#e2-sub-capa");
    const claveS = su ? `${su.t0}|${ed().subtitulos}` : null;
    if (claveS !== subVisto) {
      subVisto = claveS;
      sub.className = `e2-sub s-${ed().subtitulos}`;
      sub.textContent = su ? (ed().subtitulos === "clasico" || ed().subtitulos === "caja" ? su.texto.toUpperCase() : ed().subtitulos === "minimal" ? su.texto.toLowerCase() : su.texto) : "";
      sub.style.fontSize = `${(ed().subtitulos === "minimal" ? 58 : 80) * k}px`;
    }
    // Encima
    const en = lin.encimas.find((x) => r >= x.t0 && r < x.t1);
    const claveE = en ? `${en.tipo}:${en.ref}` : null;
    if (claveE !== encimaVista) {
      encimaVista = claveE;
      $("#e2-encima").hidden = !en;
      if (en) $("#e2-encima-img").src = en.tipo === "toma" ? `/api/tomas/${en.ref}/miniatura` : `/api/editor/${actual.id}/imagen/${en.ref}`;
    }
    // La frase que suena se marca en el guion
    const f = lin.frases.find((x) => !x.fuera && x.r0 !== null && r >= x.r0 && r < x.r1 + 0.15);
    $$("#e2-frases .e2-frase").forEach((li) => li.classList.toggle("sonando", f && Number(li.dataset.k) === f.k));
  }
  window.addEventListener("resize", () => { tituloVisto = null; subVisto = null; dibujar(); });

  // =====================================================================
  //  Portada
  // =====================================================================
  const PLANTILLAS = { arriba: "Arriba", abajo: "Abajo", centro: "En medio", caja: "Caja", limpio: "Limpio" };
  const COLORES = ["#FF8FD0", "#FFD84D", "#7EE08A", "#6EC6FF", "#FFFFFF"];
  let perfilDe = null, perfil = { imagenes: [] };
  const tamLinea = (l) => Math.max(40, Math.min({ chico: 66, grande: 128, enorme: 190 }[l.tam] || 128, Math.floor(980 / (0.6 * Math.max(3, String(l.t).length)))));
  const port = () => actual?.portada || { lineas: actual?.plan?.portada || [], plantilla: "arriba", color: actual?.color, caras: [] };

  /** Arma la portada en el DOM (mismo HTML y CSS que el PNG del servidor). */
  function portadaEl({ lineas, plantilla, color, foto, formato = "vertical" }) {
    const pt = document.createElement("div");
    pt.className = `ptd pt-${plantilla || "arriba"}${formato === "feed" ? " pt-feed" : ""}`;
    pt.style.setProperty("--pt-color", color || "#FFD84D");
    if (foto) { const img = document.createElement("img"); img.className = "pt-foto"; img.src = foto; img.alt = ""; pt.append(img); }
    const velo = document.createElement("div"); velo.className = "pt-velo"; pt.append(velo);
    const tx = document.createElement("div"); tx.className = "pt-texto"; pt.append(tx);
    const ls = (lineas || []).filter((l) => l.t);
    ls.forEach((l, j) => {
      const s = document.createElement("span");
      s.className = `pt-l pt-${l.tam}`;
      s.style.fontSize = `${tamLinea(l)}px`;
      if (j === ls.length - 1) { const p = l.t.split(" "); const u = p.pop(); s.textContent = p.length ? `${p.join(" ")} ` : ""; const em = document.createElement("em"); em.textContent = u; s.append(em); }
      else s.textContent = l.t;
      tx.append(s);
    });
    return pt;
  }
  function enMarco(marco, pt, ancho, alto = 1920) {
    marco.innerHTML = "";
    const k = ancho / 1080;
    marco.style.width = `${ancho}px`;
    marco.style.height = `${alto * k}px`;
    pt.style.transform = `scale(${k})`;
    pt.style.transformOrigin = "0 0";
    marco.append(pt);
  }

  async function pintarPortada() {
    const p = port();
    const caras = p.caras || [];
    $("#e2-caras-buscar").textContent = p.estado === "buscando" ? "Buscando…" : caras.length ? "Buscar otra vez" : "Buscar mis caras";
    $("#e2-caras-buscar").disabled = p.estado === "buscando" || !actual.tiene_original;
    $("#e2-caras").innerHTML = p.estado === "buscando" ? `<div class="vl-trabajando"><div class="az-carga-icono" aria-hidden="true"><i></i><i></i><i></i></div><small>DELTA está viendo tu video para escoger tus mejores caras…</small></div>`
      : p.estado === "error" ? `<p class="vl-error"><small>${esc(p.error || "")}</small></p>`
      : caras.length ? caras.map((c) => `<button type="button" class="e2-cara ${c.n === p.cara ? "activa" : ""}" data-cara="${c.n}"><img src="${esc(c.chica)}" alt="" loading="lazy" /></button>`).join("")
      : `<small class="tenue">Toca «Buscar mis caras»: DELTA saca cuadros de tu video y escoge en los que mejor sales.</small>`;
    const foto = caras[p.cara ?? 0]?.url || actual.miniatura_url || "";
    const datos = { lineas: p.lineas || [], plantilla: p.plantilla || "arriba", color: p.color || actual.color, foto };
    const marco = $("#e2-pt-marco");
    const ancho = Math.min(360, Math.max(220, (marco.parentElement.clientWidth || 360) - 20));
    enMarco(marco, portadaEl(datos), ancho);
    $("#e2-variantes").innerHTML = "";
    for (const [k, nombre] of Object.entries(PLANTILLAS)) {
      const b = document.createElement("button");
      b.type = "button"; b.className = `e2-var ${k === datos.plantilla ? "activa" : ""}`; b.dataset.pl = k; b.title = nombre;
      const m = document.createElement("span"); m.className = "e2-var-marco";
      enMarco(m, portadaEl({ ...datos, plantilla: k }), 64);
      const t = document.createElement("small"); t.textContent = nombre;
      b.append(m, t);
      $("#e2-variantes").append(b);
    }
    if (document.activeElement?.closest("#e2-pt-lineas") == null) $("#e2-pt-lineas").innerHTML = (p.lineas || []).map((l, j) => filaLinea(l, j, "p")).join("");
    $("#e2-pt-mas").hidden = (p.lineas || []).length >= 4;
    const col = (p.color || actual.color || "").toUpperCase();
    $("#e2-pt-colores").innerHTML = [...new Set([...COLORES, (actual.color || "").toUpperCase()].filter(Boolean))].map((c) => `<button type="button" class="e2-color ${c === col ? "activa" : ""}" data-color="${c}" aria-label="${c}"></button>`).join("") + `<input type="color" id="e2-pt-color-libre" value="${esc(col || "#FFD84D")}" aria-label="Otro color" />`;
    $$("#e2-pt-colores [data-color]").forEach((b) => b.style.setProperty("--c", b.dataset.color));
    $("#e2-pt-feed").checked = p.feed !== false;
    $("#e2-pt-hacer").disabled = !caras.length;
    $("#e2-pt-bajar").innerHTML = p.vertical_url ? `<a class="tb-link" href="${esc(p.vertical_url)}&descargar=1" download>Descargar portada</a>${p.feed_url ? ` · <a class="tb-link" href="${esc(p.feed_url)}&descargar=1" download>Portada 4:5</a>` : ""}` : "";
    // En tu perfil
    if (perfilDe !== actual.cliente_id) { perfilDe = actual.cliente_id; try { perfil = await api(`/editor/${actual.id}/perfil`); } catch { perfil = { imagenes: [] }; } }
    const grid = $("#e2-perfil");
    grid.innerHTML = "";
    const primera = document.createElement("span"); primera.className = "e2-perfil-c nueva";
    grid.append(primera);
    {
      // Instagram recorta la portada al centro (3:4) en la cuadrícula del perfil
      const w = primera.clientWidth || 96, k = w / 1080, pt = portadaEl(datos);
      pt.style.transform = `scale(${k})`; pt.style.transformOrigin = "0 0";
      pt.style.top = `${(w * 4 / 3 - 1920 * k) / 2}px`;
      primera.append(pt);
    }
    for (const src of perfil.imagenes.slice(0, 8)) { const c = document.createElement("span"); c.className = "e2-perfil-c"; const img = document.createElement("img"); img.src = src; img.alt = ""; c.append(img); grid.append(c); }
    for (let j = perfil.imagenes.length; j < 5; j++) { const c = document.createElement("span"); c.className = "e2-perfil-c vacia"; grid.append(c); }
    $("#e2-perfil-nota").textContent = perfil.imagenes.length ? `Así se vería junto a tus últimas publicaciones${perfil.cuenta ? ` de ${perfil.cuenta}` : ""}.` : "Para ver tus publicaciones aquí, abre una vez el Plan de contenido de este cliente.";
  }

  const guardarPortada = async (cambios) => {
    if (!actual) return;
    try { actual = { ...actual, ...(await api(`/editor/${actual.id}/portada`, { method: "PUT", body: cambios })) }; pintarPortada(); } catch (err) { avisar(err.message); }
  };
  $("#e2-caras-buscar").addEventListener("click", async () => {
    try { actual = { ...actual, ...(await api(`/editor/${actual.id}/portada/caras`, { method: "POST" })) }; pintarReel(); } catch (err) { avisar(err.message); }
  });
  $("#e2-caras").addEventListener("click", (e) => { const b = e.target.closest("[data-cara]"); if (b) guardarPortada({ cara: Number(b.dataset.cara) }); });
  $("#e2-variantes").addEventListener("click", (e) => { const b = e.target.closest("[data-pl]"); if (b) guardarPortada({ plantilla: b.dataset.pl }); });
  $("#e2-pt-colores").addEventListener("click", (e) => { const b = e.target.closest("[data-color]"); if (b) guardarPortada({ color: b.dataset.color }); });
  $("#e2-pt-colores").addEventListener("change", (e) => { if (e.target.id === "e2-pt-color-libre") guardarPortada({ color: e.target.value }); });
  $("#e2-pt-feed").addEventListener("change", (e) => guardarPortada({ feed: e.target.checked }));
  let relojP = null;
  $("#e2-pt-lineas").addEventListener("input", () => {
    // La vista previa cambia al instante; se guarda al dejar de escribir
    const lineas = leerLineas($("#e2-pt-lineas"), "p");
    actual.portada = { ...port(), lineas };
    pintarPortadaRapido();
    clearTimeout(relojP);
    relojP = setTimeout(() => guardarPortada({ lineas }), 700);
  });
  $("#e2-pt-lineas").addEventListener("change", (e) => { if (e.target.matches("select")) guardarPortada({ lineas: leerLineas($("#e2-pt-lineas"), "p") }); });
  $("#e2-pt-lineas").addEventListener("click", (e) => {
    const b = e.target.closest("button"); if (!b) return;
    const j = Number(b.closest("[data-p]").dataset.p);
    const lineas = leerLineas($("#e2-pt-lineas"), "p").filter((_, n) => n !== j);
    actual.portada = { ...port(), lineas };
    $("#e2-pt-lineas").innerHTML = lineas.map((l, n) => filaLinea(l, n, "p")).join("");
    guardarPortada({ lineas });
  });
  $("#e2-pt-mas").addEventListener("click", () => {
    const lineas = [...leerLineas($("#e2-pt-lineas"), "p"), { t: "texto", tam: "grande" }];
    actual.portada = { ...port(), lineas };
    $("#e2-pt-lineas").innerHTML = lineas.map((l, n) => filaLinea(l, n, "p")).join("");
    guardarPortada({ lineas });
  });
  function pintarPortadaRapido() {
    const p = port();
    const foto = (p.caras || [])[p.cara ?? 0]?.url || actual.miniatura_url || "";
    const marco = $("#e2-pt-marco");
    enMarco(marco, portadaEl({ lineas: p.lineas, plantilla: p.plantilla, color: p.color, foto }), parseFloat(marco.style.width) || 300);
  }
  $("#e2-pt-hacer").addEventListener("click", async () => {
    const b = $("#e2-pt-hacer");
    b.disabled = true; $("#e2-pt-msg").textContent = "Haciendo la portada…";
    try {
      clearTimeout(relojP);
      await api(`/editor/${actual.id}/portada`, { method: "PUT", body: { lineas: leerLineas($("#e2-pt-lineas"), "p") } });
      actual = { ...actual, ...(await api(`/editor/${actual.id}/portada/hacer`, { method: "POST" })) };
      $("#e2-pt-msg").textContent = "Lista. Descárgala abajo o desde Exportar.";
      pintarPortada();
    } catch (err) { $("#e2-pt-msg").textContent = err.message; }
    finally { b.disabled = false; }
  });

  // =====================================================================
  //  Exportar
  // =====================================================================
  const msg = (t, bien = false) => { const m = $("#ed-d-msg"); m.textContent = t || ""; m.classList.toggle("ok", bien); };
  function pintarExportar() {
    const r = actual;
    const v = $("#ed-d-video");
    const src = r.video_url ? `${r.video_url}?v=${encodeURIComponent(r.terminado || "")}` : "";
    if (v.dataset.src !== src) { v.dataset.src = src; v.innerHTML = src ? `<video src="${esc(src)}" controls playsinline preload="metadata"></video>` : ""; }
    $("#ed-d-datos").innerHTML = [
      `<span class="vl-num"><b>${mmss(r.duracion_original)}</b><small>clip crudo</small></span>`,
      r.duracion_final ? `<span class="vl-num"><b>${mmss(r.duracion_final)}</b><small>reel</small></span>` : "",
      r.plan ? `<span class="vl-num"><b>${r.plan.tomas_quitadas}</b><small>tomas fuera</small></span>` : "",
      `<span class="vl-num"><b>${esc(r.referencia?.nombre || r.estilo_nombre)}</b><small>estilo</small></span>`,
    ].join("");
    $("#ed-d-porque").textContent = r.pendiente ? "Tienes cambios sin armar: toca «Armar video» arriba para que este video los tenga." : r.plan?.por_que || "";
    if (document.activeElement !== $("#ed-d-caption")) $("#ed-d-caption").value = r.plan?.caption || "";
    const d = $("#ed-d-descargar");
    d.hidden = !r.video_url;
    d.href = r.video_url ? `${r.video_url}?descargar=1` : "#";
    $("#e2-ex-portada").hidden = !r.portada?.vertical_url;
    $("#e2-ex-portada").href = r.portada?.vertical_url ? `${r.portada.vertical_url}&descargar=1` : "#";
    $("#e2-ex-feed").hidden = !r.portada?.feed_url;
    $("#e2-ex-feed").href = r.portada?.feed_url ? `${r.portada.feed_url}&descargar=1` : "#";
    $("#ed-d-contenido").hidden = r.estado !== "listo" || Boolean(r.contenido_id);
    pintarGanchos(r);
  }

  function pintarGanchos(r) {
    const g = r.ganchos;
    $("#ed-ganchos").hidden = r.estado !== "listo";
    const haciendo = g?.estado === "haciendo";
    const b = $("#ed-g-crear");
    b.disabled = haciendo || !r.tiene_original;
    b.textContent = g?.versiones?.length && !haciendo ? "Hacer otros 3" : "Crear 3 ganchos";
    b.title = r.tiene_original ? "" : "El clip crudo ya se borró: súbelo de nuevo para sacar ganchos.";
    const lista = (g?.versiones || []).map((v) => `
      <article class="ed-g-card">
        <video src="${esc(v.video_url)}?v=${encodeURIComponent(g.terminado || v.n)}" controls playsinline preload="none" ${v.miniatura_url ? `poster="${esc(v.miniatura_url)}"` : ""}></video>
        <div class="ed-g-txt">
          <small class="az-etiqueta">${v.n}. ${esc(v.nombre)}</small>
          <b>${esc(v.texto || "Mismo texto que el original")}</b>
          <span class="tenue">${esc(v.adelanta ? "Abre con otra frase del clip. " : "Abre igual, cambia el texto. ")}${esc(v.por_que || "")}</span>
          <a class="tb-link" href="${esc(v.video_url)}?descargar=1" download>Descargar</a>
        </div>
      </article>`).join("");
    $("#ed-g-lista").innerHTML = haciendo
      ? `${lista}<div class="vl-trabajando"><div class="az-carga-icono" aria-hidden="true"><i></i><i></i><i></i></div><small>Armando la versión ${(g.versiones?.length || 0) + 1} de 3… (tarda unos minutos)</small></div>`
      : g?.estado === "error" ? `<p class="vl-error"><b>No se pudo</b><small>${esc(g.error || "")}</small></p>` : lista;
  }
  $("#ed-g-crear").addEventListener("click", async () => {
    if (!actual) return;
    try { await api(`/editor/${actual.id}/ganchos`, { method: "POST" }); await ver(actual.id); } catch (err) { msg(err.message); }
  });
  $("#ed-d-copiar").addEventListener("click", async () => {
    try { await navigator.clipboard.writeText($("#ed-d-caption").value); msg("Caption copiado.", true); } catch { msg("No pude copiar; selecciónalo a mano."); }
  });
  $("#ed-d-caption").addEventListener("change", (e) => { if (actual?.linea) guardar({ caption: e.target.value }); });
  $("#ed-d-contenido").addEventListener("click", async () => {
    if (!actual) return;
    try { await api(`/editor/${actual.id}/contenido`, { method: "POST" }); await ver(actual.id); msg("Listo: quedó en Contenido, esperando al cliente.", true); } catch (err) { msg(err.message); }
  });
  $("#ed-d-borrar").addEventListener("click", async () => {
    if (!actual || !confirm("¿Borrar este reel? También se borra el clip crudo.")) return;
    try { await api(`/editor/${actual.id}`, { method: "DELETE" }); dlg.close(); } catch (err) { msg(err.message); }
  });

  return { cargar, ver };
}
