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

// ============================================================ data.json (instituciones, lugares, personas)

/** Convierte data.json en tablas para consultar rápido. Acepta {v,t} y {value,text}. */
function indexar(d) {
  const par = (x) => [norm(x.v !== undefined ? x.v : x.value), norm(x.t !== undefined ? x.t : x.text)];
  const inst = new Map((d.instituciones || []).map(par));
  const lugar = new Map();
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
// Formas de pedirle a Zammad "creados entre A (incluido) y B (excluido)". Se usa la primera que funcione.
const ESTILOS = [
  (a, b) => `created_at:>=${a} AND created_at:<${b}`,
  (a, b) => `created_at:[${a} TO ${b}}`,
  (a, b) => `created_at:>${a} AND created_at:<${b}`,
];
let estilo = 0;
const DIA = 864e5;
const isoDia = (t) => new Date(t).toISOString().slice(0, 10);

/** Todas las páginas de una ventana de fechas. Marca `truncado` si choca con el tope de Zammad (~10.000). */
async function paginar(zammadUrl, headers, a, b) {
  const tickets = [], usuarios = {}, roles = {}, vistos = new Set();
  let truncado = false, paginas = 0;
  for (let pagina = 1; ; pagina++) {
    if (pagina > MAX_PAGINAS) { truncado = true; break; }   // 50 páginas de 200 = el tope de ~10.000
    let r, intento = 0;
    for (;;) {
      const url = `${zammadUrl}/api/v1/tickets/search?query=${encodeURIComponent(ESTILOS[estilo](a, b))}` +
                  `&page=${pagina}&per_page=${POR_PAGINA}&sort_by=created_at&order_by=desc`;
      try { r = await fetch(url, { headers }); } catch (e) { r = { ok: false, status: 'sin respuesta' }; }
      if (r.ok) break;
      if (pagina === 1 && intento === 0 && estilo < ESTILOS.length - 1) { estilo++; continue; }   // esa sintaxis no la aceptó: se prueba la siguiente
      // Un error NO es el tope: el tope de Zammad es de ~10.000 resultados. Los errores (carga, límite de pedidos) se reintentan.
      if (++intento > 3) throw new Error(`Zammad respondió ${r.status} al pedir ${a} a ${b}, página ${pagina}`);
      await new Promise((ok) => setTimeout(ok, 800 * intento));
    }
    const data = await r.json();
    paginas = pagina;
    const assets = data.assets || {};
    const porId = assets.Ticket || {};
    const ids = Array.isArray(data.tickets) ? data.tickets : [];
    Object.assign(usuarios, assets.User || {});
    Object.assign(roles, assets.Role || {});
    // si Zammad repite la misma página (paginación que no avanza), no se suma dos veces y se corta
    let nuevos = 0;
    for (const id of ids) if (porId[id] && !vistos.has(id)) { vistos.add(id); tickets.push(porId[id]); nuevos++; }
    if (ids.length < POR_PAGINA) break;
    if (!nuevos) { truncado = true; break; }
  }
  return { tickets, usuarios, roles, truncado, paginas };
}

/**
 * Tickets creados entre las fechas `a` (incluida) y `b` (excluida), en formato AAAA-MM-DD.
 * Si la ventana es tan grande que Zammad no deja paginarla entera, se parte a la mitad
 * y se piden las dos mitades: así el tope de resultados nunca recorta nada.
 */
async function buscarVentana(zammadUrl, headers, a, b) {
  const r = await paginar(zammadUrl, headers, a, b);
  const dias = (Date.parse(b) - Date.parse(a)) / DIA;
  if (!r.truncado || dias <= 1) return r;
  const m = isoDia(Date.parse(a) + Math.floor(dias / 2) * DIA);
  const [x, y] = await Promise.all([buscarVentana(zammadUrl, headers, a, m), buscarVentana(zammadUrl, headers, m, b)]);
  return { tickets: [...new Map(x.tickets.concat(y.tickets).map((t) => [t.id, t])).values()], usuarios: Object.assign(x.usuarios, y.usuarios), roles: Object.assign(x.roles, y.roles),
    truncado: x.truncado || y.truncado, paginas: x.paginas + y.paginas };
}

const nombreDe = (u) => {
  if (!u) return '';
  const n = `${norm(u.firstname)} ${norm(u.lastname)}`.trim();
  return n || norm(u.email) || '';
};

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
  const rolQ = zr(cli) || ix.rol.get(Number(t.customer_id)) || ix.rolPorNombre(q) || null;
  if (rolQ) personas[q] = rolQ; else dudosos.set(q, (dudosos.get(q) || 0) + 1);

  const owner = Number(t.owner_id);
  const sinOwner = !owner || owner === 1;     // en Zammad el usuario 1 es "sin asignar"
  const o = sinOwner ? SIN_ASIGNAR : (ix.nombre.get(owner) || ix.nombreReal(nombreDe(usuarios[owner]) || ('Agente ' + owner)));

  // Quien atiende es interno solo si es un oficial o supervisor conocido (o figura en GERENCIA_OFICIALES);
  // cualquier otro es una empresa externa, aunque ya no figure en data.json (por ejemplo un proveedor dado de baja).
  let interno = sinOwner || !!zr(usuarios[owner]) || ix.rol.has(owner) || (!ix.prov.has(owner) && !!ix.rolPorNombre(o));
  if (!interno && propios().has(o.toLowerCase())) interno = true;
  if (!interno && !ix.prov.has(owner)) desconocidos.set(o, (desconocidos.get(o) || 0) + 1);

  return {
    n: t.number || String(t.id),
    c, r: ms(t.first_response_at), x: ms(t.close_at), s,
    i: norm(t.facility !== undefined && t.facility !== null && t.facility !== '' ? t.facility : t.organization_id),
    cc, k, q, qm: rolQ ? 1 : 0, t: interno ? 0 : 1, o,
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

/** Corre `tarea` sobre cada elemento, de a `n` a la vez, y devuelve los resultados en el mismo orden. */
async function conLimite(lista, n, tarea) {
  const salida = new Array(lista.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, lista.length) }, async () => { while (i < lista.length) { const k = i++; salida[k] = await tarea(lista[k]); } }));
  return salida;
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

  const cacheMes = new Map();                 // 'AAAA-MM' -> { t, promesa }
  function ventanaMes(m) {
    const clave = isoDia(m).slice(0, 7), sig = new Date(Date.UTC(m.getUTCFullYear(), m.getUTCMonth() + 1, 1));
    const actual = sig > new Date() && m <= new Date();
    const previo = cacheMes.get(clave);
    if (previo && Date.now() - previo.t < (actual ? 2 * 60e3 : TTL_TICKETS_MS)) return previo.promesa;
    const promesa = buscarVentana(zammadUrl, headers, isoDia(m), isoDia(sig));
    cacheMes.set(clave, { t: Date.now(), promesa });
    promesa.catch(() => cacheMes.delete(clave));      // un error no se guarda
    return promesa;
  }

  const cacheTickets = new Map();             // meses -> { t, promesa|valor }

  async function construir(meses) {
    const { ix } = await leerData();
    // una ventana por mes, de la más nueva a la más vieja; cada una se guarda aparte, así pedir "12 meses"
    // después de "2 meses" no vuelve a bajar lo que ya se tenía
    const hoy = new Date(), meses_ = [];
    for (let k = 0; k < meses; k++) meses_.push(new Date(Date.UTC(hoy.getUTCFullYear(), hoy.getUTCMonth() - k, 1)));
    const ventanas = await conLimite(meses_, 2, (m) => ventanaMes(m));
    const desde = isoDia(meses_[meses_.length - 1]);
    const tickets = [], usuarios = {}, roles = {};
    let truncado = false, paginas = 0;
    ventanas.forEach((v) => { tickets.push(...v.tickets); Object.assign(usuarios, v.usuarios); Object.assign(roles, v.roles); truncado = truncado || v.truncado; paginas += v.paginas; });
    const nr = await nombresRol(roles);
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
      ventanas: ventanas.map((v, i) => ({ mes: isoDia(meses_[i]).slice(0, 7), tickets: v.tickets.length, paginas: v.paginas, truncado: v.truncado })), sintaxis: estilo + 1,
      rolesZammad: [...porRol].map(([nombre, usuarios]) => ({ nombre, usuarios })),
      solicitantesComoInstitucion: [...dudosos].sort((a, b) => b[1] - a[1]).slice(0, 30).map(([nombre, tickets]) => ({ nombre, tickets })),
      masNuevo: cs.length ? Math.max(...cs) : null, masViejo: cs.length ? Math.min(...cs) : null };
    return { ok: true, generado: Date.now(), meses, desde, truncado, diag, total: filas.length, instituciones, personas, tickets: filas };
  }

  app.get(`${base}/tickets`, guardia, asinc(async (req, res) => {
    const meses = Math.min(24, Math.max(1, parseInt(req.query.meses, 10) || 12));
    const previo = cacheTickets.get(meses);
    const vigente = previo && Date.now() - previo.t < TTL_TICKETS_MS;
    const forzar = req.query.fresco === '1' && previo && Date.now() - previo.t > MIN_REFRESCO_MS;
    if (forzar) { cacheMes.clear(); cacheTickets.clear(); }                      // "Actualizar": se vuelve a pedir todo a Zammad
    if (vigente && !forzar) return res.json(await previo.promesa);

    const promesa = construir(meses);                  // quien llega mientras tanto espera la misma consulta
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

module.exports = { montar, guardia, _interno: { indexar, compactar, sinCodigo, buscarVentana, claveValida } };
