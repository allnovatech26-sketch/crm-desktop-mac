/**
 * Landing pages y catálogo públicos de CRM Desktop.
 *
 * La PC no tiene dirección pública: las páginas las sirve el puente
 * (https://conecta.all-novatech.com/l/<codigo>/<slug>, /catalogo/<token>), 24/7,
 * aunque la PC esté apagada. Este módulo, cada 2 minutos:
 *   1. pide al CRM local sus landings y catálogos (POST /api/v1/desktop/sitios/publicos);
 *   2. sube al puente las imágenes propias que usan (/uploads/… → /m/<sha256>),
 *      achicadas para la web, solo las que el puente aún no tiene;
 *   3. publica cada sitio que cambió (POST /v1/sitios/publicar) y dice cuáles
 *      siguen (POST /v1/sitios/sincronizar): lo demás se borra del puente.
 * Envíos de formularios, visitas y clics vuelven por el MISMO buzón que WhatsApp
 * (object = 'allnova_sitio') e index.js los entrega al CRM.
 *
 * Sin Internet o sin licencia no rompe nada: reintenta en la siguiente vuelta.
 */
const crypto = require('crypto');

const CADA_MS = 2 * 60 * 1000;
const REPUBLICAR_MS = 6 * 60 * 60 * 1000; // aunque no cambie nada (mantiene las direcciones vigentes)
const MAX_MEDIO = 1536 * 1024;
const RE_LOCAL = /^(?:https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?)?(\/uploads\/[^\s"'<>?#]+\.(?:jpe?g|png|webp|gif))$/i;

const huella = (x) => crypto.createHash('sha256').update(typeof x === 'string' || Buffer.isBuffer(x) ? x : JSON.stringify(x)).digest('hex');
const claveDe = (d) => (d.tipo === 'landing' ? `l:${d.codigo}/${d.slug}` : `c:${d.token}`);

/** Tipo real por los primeros bytes. */
function tipoImagen(b) {
  if (!b || b.length < 12) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'image/gif';
  if (b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

/** Recorre la definición y junta las imágenes propias (/uploads/…) que usa. */
function imagenesLocales(valor, acc = new Set()) {
  if (typeof valor === 'string') { const m = RE_LOCAL.exec(valor.trim()); if (m) acc.add(m[1]); }
  else if (Array.isArray(valor)) valor.forEach((v) => imagenesLocales(v, acc));
  else if (valor && typeof valor === 'object') Object.values(valor).forEach((v) => imagenesLocales(v, acc));
  return acc;
}

/** Copia de la definición con cada imagen propia cambiada por la del puente (/m/<sha>). Las que no se pudieron subir se quitan. */
function reemplazarImagenes(valor, mapa) {
  if (typeof valor === 'string') {
    const m = RE_LOCAL.exec(valor.trim());
    return m ? (mapa.get(m[1]) || '') : valor;
  }
  if (Array.isArray(valor)) return valor.map((v) => reemplazarImagenes(v, mapa));
  if (valor && typeof valor === 'object') return Object.fromEntries(Object.entries(valor).map(([k, v]) => [k, reemplazarImagenes(v, mapa)]));
  return valor;
}

class SitiosPuente {
  /**
   * @param {object} o
   * @param {string} o.url                                       https://conecta.all-novatech.com
   * @param {import('./whatsapp-puente').PuenteWhatsApp} o.puente  dueño del canal y del buzón
   * @param {() => Promise<{items: object[]}>} o.leerSitios        del CRM local
   * @param {(ruta: string) => Promise<Buffer>} o.leerMedio        GET de /uploads/… al CRM local
   * @param {(b: Buffer, tipo: string) => {datos: Buffer, tipo: string}|null} [o.optimizar]  achica para la web (Electron nativeImage)
   * @param {(m: string) => void} o.log
   */
  constructor(o) {
    this.url = String(o.url).replace(/\/+$/, '');
    this.o = o;
    this.publicados = new Map(); // clave → huella de lo publicado
    this.ultimaSync = null;
    this.ultimaPublicacion = 0;
    this.estado = { sitios: 0, error: null, ultima: null, rechazados: [] };
  }

  async _pedir(ruta, opciones = {}) {
    const auth = this.o.puente.autorizacion();
    if (!auth) throw new Error('sin canal');
    const r = await fetch(`${this.url}${ruta}`, { ...opciones, headers: { ...(opciones.headers || {}), authorization: auth }, signal: AbortSignal.timeout(30000) });
    const j = await r.json().catch(() => ({}));
    if (r.status === 401) {
      // La credencial ya no vale: se abre un canal nuevo en la próxima vuelta.
      this.o.puente._guardar({ waCanal: null });
      throw new Error('credencial del canal vencida');
    }
    return { status: r.status, ok: r.ok, j };
  }

  /** Sube las imágenes propias que faltan en el puente. Devuelve el mapa /uploads/… → /m/<sha>. */
  async _subirMedios(rutas) {
    const mapa = new Map();
    const pendientes = [];
    // Siempre se pregunta al puente qué falta: el puente borra las imágenes que
    // ningún sitio usa, así que «ya la subí antes» no garantiza que siga ahí.
    for (const ruta of rutas) {
      try {
        let datos = await this.o.leerMedio(ruta);
        let tipo = tipoImagen(datos);
        if (!tipo) continue;
        if (this.o.optimizar && tipo !== 'image/gif') {
          const opt = this.o.optimizar(datos, tipo);
          if (opt && opt.datos && opt.datos.length && opt.datos.length < datos.length) { datos = opt.datos; tipo = opt.tipo; }
        }
        if (datos.length > MAX_MEDIO) { this.o.log(`[sitios] imagen muy grande, no se publica: ${ruta}`); continue; }
        pendientes.push({ ruta, datos, tipo, sha: huella(datos) });
      } catch (e) {
        this.o.log(`[sitios] no se pudo leer ${ruta}: ${e.message}`);
      }
    }
    if (pendientes.length) {
      const rf = await this._pedir('/v1/medios/faltan', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ shas: pendientes.map((p) => p.sha) }) });
      if (!rf.ok || !Array.isArray(rf.j.faltan)) throw new Error(rf.j.error || `el puente respondió ${rf.status} al revisar las imágenes`);
      const faltan = new Set(rf.j.faltan);
      for (const p of pendientes) {
        if (faltan.has(p.sha)) {
          const r = await this._pedir(`/v1/medios/${p.sha}`, { method: 'PUT', headers: { 'content-type': p.tipo }, body: p.datos });
          if (!r.ok) { this.o.log(`[sitios] el puente no aceptó ${p.ruta}: ${r.j.error || r.status}`); continue; }
        }
        mapa.set(p.ruta, `/m/${p.sha}`);
      }
    }
    return mapa;
  }

  async vuelta() {
    let items; let conservar = [];
    try {
      const r = (await this.o.leerSitios()) || {};
      items = r.items || [];
      // Sitios que el CRM no pudo armar esta vez (p. ej. un catálogo con un error
      // pasajero): se conservan en el puente tal como estaban, no se borran.
      conservar = (Array.isArray(r.conservar) ? r.conservar : []).map(String);
    } catch (e) {
      // El CRM aún arranca: se intenta en la próxima vuelta.
      this.estado.error = `CRM: ${e.message}`;
      return;
    }
    const vence = Date.now() - this.ultimaPublicacion > REPUBLICAR_MS;
    const claves = [...new Set([...items.map(claveDe), ...conservar])];
    const huellaSync = huella(claves);
    // Sin canal (se cerró al desconectar WhatsApp o venció la credencial) hay
    // que volver a abrirlo y republicar todo, aunque nada haya cambiado.
    const sinCanal = items.length > 0 && !this.o.puente.autorizacion();
    if (sinCanal) this.publicados.clear();
    const cambiados = items.filter((d) => vence || sinCanal || this.publicados.get(claveDe(d)) !== huella(d));
    if (!cambiados.length && huellaSync === this.ultimaSync) return;
    // Sin sitios y sin nada publicado antes: no hace falta abrir el canal.
    if (!items.length && this.ultimaSync === null && !this.o.puente.autorizacion()) { this.ultimaSync = huellaSync; return; }
    try {
      await this.o.puente.asegurarCanal();
      const rechazados = [];
      for (const d of cambiados) {
        const mapa = await this._subirMedios([...imagenesLocales(d)]);
        const r = await this._pedir('/v1/sitios/publicar', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ item: reemplazarImagenes(d, mapa) }) });
        // 409 (dirección de otra PC) o 422 (no válida): no se reintenta hasta que la landing cambie.
        if (r.ok || r.status === 409 || r.status === 422) this.publicados.set(claveDe(d), huella(d));
        if (r.ok) continue;
        else {
          rechazados.push({ clave: claveDe(d), error: r.j.error || `el puente respondió ${r.status}` });
          this.o.log(`[sitios] ${claveDe(d)} no se publicó: ${r.j.error || r.status}`);
        }
      }
      const s = await this._pedir('/v1/sitios/sincronizar', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ claves }) });
      if (!s.ok) throw new Error(s.j.error || `el puente respondió ${s.status}`);
      for (const k of [...this.publicados.keys()]) if (!claves.includes(k)) this.publicados.delete(k);
      this.ultimaSync = huellaSync;
      if (vence) this.ultimaPublicacion = Date.now();
      this.estado = { sitios: s.j.sitios || 0, error: null, ultima: new Date().toISOString(), rechazados };
      this.o.log(`[sitios] ${cambiados.length} página(s)/catálogo(s) publicados; ${s.j.sitios || 0} en el puente${s.j.borrados ? `, ${s.j.borrados} quitados` : ''}.`);
    } catch (e) {
      this.estado.error = e.message;
      this.o.log(`[sitios] no se pudo publicar: ${e.message}`);
    }
  }

  iniciar() {
    if (this.temporizador) return;
    const correr = () => this.vuelta().catch((e) => this.o.log(`[sitios] ${e.message}`));
    this.inicial = setTimeout(correr, 35 * 1000);
    this.temporizador = setInterval(correr, CADA_MS);
    this.temporizador.unref?.();
    this.inicial.unref?.();
  }

  /** Publicar ya. */
  ahora() { this.publicados.clear(); this.ultimaSync = null; return this.vuelta(); }

  detener() { clearTimeout(this.inicial); clearInterval(this.temporizador); this.temporizador = null; }
}

module.exports = { SitiosPuente, _interno: { imagenesLocales, reemplazarImagenes, tipoImagen, claveDe } };
