/**
 * Panel gerencial: los números reales que muestra gerencia.html.
 *
 * Solo lectura. Trae los tickets de Zammad, los resume en una forma compacta
 * (una fila corta por ticket) y los entrega al panel, que arma todos los
 * gráficos en el navegador. Así cada clic del gerente responde al instante y
 * no vuelve a consultar a Zammad.
 *
 * ACCESO: header  Authorization: Clave xxx   (el único header propio que el CORS
 * de server.js ya permite). Acepta dos claves, ambas variables de entorno en Render:
 *     GERENCIA_CLAVE   la que se le da a gerencia: solo sirve para mirar este panel
 *     ADMIN_CLAVE      la de administración (ya existe)
 * Sin ninguna de las dos, todo responde 503: cerrado por defecto.
 *
 * RUTAS
 *     GET /api/gerencia/tickets?meses=12[&fresco=1]
 *     GET /api/gerencia/diagnostico      qué campos trae un ticket de Zammad (sin nombres ni mails)
 *
 * El preventivo lo entrega preventivo.js en GET /api/preventivo/gerencia, que usa
 * la misma guardia (exportada acá).
 */

'use strict';

const crypto = require('crypto');

const DATA_URL = 'https://fbono-go.github.io/App-Ticket/data.json';
const TTL_DATA_MS = 30 * 60e3;
const TTL_TICKETS_MS = 5 * 60e3;
const MIN_REFRESCO_MS = 60e3;
const POR_PAGINA = 200;          // Zammad corta en 200 aunque se pida más
const MAX_PAGINAS = 50;          // Elasticsearch no pagina más allá de ~10.000 resultados
const MAX_FALLOS = 10;
const BLOQUEO_MS = 15 * 60e3;
const SIN_ASIGNAR = 'Sin asignar';

// Estados de Zammad que se muestran: 1 nuevo, 2 abierto, 3 pendiente, 4 cerrado, 7 pendiente de cierre.
// 5 (fusionado) y 6 (eliminado) no son trabajo real y se descartan.
const ESTADO = { 1: 1, 2: 2, 3: 3, 4: 4, 7: 3 };

const norm = (x) => String(x === undefined || x === null ? '' : x).trim();
const hash = (t) => crypto.createHash('sha256').update(String(t)).digest();
const ms = (iso) => { const t = Date.parse(iso || ''); return Number.isNaN(t) ? null : t; };
/** Nombres (separados por coma) de ex-oficiales que deben contar como personal propio. */
const propios = () => new Set(String(process.env.GERENCIA_OFICIALES || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean));
const sinCodigo = (txt) => norm(txt).replace(/\s*\([^)]*\)\s*$/, '');

// ============================================================ acceso

const fallos = new Map();   // ip -> { n, hasta }

function claves() {
  return [process.env.GERENCIA_CLAVE, process.env.ADMIN_CLAVE].map(norm).filter(Boolean);
}

/** Recorre todas las claves aunque ya haya encontrado una: el tiempo no delata nada. */
function claveValida(txt) {
  if (!txt) return false;
  const h = hash(txt);
  let ok = false;
  for (const c of claves()) if (crypto.timingSafeEqual(h, hash(c))) ok = true;
  return ok;
}

/** La IP real es la última de X-Forwarded-For: la agrega Render; las anteriores las inventa el cliente. */
function ipDe(req) {
  const partes = String(req.headers['x-forwarded-for'] || '').split(',').map((x) => x.trim()).filter(Boolean);
  return partes[partes.length - 1] || req.ip || 'desconocida';
}

function guardia(req, res, next) {
  res.set('Cache-Control', 'no-store');
  if (!claves().length) {
    return res.status(503).json({ ok: false, error: 'Falta configurar GERENCIA_CLAVE en Render' });
  }
  const ip = ipDe(req), f = fallos.get(ip);
  if (f && f.hasta > Date.now()) {
    return res.status(429).json({ ok: false, error: 'Demasiados intentos. Probá de nuevo en 15 minutos.' });
  }
  const m = String(req.get('authorization') || '').match(/^Clave\s+(.+)$/i);
  if (!m || !claveValida(m[1].trim())) {
    if (fallos.size > 5000) for (const [k, v] of fallos) if (!(v.hasta > Date.now())) fallos.delete(k);
    const n = (f && !f.hasta ? f.n : 0) + 1;
    fallos.set(ip, { n, hasta: n >= MAX_FALLOS ? Date.now() + BLOQUEO_MS : 0 });
    return res.status(401).json({ ok: false, error: 'Clave incorrecta' });
  }
  fallos.delete(ip);
  next();
}

// Los tickets que se cargan desde el portal pueden figurar a nombre de otra cuenta de Zammad
// (otro id) aunque sea la misma persona: por eso también se reconoce a la gente por su nombre,
// sin importar tildes, mayúsculas ni el orden (\"Bono Franco\" = \"Franco Bono\").
const fichas = (txt) => norm(txt).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).sort();

// Apodos o nombres abreviados con que Zammad puede traer a alguien de mantenimiento.
// Se suman con la variable GERENCIA_ALIAS en Render: "Ed Molina=Elio Molina;Fran Bono=Franco Bono"
const ALIAS_BASE = ['Ed Molina=Elio Molina', 'Ed Molinas=Elio Molina', 'gerardosacra@gmail.com=Gerardo Sacramone',
  'gustavosalina2018@gmail.com=Gustavo Salinas', 'gabrielernesto@outlook.es=Gabriel Moreno', 'eliaslg73@gmail.com=Gutierrez Elias',
  'juanppioli@hotmail.com=Juan Pablo Pioli', 'rodrinob81@gmail.com=Rodrigo Buitron'].join(';');
/** clave de búsqueda -> nombre real con que se muestra */
const alias = () => new Map(`${ALIAS_BASE};${process.env.GERENCIA_ALIAS || ''}`.split(';').map((p) => p.split('=').map((x) => x.trim()))
  .filter((p) => p.length === 2 && p[0] && p[1]).map(([a, r]) => [fichas(a).join(' '), r]));

// Instituciones y centros de costo que existen en Zammad pero no figuran en data.json.
// Se suman más con GERENCIA_NOMBRES en Render: "i104=GO San Nicolás;cc59=Planta baja"
const NOMBRES_BASE = 'i104=GO San Nicolás;cc62=URQUIZA 2284';
function nombresExtra() {
  const m = { i: new Map(), cc: new Map() };
  `${NOMBRES_BASE};${process.env.GERENCIA_NOMBRES || ''}`.split(';').forEach((p) => {
    const x = p.match(/^\s*(i|cc)\s*([^=]+?)\s*=\s*(.+?)\s*$/i);
    if (x) m[x[1].toLowerCase()].set(x[2], x[3]);
  });
  return m;
}

// ============================================================ data.json (instituciones, lugares, personas)

/** Convierte data.json en tablas para consultar rápido. Acepta {v,t} y {value,text}. */
function indexar(d) {
  const par = (x) => [norm(x.v !== undefined ? x.v : x.value), norm(x.t !== undefined ? x.t : x.text)];
  const extra = nombresExtra();
  const inst = new Map([...extra.i, ...(d.instituciones || []).map(par)]);
  const lugar = new Map(extra.cc);
  Object.values(d.lugares_por_institucion || {}).forEach((a) => (a || []).forEach((x) => { const [v, t] = par(x); lugar.set(v, sinCodigo(t)); }));
  const cat = new Map();
  Object.values(d.categorias_por_area || {}).forEach((a) => (a || []).forEach((x) => { const [v, t] = par(x); cat.set(v, t); }));

  const nombre = new Map(), rol = new Map(), prov = new Set();
  (d.usuarios_derivables || []).forEach((u) => {
    nombre.set(u.id, u.nombre);
    if (u.tipo === 'Proveedor') prov.add(u.id); else rol.set(u.id, 'Oficial');
  });
  // los supervisores son los referentes de cada sector, activos o históricos
  (d.sectores || []).forEach((s) => { if (s.ref_id) { nombre.set(s.ref_id, s.ref); rol.set(s.ref_id, 'Supervisor'); } });
  (d.referentes_historicos || []).forEach((r) => { nombre.set(r.id, r.nombre); rol.set(r.id, 'Supervisor'); });
  // nombre -> rol, para reconocer a la misma persona aunque venga con otro id
  const porNombre = [];
  nombre.forEach((n, id) => { const f = fichas(n); if (rol.has(id) && f.length) porNombre.push([f, rol.get(id)]); });
  const rolPorNombre = (n) => {
    let f = fichas(n); if (!f.length) return null;
    const real = alias().get(f.join(' ')); if (real) f = fichas(real);
    for (const [g, r] of porNombre) {
      const [corto, largo] = f.length <= g.length ? [f, g] : [g, f];
      if (corto.length >= 2 && corto.every((x) => largo.includes(x))) return r;
    }
    return null;
  };
  /** si el nombre es un alias (o un mail) conocido, devuelve el nombre real */
  const nombreReal = (n) => alias().get(fichas(n).join(' ')) || n;
  return { inst, lugar, cat, nombre, rol, prov, rolPorNombre, nombreReal };
}

// ============================================================ Zammad

/**
 * Todos los tickets creados desde `desdeIso`, de a 200 por página y ordenados del
 * más nuevo al más viejo: si Zammad corta antes de tiempo, lo que se pierde es lo más antiguo. Devuelve también los usuarios que
 * Zammad adjunta a cada página (nombre de quien pidió y de quien atiende).
 */
async function buscarTickets(zammadUrl, headers, desdeIso) {
  const tickets = [], usuarios = {}, roles = {};
  let truncado = false, paginas = 0;
  for (let pagina = 1; ; pagina++) {
    if (pagina > MAX_PAGINAS) { truncado = true; break; }
    const url = `${zammadUrl}/api/v1/tickets/search?query=${encodeURIComponent('created_at:>' + desdeIso)}` +
                `&page=${pagina}&per_page=${POR_PAGINA}&sort_by=created_at&order_by=desc`;
    const r = await fetch(url, { headers });
    if (!r.ok) throw new Error('Zammad respondió ' + r.status);
    const data = await r.json();
    paginas = pagina;
    const assets = data.assets || {};
    const porId = assets.Ticket || {};
    const ids = Array.isArray(data.tickets) ? data.tickets : [];
    Object.assign(usuarios, assets.User || {});
    Object.assign(roles, assets.Role || {});
    for (const id of ids) if (porId[id]) tickets.push(porId[id]);
    if (ids.length < POR_PAGINA) break;
  }
  return { tickets, usuarios, roles, truncado, paginas };
}

// En Zammad el rol va escrito al final del nombre: "Brandon Villalba Oficial", "Rocío Aguilera Referente",
// "Georgina Paglini Proveedor". Se usa como marca y se quita del nombre que se muestra.
const MARCA = /\s+(oficial|supervisor|supervisora|referente|proveedor|proveedora)\s*$/i;
const nombreDe = (u) => {
  if (!u) return '';
  const n = `${norm(u.firstname)} ${norm(u.lastname)}`.trim();
  return (n || norm(u.email) || '').replace(MARCA, '');
};
/** 'Oficial', 'Supervisor', 'Proveedor' o null, según la palabra al final del nombre en Zammad */
const marcaDe = (u) => {
  if (!u) return null;
  const m = `${norm(u.firstname)} ${norm(u.lastname)}`.trim().match(MARCA);
  if (!m) return null;
  const w = m[1].toLowerCase();
  return w === 'oficial' ? 'Oficial' : w.startsWith('proveedor') ? 'Proveedor' : 'Supervisor';
};
const marcaMant = (u) => { const m = marcaDe(u); return m === 'Proveedor' ? null : m; };

/**
 * Una fila corta por ticket:
 *   c creado · r primera respuesta · x cerrado (milisegundos) · s estado (1 a 4)
 *   i id de institución · cc centro de costo · k categoría
 *   q quien lo pidió · qm 1 si es de mantenimiento (oficial o supervisor)
 *   t 1 si lo atiende un proveedor · o quien lo atiende
 */
function compactar(t, usuarios, ix, personas, desconocidos, zr, dudosos) {
  const s = ESTADO[t.state_id];
  if (!s) return null;
  const c = ms(t.created_at);
  if (c === null) return null;

  // el centro de costo puede venir como id (se traduce con data.json) o ya como texto
  const crudo = [t.cost_center, t.code, t.place, t.lugar].map(norm).find(Boolean) || '';
  const cc = ix.lugar.get(crudo) || sinCodigo(crudo) || 'Sin centro de costo';
  const k = ix.cat.get(norm(t.category)) || norm(t.category) || 'Sin categoría';

  const cli = usuarios[t.customer_id];
  const q = ix.nombreReal(nombreDe(cli) || ('Usuario ' + t.customer_id));
  const rolQ = marcaMant(cli) || zr(cli) || ix.rol.get(Number(t.customer_id)) || ix.rolPorNombre(q) || null;
  if (rolQ) personas[q] = rolQ; else dudosos.set(q, (dudosos.get(q) || 0) + 1);

  const owner = Number(t.owner_id);
  const sinOwner = !owner || owner === 1;     // en Zammad el usuario 1 es "sin asignar"
  const o = sinOwner ? SIN_ASIGNAR : (ix.nombre.get(owner) || ix.nombreReal(nombreDe(usuarios[owner]) || ('Agente ' + owner)));

  // Quien atiende es interno solo si es un oficial o supervisor conocido (o figura en GERENCIA_OFICIALES);
  // cualquier otro es una empresa externa, aunque ya no figure en data.json (por ejemplo un proveedor dado de baja).
  const marcaO = marcaDe(usuarios[owner]);
  let interno = sinOwner || (marcaO ? marcaO !== 'Proveedor' : false) || (marcaO !== 'Proveedor' && !!zr(usuarios[owner])) || ix.rol.has(owner) || (!ix.prov.has(owner) && !!ix.rolPorNombre(o));
  if (!interno && marcaO !== 'Proveedor' && propios().has(o.toLowerCase())) interno = true;
  if (!interno && !ix.prov.has(owner) && marcaO !== 'Proveedor') desconocidos.set(o, (desconocidos.get(o) || 0) + 1);

  return {
    n: t.number || String(t.id),
    c, r: ms(t.first_response_at), x: ms(t.close_at), s,
    i: norm(t.facility !== undefined && t.facility !== null && t.facility !== '' ? t.facility : t.organization_id),
    a: norm(t.responsible_area), cc, k, q, qm: rolQ ? 1 : 0, t: interno ? 0 : 1, o,
  };
}

/**
 * Rol que Zammad tiene cargado en el usuario: un rol cuyo nombre diga "supervisor" u "oficial".
 * Los nombres de los roles llegan en los datos de los tickets o, si no, de /api/v1/roles.
 */
function rolDeZammad(nombresRol) {
  return (u) => {
    if (!u || !Array.isArray(u.role_ids)) return null;
    const n = u.role_ids.map((id) => String(nombresRol.get(Number(id)) || '').toLowerCase());
    if (n.some((x) => x.includes('supervisor'))) return 'Supervisor';
    if (n.some((x) => x.includes('oficial'))) return 'Oficial';
    return null;
  };
}

/** Corre `tarea` sobre cada elemento, de a `n` a la vez. */
async function conLimite(lista, n, tarea) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, lista.length) }, async () => { while (i < lista.length) await tarea(lista[i++]); }));
}

// ============================================================ montaje

function montar(app, opts) {
  const zammadUrl = opts.zammadUrl, headers = opts.headers;
  const dataUrl = opts.dataUrl || DATA_URL;
  const base = opts.base || '/api/gerencia';

  const asinc = (fn) => (req, res) => {
    Promise.resolve(fn(req, res)).catch((err) => {
      console.error('[gerencia]', req.path, err && err.message);
      res.status(500).json({ ok: false, error: err && err.message ? err.message : String(err) });
    });
  };

  let dataCache = null;                       // { t, ix, instituciones }
  async function leerData() {
    if (dataCache && Date.now() - dataCache.t < TTL_DATA_MS) return dataCache;
    try {
      const r = await fetch(dataUrl);
      if (!r.ok) throw new Error('data.json respondió ' + r.status);
      dataCache = { t: Date.now(), ix: indexar(await r.json()) };
    } catch (e) {
      if (!dataCache) throw e;                // si ya había una copia, se sigue con ella
      console.error('[gerencia] data.json:', e.message);
      dataCache.t = Date.now() - TTL_DATA_MS + 60e3;   // reintenta en un minuto
    }
    return dataCache;
  }

  let rolesCache = null;                      // { t, mapa } — nombres de los roles de Zammad
  async function nombresRol(deAssets) {
    const mapa = new Map(Object.values(deAssets || {}).map((r) => [Number(r.id), norm(r.name)]));
    if (mapa.size) return mapa;
    if (rolesCache && Date.now() - rolesCache.t < TTL_DATA_MS) return rolesCache.mapa;
    try {
      const r = await fetch(`${zammadUrl}/api/v1/roles`, { headers });
      if (r.ok) (await r.json()).forEach((x) => mapa.set(Number(x.id), norm(x.name)));
    } catch (e) { console.error('[gerencia] roles:', e.message); }
    rolesCache = { t: Date.now(), mapa };
    return mapa;
  }

  const cacheTickets = new Map();             // meses -> { t, promesa|valor }

  async function construir(meses) {
    const { ix } = await leerData();
    const d = new Date(); d.setMonth(d.getMonth() - meses); d.setDate(1);
    const desde = d.toISOString().slice(0, 10);
    const { tickets, usuarios, roles, truncado, paginas } = await buscarTickets(zammadUrl, headers, desde);
    return resumir(ix, tickets, usuarios, await nombresRol(roles), { meses, desde, truncado, paginas });
  }

  function resumir(ix, tickets, usuarios, nr, meta) {
    const { meses, desde, truncado, paginas } = meta;
    const personas = {}, desconocidos = new Map(), dudosos = new Map();
    const filas = tickets.map((t) => compactar(t, usuarios, ix, personas, desconocidos, rolDeZammad(nr), dudosos)).filter(Boolean);
    // cuántos usuarios hay por rol de Zammad: sirve para ver si el rol "oficial"/"supervisor" existe con ese nombre
    const porRol = new Map();
    Object.values(usuarios).forEach((u) => (u.role_ids || []).forEach((id) => { const n = nr.get(Number(id)) || ('rol ' + id); porRol.set(n, (porRol.get(n) || 0) + 1); }));

    // instituciones: las de data.json y, si aparece alguna que no está, con su número
    const ids = [...new Set(filas.map((f) => f.i).filter(Boolean))];
    const instituciones = ids.map((id) => ({ id, nombre: ix.inst.get(id) || ('Institución ' + id) }))
      .sort((a, b) => a.nombre.localeCompare(b.nombre));
    const cs = filas.map((f) => f.c);
    const diag = { paginas, recibidos: tickets.length, descartados: tickets.length - filas.length,
      sinClasificar: [...desconocidos].sort((a, b) => b[1] - a[1]).slice(0, 20).map(([nombre, tickets]) => ({ nombre, tickets })),
      rolesZammad: [...porRol].map(([nombre, usuarios]) => ({ nombre, usuarios })),
      solicitantesComoInstitucion: [...dudosos].sort((a, b) => b[1] - a[1]).slice(0, 30).map(([nombre, tickets]) => ({ nombre, tickets })),
      masNuevo: cs.length ? Math.max(...cs) : null, masViejo: cs.length ? Math.min(...cs) : null };
    return { ok: true, generado: Date.now(), meses, desde, truncado, diag, total: filas.length, instituciones, personas, tickets: filas };
  }

  // ======================================================== historial sin tope
  // La búsqueda de Zammad (Elasticsearch) no deja pasar de ~10.000 resultados. El listado
  // /api/v1/tickets lee de la base de datos y no tiene ese tope (va por id, de menor a mayor).
  // El historial se arma una vez en memoria, de los tickets más nuevos a los más viejos, y después
  // solo se piden los que cambiaron (búsqueda por updated_at, que siempre trae pocos).
  let ocupado = 0;                              // pedidos rápidos en curso (el historial les deja paso)
  const H = { tickets: new Map(), usuarios: new Map(), completo: false, armando: null, hasta: null,
    actualizado: 0, refrescando: null, error: null, paginas: 0, desde: null };
  const POR_LISTA = 100;
  const CAMPOS = ['id', 'number', 'state_id', 'created_at', 'updated_at', 'first_response_at', 'close_at', 'customer_id', 'owner_id',
    'facility', 'organization_id', 'responsible_area', 'cost_center', 'code', 'place', 'lugar', 'category'];
  const recortar = (t) => { const o = {}; for (const k of CAMPOS) if (t[k] !== undefined && t[k] !== null) o[k] = t[k]; return o; };

  async function pedirJson(url) {
    for (let intento = 1; ; intento++) {
      let r;
      try { r = await fetch(url, { headers }); } catch (e) { r = null; }
      if (r && r.ok) return r.json();
      if (r && r.status === 404) return null;
      if (intento >= 4) throw new Error(`Zammad respondió ${r ? r.status : 'sin respuesta'} (${url.replace(zammadUrl, '')})`);
      await new Promise((ok) => setTimeout(ok, 700 * intento));
    }
  }
  async function pagina(n) {
    const d = await pedirJson(`${zammadUrl}/api/v1/tickets?page=${n}&per_page=${POR_LISTA}`);
    return Array.isArray(d) ? d : [];
  }
  /** última página con tickets: duplica hasta pasarse y después busca a la mitad (≈ 15 pedidos) */
  async function ultimaPagina() {
    let lo = 1, hi = 64;
    while ((await pagina(hi)).length) { lo = hi; hi *= 2; if (hi > 1e6) throw new Error('No se encontró el final del listado'); }
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if ((await pagina(m)).length) lo = m; else hi = m; }
    return lo;
  }
  function guardar(t) {
    if (!ESTADO[t.state_id]) H.tickets.delete(t.id);       // fusionado o eliminado
    else H.tickets.set(t.id, recortar(t));
  }
  async function completarUsuarios() {
    const faltan = new Set();
    for (const t of H.tickets.values()) for (const id of [t.customer_id, t.owner_id]) if (id && id !== 1 && !H.usuarios.has(id)) faltan.add(id);
    await conLimite([...faltan], 3, async (id) => {
      const u = await pedirJson(`${zammadUrl}/api/v1/users/${id}`).catch(() => null);
      H.usuarios.set(id, u ? { firstname: u.firstname, lastname: u.lastname, email: u.email, role_ids: u.role_ids } : null);
    });
  }
  async function armar(meses) {
    const corte = Date.now() - meses * 31 * 864e5;
    H.desde = new Date(corte).toISOString().slice(0, 10);
    const ultima = await ultimaPagina();
    H.actualizado = Date.now() - 60e3;                     // lo que cambie mientras se arma, lo trae el refresco
    // de la más nueva a la más vieja, de a 4 páginas a la vez, hasta pasar el corte
    for (let p = ultima; p >= 1; p -= 3) {
      const lote = [];
      for (let k = p; k > p - 3 && k >= 1; k--) lote.push(k);
      if (ocupado) await new Promise((ok) => setTimeout(ok, 400));   // cede paso a un pedido de 30 días en curso
      const pags = await Promise.all(lote.map(pagina));
      let viejo = false;
      pags.forEach((lista) => lista.forEach((t) => { const c = ms(t.created_at); if (c !== null && c >= corte) guardar(t); else viejo = true; }));
      H.paginas += lote.length;
      H.hasta = Math.min(...[...H.tickets.values()].map((t) => ms(t.created_at)).filter((x) => x !== null), Date.now());
      if (H.paginas % 20 === 0 || viejo) await completarUsuarios();
      if (viejo) break;
    }
    await completarUsuarios();
    H.completo = true;
  }
  /** trae lo creado o modificado desde el último refresco (son pocos: no choca con el tope) */
  async function refrescar() {
    const desde = new Date(H.actualizado - 120e3).toISOString();
    const inicio = Date.now();
    for (let n = 1; n <= 20; n++) {
      const d = await pedirJson(`${zammadUrl}/api/v1/tickets/search?query=${encodeURIComponent(`updated_at:[${desde} TO *]`)}&page=${n}&per_page=200&sort_by=updated_at&order_by=desc`);
      const ids = (d && d.tickets) || [], porId = (d && d.assets && d.assets.Ticket) || {};
      Object.entries((d && d.assets && d.assets.User) || {}).forEach(([id, u]) => H.usuarios.set(Number(id), { firstname: u.firstname, lastname: u.lastname, email: u.email, role_ids: u.role_ids }));
      ids.forEach((id) => { if (porId[id] && ms(porId[id].created_at) >= Date.parse(H.desde)) guardar(porId[id]); });
      if (ids.length < 200) break;
    }
    await completarUsuarios();
    H.actualizado = inicio;
  }
  function asegurar(meses, forzar) {
    if (!H.armando) {
      H.armando = armar(meses).catch((e) => { H.error = e.message; console.error('[gerencia] historial:', e.message); H.armando = null; });
    }
    if (H.completo && !H.refrescando && (forzar || Date.now() - H.actualizado > 90e3)) {
      H.refrescando = refrescar().catch((e) => console.error('[gerencia] refresco:', e.message)).finally(() => { H.refrescando = null; });
      return H.refrescando;
    }
    return null;
  }
  // Se empieza a armar apenas arranca el servidor, así el primer gerente que entra ya lo encuentra avanzado.
  if (opts.precargar !== false) setTimeout(() => asegurar(13), 20e3);   // después del arranque, sin competir con el primer ingreso

  app.get(`${base}/historial`, guardia, asinc(async (req, res) => {
    const fresco = req.query.fresco === '1';
    const espera = asegurar(13, fresco) || (fresco && H.refrescando);
    if (espera && fresco) await espera;
    if (H.error && !H.tickets.size) { const e = H.error; H.error = null; throw new Error(e); }
    const { ix } = await leerData();
    const usuarios = Object.fromEntries([...H.usuarios].filter(([, u]) => u));
    const salida = resumir(ix, [...H.tickets.values()], usuarios, await nombresRol({}),
      { meses: 12, desde: H.desde, truncado: false, paginas: H.paginas });
    salida.completo = H.completo;
    salida.cargadoDesde = H.completo ? null : H.hasta;   // mientras se arma: hasta qué fecha ya hay datos
    res.json(salida);
  }));

  app.get(`${base}/tickets`, guardia, asinc(async (req, res) => {
    const meses = Math.min(24, Math.max(1, parseInt(req.query.meses, 10) || 12));
    const previo = cacheTickets.get(meses);
    const vigente = previo && Date.now() - previo.t < TTL_TICKETS_MS;
    const forzar = req.query.fresco === '1' && previo && Date.now() - previo.t > MIN_REFRESCO_MS;
    if (vigente && !forzar) return res.json(await previo.promesa);

    ocupado++;
    const promesa = construir(meses);
    promesa.finally(() => { ocupado--; }).catch(() => {});                  // quien llega mientras tanto espera la misma consulta
    cacheTickets.set(meses, { t: Date.now(), promesa });
    try {
      res.json(await promesa);
    } catch (e) {
      cacheTickets.delete(meses);                      // un error no se guarda
      throw e;
    }
  }));

  // Para ajustar el mapeo la primera vez: qué campos trae un ticket y qué valores toman.
  // No devuelve nombres, mails ni textos de los tickets.
  app.get(`${base}/diagnostico`, guardia, asinc(async (req, res) => {
    const url = `${zammadUrl}/api/v1/tickets/search?query=${encodeURIComponent('created_at:>2020-01-01')}&page=1&per_page=20&sort_by=created_at&order_by=desc`;
    const r = await fetch(url, { headers });
    if (!r.ok) throw new Error('Zammad respondió ' + r.status);
    const data = await r.json();
    const lista = (data.tickets || []).map((id) => (data.assets.Ticket || {})[id]).filter(Boolean);
    const campos = {};
    for (const t of lista) for (const [k, v] of Object.entries(t)) {
      if (!campos[k]) campos[k] = { tipo: v === null ? 'null' : typeof v, vacios: 0, ejemplos: new Set() };
      if (v === null || v === '') campos[k].vacios++;
      else if (['facility', 'code', 'place', 'cost_center', 'lugar', 'category', 'subcategory', 'sector', 'floor',
        'state_id', 'priority_id', 'owner_id', 'group_id', 'organization_id'].includes(k) && campos[k].ejemplos.size < 4) campos[k].ejemplos.add(v);
    }
    const salida = {};
    for (const [k, v] of Object.entries(campos)) salida[k] = { tipo: v.tipo, vacios: v.vacios, ejemplos: [...v.ejemplos] };
    const { ix } = await leerData();
    res.json({ ok: true, tickets_revisados: lista.length, campos: salida,
      data_json: { instituciones: ix.inst.size, lugares: ix.lugar.size, categorias: ix.cat.size, personas: ix.nombre.size, proveedores: ix.prov.size } });
  }));
}

module.exports = { montar, guardia, _interno: { indexar, compactar, sinCodigo, buscarTickets, claveValida } };
