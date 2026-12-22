// Editor de reels: subir el clip crudo, elegir cliente, estilo y color, y ver los reels que DELTA editó.
const $ = (s) => document.querySelector(s);

export function iniciarEditor(h) {
  const { api, esc, guardado, avisar } = h;
  let info = null;
  let clientes = [];
  let filtro = guardado.get("delta_ed_filtro") || "";
  let estilo = "";
  let archivo = null;
  let reloj = null;
  let actual = null;
  let subiendo = false;
  const ocupado = (r) => ["en_fila", "oyendo", "decidiendo", "armando"].includes(r.estado) || r.ganchos?.estado === "haciendo";
  const PASOS = { en_fila: "En fila…", oyendo: "Oyendo lo que dices…", decidiendo: "Quitando las tomas malas…", armando: "Armando el reel y los subtítulos…" };
  const mmss = (s) => { const n = Math.round(Number(s) || 0); return `${Math.floor(n / 60)}:${String(n % 60).padStart(2, "0")}`; };
  const fecha = (iso) => { try { return new Date(iso).toLocaleDateString("es-MX", { day: "numeric", month: "short" }); } catch { return ""; } };

  async function cargar() {
    if (h.esEquipo?.()) return;
    try {
      const [r, cs] = await Promise.all([api(`/editor${filtro ? `?cliente=${encodeURIComponent(filtro)}` : ""}`), clientes.length ? clientes : api("/cuentas")]);
      info = r;
      clientes = (cs || []).filter((c) => c.estado !== "terminado");
    } catch (e) { $("#ed-aviso").textContent = e.message; $("#ed-aviso").hidden = false; return; }
    pintar();
  }

  // Muestrita de cómo se ve cada estilo
  const MUESTRA = { clasico: "TRES ERRORES", resaltado: "tres <em class=\"ed-ac\">errores</em>", caja: "TRES ERRORES", minimal: "tres errores de tu piel", elegante: "tres errores", solo_cortes: "" };
  function pintarEstilos() {
    const est = info?.estilos || {};
    if (!est[estilo]) estilo = Object.keys(est)[0] || "clasico";
    $("#ed-estilos").innerHTML = Object.entries(est).map(([k, e]) => `
      <button type="button" class="ed-estilo ${k === estilo ? "activa" : ""}" data-ed-estilo="${esc(k)}" role="radio" aria-checked="${k === estilo}">
        <span class="ed-muestra m-${esc(k)}"><span>${k === "solo_cortes" ? "✂︎" : MUESTRA[k] || ""}</span></span>
        <b>${esc(e.nombre)}</b><small>${esc(e.detalle)}</small>
      </button>`).join("");
    // El color va por JS: la política de seguridad no deja estilos escritos dentro del HTML
    document.querySelectorAll("#ed-estilos .ed-muestra").forEach((m) => m.style.setProperty("--acento", $("#ed-color").value));
  }

  function pintar() {
    const r = info || {};
    const sel = $("#ed-cliente");
    const elegido = sel.value || filtro || guardado.get("delta_ed_cliente") || "";
    sel.innerHTML = clientes.map((c) => `<option value="${c.id}" ${String(c.id) === String(elegido) ? "selected" : ""}>${esc(c.nombre)}</option>`).join("") || `<option value="">Primero da de alta un cliente</option>`;
    $("#ed-filtro").innerHTML = `<option value="">Todos los clientes</option>` + clientes.map((c) => `<option value="${c.id}" ${String(c.id) === filtro ? "selected" : ""}>${esc(c.nombre)}</option>`).join("");
    if (!$("#ed-estilos").children.length) cargarEstiloCliente();
    pintarEstilos();
    $("#ed-dias").textContent = String(r.dias_original || 7);

    const avisos = [];
    if (r.ffmpeg === false) avisos.push("El servidor no tiene ffmpeg para armar los videos.");
    if (r.oido === false) avisos.push("Para que DELTA oiga el video falta la llave de ElevenLabs en Railway (ELEVENLABS_API_KEY).");
    if (r.claude === false) avisos.push("Sin la llave de Claude (ANTHROPIC_API_KEY) DELTA solo quita las tomas que se repiten igualito.");
    $("#ed-aviso").innerHTML = avisos.map(esc).join("<br>");
    $("#ed-aviso").hidden = !avisos.length;

    const lista = r.reels || [];
    $("#ed-n").textContent = lista.length ? String(lista.length) : "";
    $("#ed-lista").innerHTML = lista.length ? lista.map(tarjeta).join("")
      : `<p class="pg-vacio rd-vacio">${filtro ? "Todavía no hay reels de este cliente." : "Sube arriba tu primer clip y aquí aparece editado."}</p>`;
    clearTimeout(reloj);
    if (lista.some(ocupado)) reloj = setTimeout(() => { if (location.hash === "#/editor") cargar().catch(() => {}); }, 4e3);
    if (actual && $("#dlg-reel").open) {
      const nuevo = lista.find((x) => x.id === actual.id);
      if (nuevo && nuevo.estado !== actual.estado) ver(nuevo.id);
    }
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
        ${ocupado(r) ? `<div class="vl-trabajando"><div class="az-carga-icono" aria-hidden="true"><i></i><i></i><i></i></div><small>${PASOS[r.estado]}</small></div>`
          : r.estado === "error" ? `<div class="vl-error"><b>No se pudo</b><small>${esc(r.error || "")}</small>${r.tiene_original ? `<button type="button" class="tb-link" data-ed-reintentar>Reintentar</button>` : ""}</div>`
          : `<p class="ed-tiempos"><b>${mmss(r.duracion_original)}</b> → <b>${mmss(r.duracion_final)}</b>${r.plan?.tomas_quitadas ? ` · ${r.plan.tomas_quitadas} toma${r.plan.tomas_quitadas === 1 ? "" : "s"} fuera` : ""}</p>`}
        ${r.ganchos?.estado === "listo" ? `<small class="ed-chip-g">3 ganchos listos</small>` : r.ganchos?.estado === "haciendo" ? `<small class="ed-chip-g">Armando ganchos…</small>` : ""}
        ${r.contenido_id ? `<small class="vl-en-contenido">✓ En Contenido</small>` : ""}
      </div>
    </article>`;
  }

  async function cargarEstiloCliente() {
    const c = $("#ed-cliente").value;
    if (!c) return;
    try {
      const e = await api(`/editor/estilo/${encodeURIComponent(c)}`);
      estilo = e.estilo; $("#ed-color").value = e.color; $("#ed-gancho").checked = e.gancho; // lo último que se usó con este cliente
      pintarEstilos();
    } catch {}
  }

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

  $("#ed-estilos").addEventListener("click", (e) => {
    const b = e.target.closest("[data-ed-estilo]");
    if (!b) return;
    estilo = b.dataset.edEstilo;
    pintarEstilos();
  });
  $("#ed-color").addEventListener("input", pintarEstilos);
  $("#ed-cliente").addEventListener("change", () => { guardado.set("delta_ed_cliente", $("#ed-cliente").value); cargarEstiloCliente(); });
  $("#ed-filtro").addEventListener("change", (e) => { filtro = e.target.value; guardado.set("delta_ed_filtro", filtro); cargar().catch(() => {}); });

  // ---------- Subir ----------
  function subir(url, f) {
    return new Promise((ok, mal) => {
      const x = new XMLHttpRequest();
      x.open("POST", url);
      x.withCredentials = true;
      x.setRequestHeader("Content-Type", "application/octet-stream");
      x.setRequestHeader("X-Delta", "1");
      x.upload.onprogress = (e) => {
        if (!e.lengthComputable) return;
        const p = Math.round((e.loaded / e.total) * 100);
        $("#ed-barra").value = p;
        $("#ed-subiendo-txt").textContent = p < 100 ? `Subiendo ${p} %…` : "Revisando el video…";
      };
      x.onload = () => {
        let d = {};
        try { d = JSON.parse(x.responseText); } catch {}
        if (x.status >= 200 && x.status < 300) ok(d);
        else mal(new Error(d.error || (x.status === 413 ? "El video es demasiado pesado." : "No pude subir el video.")));
      };
      x.onerror = () => mal(new Error("Se cortó la conexión mientras subía el video. Intenta de nuevo."));
      x.send(f);
    });
  }

  $("#ed-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (subiendo) return;
    const cliente = $("#ed-cliente").value;
    if (!archivo) { avisar("Primero elige el video."); return; }
    if (!cliente) { avisar("Elige para qué cliente es."); return; }
    const q = new URLSearchParams({ cliente, estilo, color: $("#ed-color").value, gancho: $("#ed-gancho").checked ? "1" : "0", titulo: $("#ed-titulo").value.trim() });
    subiendo = true;
    $("#ed-ir").disabled = true;
    $("#ed-subiendo").hidden = false;
    $("#ed-barra").value = 0;
    try {
      await subir(`/api/editor?${q}`, archivo);
      archivo = null;
      $("#ed-archivo").value = "";
      $("#ed-titulo").value = "";
      $("#ed-archivo-nombre").textContent = "Elige o arrastra aquí tu video";
      $("#ed-archivo-info").textContent = "Listo, DELTA ya lo está editando. Puedes subir otro.";
      $("#ed-soltar").classList.remove("con-archivo");
      await cargar();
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

  // ---------- Ver un reel ----------
  const msg = (t, bien = false) => { const m = $("#ed-d-msg"); m.textContent = t || ""; m.classList.toggle("ok", bien); };
  async function ver(id) {
    let r;
    try { r = await api(`/editor/${id}`); } catch (err) { avisar(err.message); return; }
    actual = r;
    $("#ed-d-titulo").textContent = r.titulo || "Reel";
    const v = $("#ed-d-video");
    v.innerHTML = r.video_url
      ? `<video src="${esc(r.video_url)}?v=${encodeURIComponent(r.terminado || "")}" controls playsinline preload="metadata"></video>`
      : `<div class="ed-d-espera">${ocupado(r) ? `<div class="az-carga-icono" aria-hidden="true"><i></i><i></i><i></i></div><small>${PASOS[r.estado]}</small>` : `<small>${esc(r.error || "")}</small>`}</div>`;
    $("#ed-d-datos").innerHTML = [
      `<span class="vl-num"><b>${mmss(r.duracion_original)}</b><small>clip crudo</small></span>`,
      r.duracion_final ? `<span class="vl-num"><b>${mmss(r.duracion_final)}</b><small>reel</small></span>` : "",
      r.plan ? `<span class="vl-num"><b>${r.plan.tomas_quitadas}</b><small>tomas fuera</small></span>` : "",
      `<span class="vl-num"><b>${esc(r.estilo_nombre)}</b><small>estilo</small></span>`,
    ].join("");
    $("#ed-d-porque").textContent = r.plan?.por_que || "";
    $("#ed-d-gancho-txt").value = r.plan?.gancho_pantalla || "";
    $("#ed-d-caption").textContent = r.plan?.caption || "";
    $("#ed-d-copiar").hidden = !r.plan?.caption;
    $("#ed-d-estilo").innerHTML = Object.entries(info?.estilos || {}).map(([k, e]) => `<option value="${esc(k)}" ${k === r.estilo ? "selected" : ""}>${esc(e.nombre)}</option>`).join("");
    $("#ed-d-color").value = r.color || "#FFD84D";
    $("#ed-d-gancho").checked = r.gancho;
    const puedeRehacer = r.tiene_original && !ocupado(r);
    $("#ed-d-rehacer").disabled = !puedeRehacer;
    msg(r.tiene_original ? "" : "El clip crudo ya se borró: para otro estilo hay que subirlo de nuevo.");
    const d = $("#ed-d-descargar");
    d.hidden = !r.video_url;
    d.href = r.video_url ? `${r.video_url}?descargar=1` : "#";
    $("#ed-d-contenido").hidden = r.estado !== "listo" || Boolean(r.contenido_id);
    pintarGanchos(r);
    if (!$("#dlg-reel").open) $("#dlg-reel").showModal();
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
    clearTimeout(relojG);
    if (haciendo) relojG = setTimeout(() => { if (actual?.id === r.id && $("#dlg-reel").open) ver(r.id); }, 5e3);
  }
  let relojG = null;
  $("#ed-g-crear").addEventListener("click", async () => {
    if (!actual) return;
    try { await api(`/editor/${actual.id}/ganchos`, { method: "POST" }); await ver(actual.id); cargar().catch(() => {}); } catch (err) { msg(err.message); }
  });

  $("#ed-d-cerrar").addEventListener("click", () => $("#dlg-reel").close());
  $("#dlg-reel").addEventListener("close", () => { const vid = $("#ed-d-video video"); if (vid) vid.pause(); actual = null; });
  $("#ed-d-copiar").addEventListener("click", async () => {
    try { await navigator.clipboard.writeText($("#ed-d-caption").textContent); msg("Caption copiado.", true); } catch { msg("No pude copiar; selecciónalo a mano."); }
  });
  $("#ed-d-rehacer").addEventListener("click", async () => {
    if (!actual) return;
    try {
      await api(`/editor/${actual.id}/rehacer`, { method: "POST", body: { estilo: $("#ed-d-estilo").value, color: $("#ed-d-color").value, gancho: $("#ed-d-gancho").checked, gancho_texto: $("#ed-d-gancho-txt").value } });
      await cargar();
      await ver(actual.id);
      msg("Rehaciéndolo con el estilo nuevo…", true);
    } catch (err) { msg(err.message); }
  });
  $("#ed-d-contenido").addEventListener("click", async () => {
    if (!actual) return;
    try { await api(`/editor/${actual.id}/contenido`, { method: "POST" }); await cargar(); await ver(actual.id); msg("Listo: quedó en Contenido, esperando al cliente.", true); } catch (err) { msg(err.message); }
  });
  $("#ed-d-borrar").addEventListener("click", async () => {
    if (!actual || !confirm("¿Borrar este reel? También se borra el clip crudo.")) return;
    try { await api(`/editor/${actual.id}`, { method: "DELETE" }); $("#dlg-reel").close(); await cargar(); } catch (err) { msg(err.message); }
  });

  return { cargar, ver };
}
