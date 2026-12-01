/**
 * license-agent — licencia de esta PC con la oficina de licencias de
 * ALLNOVATECH (https://licencias.all-novatech.com, la misma de AgroNova y
 * NovaControl), producto `crmdesktop`.
 *
 * - La oficina firma la licencia con Ed25519 (sobre el texto b64url); aquí
 *   solo está la llave pública, así que se valida SIN Internet.
 * - La PC se identifica con su `machine` (sale del MachineGuid de Windows) y
 *   un `secreto` propio que nunca se muestra.
 * - Sin prueba gratis: el CRM se usa solo con una licencia pagada, que se
 *   compra o renueva en la cuenta del cliente (all-novatech.com → Mi cuenta →
 *   Mis licencias). En el programa ya no se compra ni se paga.
 * - Activar: «Entrar con mi cuenta AllNovaTech» (código de enlace previo; se
 *   activa la primera clave disponible de la cuenta) o pegar una clave ALLN-….
 * - Sin licencia, vencida, anulada o sin validar por mucho tiempo → solo
 *   lectura (nunca se borra nada). Las licencias ya firmadas (también las de
 *   prueba emitidas antes) siguen valiendo hasta su vencimiento.
 */
const os = require('os');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const LLAVE_PUBLICA = require('./llave-licencia');

const PRODUCTO = 'crmdesktop';
const DIAS_GRACIA = 15;        // sin conectarse después de revalidar_hasta
const EDICIONES = ['essential_ind', 'essential_eq', 'pro_desktop'];
// Un solo producto con todo incluido; lo que cambia entre planes es la cantidad
// de usuarios, que viene firmada en la licencia (campo usuarios).
const EDICION_COMPLETA = 'pro_desktop';
const RX_CLAVE = /^ALLN(-[A-Z0-9]{5}){4}$/;
// Restos de versiones con prueba gratis y compra en el programa: se borran al refrescar o activar.
const CLAVES_ANTIGUAS = ['pruebaDatos', 'pruebaError', 'pruebaNegada', 'licOrden', 'licOrdenEn'];
const sinAntiguas = () => Object.fromEntries(CLAVES_ANTIGUAS.map((x) => [x, null]));
/** Página de la cuenta del cliente donde se compran y renuevan las licencias. */
const PAGINA_LICENCIAS = 'https://all-novatech.com/mi-cuenta/licencias/';

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const llave = crypto.createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(LLAVE_PUBLICA, 'base64')]), format: 'der', type: 'spki' });
const desB64u = (s) => Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64');

/** Licencia firmada `b64url(JSON).b64url(firma)`; la firma cubre el texto b64url. */
function leerToken(token) {
  const [cuerpo, firma] = String(token || '').split('.');
  if (!cuerpo || !firma) return null;
  try {
    if (!crypto.verify(null, Buffer.from(cuerpo), llave, desB64u(firma))) return null;
    const p = JSON.parse(desB64u(cuerpo).toString('utf8'));
    return p && p.prod === PRODUCTO ? p : null;
  } catch (_) { return null; }
}

function idEstable() {
  let guid = '';
  try {
    const out = execFileSync('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid', '/reg:64'], { encoding: 'utf8', windowsHide: true, timeout: 8000 });
    guid = (out.match(/MachineGuid\s+REG_SZ\s+([0-9a-f-]{20,})/i) || [])[1] || '';
  } catch (_) { /* sin registro: datos estables del equipo */ }
  return guid ? `id:${guid.toLowerCase()}` : `eq:${[os.hostname(), os.platform(), os.arch(), os.cpus()?.[0]?.model || ''].join('|')}`;
}

// Fechas como las maneja la oficina (YYYY-MM-DD, hora local).
const fechaLocal = (ms) => { const d = new Date(ms); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 10); };
const hoy = () => fechaLocal(Date.now());
const sumarDias = (iso, n) => { const d = new Date(`${iso}T12:00:00`); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); };
const diasEntre = (a, b) => Math.round((new Date(`${b}T12:00:00`) - new Date(`${a}T12:00:00`)) / 864e5);

class LicenseAgent {
  /**
   * @param {object} o
   * @param {string} o.archivo          donde se guarda la licencia firmada (licencia.jwt)
   * @param {() => object} o.leerConfig
   * @param {(c:object) => void} o.guardarConfig
   * @param {string} o.apiUrl           oficina de licencias
   * @param {string} o.appVersion
   * @param {(m:string)=>void} [o.log]
   */
  constructor(o) {
    Object.assign(this, o);
    this.fs = require('fs');
    this.log = o.log || (() => {});
    this.apiUrl = String(o.apiUrl || '').replace(/\/+$/, '');
  }

  // ── identidad de la PC ───────────────────────────────────────────────────
  _cfg(cambios) {
    const c = this.leerConfig();
    if (!cambios) return c;
    const n = { ...c, ...cambios };
    for (const k of Object.keys(cambios)) if (cambios[k] === null) delete n[k];
    this.guardarConfig(n);
    return n;
  }

  /** 32 hexadecimales en mayúsculas, fijos para esta PC (se recalculan si copian config.json a otra). */
  equipo() {
    const c = this._cfg();
    const id = idEstable();
    const ancla = sha(`crmdesktop-ancla|${id}`).slice(0, 32);
    if (/^[0-9A-F]{32}$/.test(c.licEquipo || '') && c.licAncla === ancla) return c.licEquipo;
    const eq = sha(`crmdesktop-equipo|${id}`).slice(0, 32).toUpperCase();
    this._cfg({ licEquipo: eq, licAncla: ancla });
    return eq;
  }

  secreto() {
    const c = this._cfg();
    if (/^[0-9a-f]{64}$/.test(c.licSecreto || '')) return c.licSecreto;
    const s = crypto.randomBytes(32).toString('hex');
    this._cfg({ licSecreto: s });
    return s;
  }

  installationId() { return this.equipo(); }

  leerToken() {
    try { return this.fs.readFileSync(this.archivo, 'utf8').trim() || null; } catch (_) { return null; }
  }

  guardarToken(token) {
    if (!leerToken(token)) throw new Error('La licencia recibida no tiene una firma válida.');
    this.fs.mkdirSync(require('path').dirname(this.archivo), { recursive: true });
    this.fs.writeFileSync(this.archivo, token);
  }

  borrarToken() { this.fs.rmSync(this.archivo, { force: true }); }

  // ── estado ───────────────────────────────────────────────────────────────
  /**
   * { tipo: 'prueba'|'licencia'|'sin_licencia', edicion, modo: 'completo'|'solo_lectura', motivo,
   *   plan?, cliente?, vence?, dias_restantes?, clave?, usuarios?, equipos?, cuenta? }
   * tipo 'prueba' = licencia de prueba que la oficina firmó antes de dejar de darlas.
   * motivo: ok | prueba | vencida | prueba_vencida | revocada | sin_validar | otro_equipo | sin_licencia
   */
  estado() {
    const c = this._cfg();
    if (!c.instaladoEn) this._cfg({ instaladoEn: new Date().toISOString() });
    const h = hoy();
    const lic = leerToken(this.leerToken());
    const extra = { cuenta: c.licInfo?.cuenta || null };
    if (lic) {
      const edicion = EDICIONES.includes(lic.edicion) ? lic.edicion : EDICION_COMPLETA;
      const prueba = lic.plan === 'PRUEBA';
      const vence = lic.vence || lic.expira || null;
      const base = {
        tipo: prueba ? 'prueba' : 'licencia', edicion, plan: lic.plan, cliente: lic.cliente || null, clave: lic.clave || null,
        vence, usuarios: lic.usuarios ?? null, empresas: lic.empresas ?? null, equipos: lic.equipos ?? null, revalidar_hasta: lic.revalidar_hasta || null, ...extra
      };
      if (lic.equipo && lic.equipo !== this.equipo()) return { ...base, modo: 'solo_lectura', motivo: 'otro_equipo' };
      if (vence && vence < h) return { ...base, modo: 'solo_lectura', motivo: prueba ? 'prueba_vencida' : 'vencida' };
      if (lic.revalidar_hasta && sumarDias(lic.revalidar_hasta, DIAS_GRACIA) < h) return { ...base, modo: 'solo_lectura', motivo: 'sin_validar' };
      return { ...base, modo: 'completo', motivo: prueba ? 'prueba' : 'ok', dias_restantes: vence ? diasEntre(h, vence) : null };
    }
    if (c.licAnulada) return { tipo: 'licencia', edicion: EDICION_COMPLETA, usuarios: 1, modo: 'solo_lectura', motivo: 'revocada', ...extra };
    // Sin licencia (ya no hay prueba gratis): solo lectura hasta activar una.
    // Instalar, entrar y consultar sí se puede.
    return { tipo: 'sin_licencia', edicion: EDICION_COMPLETA, usuarios: 1, modo: 'solo_lectura', motivo: 'sin_licencia', ...extra };
  }

  /** Lo que el backend necesita (env): edición y estado de la licencia. */
  paraBackend() {
    const e = this.estado();
    return {
      edicion: e.edicion,
      licencia: JSON.stringify({ modo: e.modo, motivo: e.motivo, tipo: e.tipo, usuarios: Number(e.usuarios) > 0 ? Number(e.usuarios) : null, empresas: Number(e.empresas) > 0 ? Number(e.empresas) : null, prueba_hasta: e.tipo === 'prueba' ? e.vence || null : null, dias_restantes: e.dias_restantes ?? null, vence: e.vence || null })
    };
  }

  /** paraBackend() sin dias_restantes (baja cada día): cambia solo si cambia algo real. */
  _huellaBackend() {
    const b = this.paraBackend();
    const l = JSON.parse(b.licencia);
    delete l.dias_restantes;
    return `${b.edicion}|${JSON.stringify(l)}`;
  }

  /** Lo que se le entregó al backend al arrancar (index.js → licBackend). */
  marcarEntregada() { this._entregada = this._huellaBackend(); }

  /**
   * true si el backend corre con una licencia distinta de la vigente, por
   * ejemplo si venció o pasó la gracia sin validar con el CRM abierto.
   */
  cambioParaBackend() { return !!this._entregada && this._huellaBackend() !== this._entregada; }

  // ── llamadas a la oficina: POST JSON con producto, machine y secreto; errores en {detail} ──
  async _llamar(ruta, cuerpo, metodo = 'POST') {
    let r;
    try {
      r = await fetch(`${this.apiUrl}/v1/${ruta}`, metodo === 'GET'
        ? { signal: AbortSignal.timeout(15000) }
        : { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(15000),
          body: JSON.stringify({ producto: PRODUCTO, machine: this.equipo(), secreto: this.secreto(), version: this.appVersion, ...cuerpo }) });
    } catch (_) {
      throw Object.assign(new Error('No se pudo conectar con la oficina de licencias de ALLNOVATECH. Revisa tu Internet e inténtalo otra vez.'), { code: 'SIN_CONEXION', red: true });
    }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(j.detail || `La oficina de licencias respondió ${r.status}.`), { status: r.status, vincular: !!j.vincular, code: `OFICINA_${r.status}` });
    return j;
  }

  _guardarInfo(j) {
    const cuenta = 'cuenta' in j ? (j.cuenta || null) : (this._cfg().licInfo?.cuenta || null);
    this._cfg({ licInfo: { estado: j.estado || null, expira: j.expira || null, cuenta, visto: new Date().toISOString() } });
  }

  // ── cuenta AllNovaTech (portal del cliente en all-novatech.com/mi-cuenta/) ──
  /** La PC tiene que estar registrada en la oficina (con una licencia activada alguna vez). */
  _exigirRegistro() {
    if (!leerToken(this.leerToken())) {
      throw Object.assign(new Error('Primero activa tu licencia (necesita Internet).'), { code: 'SIN_REGISTRO' });
    }
  }

  /** Pide un código de enlace: { codigo, url, expira_en }. */
  async iniciarCuenta() {
    this._exigirRegistro();
    const j = await this._llamar('cuenta/iniciar', {});
    if (!String(j.url || '').startsWith('https://')) throw new Error('La oficina no devolvió un enlace válido.');
    return { codigo: j.codigo, url: j.url, expira_en: Number(j.expira_en) || 900 };
  }

  /**
   * «Entrar con mi cuenta all-novatech.com» en el login: solo dice QUIÉN confirmó el
   * código en la web (su correo). No guarda nada ni cambia la cuenta de la licencia.
   * { conectado, vencido, cuenta }
   */
  async identidadCuenta(codigo) {
    const j = await this._llamar('cuenta/previo/estado', { codigo: String(codigo || '') });
    if (!j.conectado) return { conectado: false, vencido: !!j.vencido };
    return { conectado: true, vencido: false, cuenta: j.cuenta ? String(j.cuenta).trim().toLowerCase() : null };
  }

  /**
   * «Entrar con mi cuenta AllNovaTech» para activar (asistente y Licencia) y para
   * iniciar sesión: sirve aunque la PC aún no esté registrada en la oficina, porque
   * el código se ata a su secreto. { codigo, url, expira_en }
   */
  async iniciarCuentaPrevia() {
    const j = await this._llamar('cuenta/previo/iniciar', {});
    if (!String(j.url || '').startsWith('https://')) throw new Error('La oficina no devolvió un enlace válido.');
    return { codigo: j.codigo, url: j.url, expira_en: Number(j.expira_en) || 900 };
  }

  /**
   * { conectado, vencido, cuenta, empresa: { nombre, ruc, contacto }, claves: [{ clave, plan, dias, equipos }] }
   * Al conectarse se recuerda el correo de la cuenta.
   */
  async estadoCuentaPrevia(codigo) {
    const j = await this._llamar('cuenta/previo/estado', { codigo: String(codigo || '') });
    if (!j.conectado) return { conectado: false, vencido: !!j.vencido };
    if (j.cuenta) this._cfg({ licInfo: { ...(this._cfg().licInfo || {}), cuenta: j.cuenta } });
    const claves = (Array.isArray(j.claves) ? j.claves : [])
      .filter((k) => RX_CLAVE.test(String(k?.clave || '')))
      .map((k) => ({ clave: k.clave, plan: String(k.plan || ''), dias: Number(k.dias) || 0, equipos: Number(k.equipos) || 1 }));
    const e = j.empresa || {};
    return {
      conectado: true, vencido: false, cuenta: j.cuenta || null,
      empresa: { nombre: String(e.nombre || '').slice(0, 120), ruc: /^\d{11}$/.test(String(e.ruc || '')) ? e.ruc : null, contacto: e.contacto || null },
      claves
    };
  }

  /**
   * Con un código de cuenta previa ya confirmado en la web, activa la primera
   * clave disponible de esa cuenta (la oficina las da en orden: la más nueva
   * primero). Si una ya no tiene cupo (409) o fue anulada (403/404), prueba la
   * siguiente. Se puede volver a llamar con el mismo código después de comprar.
   *   sin confirmar → { activada: false, conectado: false, vencido }
   *   sin licencias → { activada: false, conectado: true, sinLicencia: true, cuenta, empresa }
   *   activada      → { activada: true, conectado: true, estado, cuenta, empresa, plan }
   */
  async activarConCuenta(codigo) {
    const c = await this.estadoCuentaPrevia(codigo);
    if (!c.conectado) return { activada: false, conectado: false, vencido: !!c.vencido };
    let ultimo = null;
    for (const k of c.claves) {
      try {
        const estado = await this.activar(k.clave, { cliente: c.empresa?.nombre || undefined });
        this.log(`[licencia] activada con la cuenta ${c.cuenta || ''}`.trim());
        return { activada: true, conectado: true, estado, cuenta: c.cuenta, empresa: c.empresa, plan: k.plan || null };
      } catch (e) {
        if (![403, 404, 409].includes(e.status)) throw e;   // sin red u oficina caída: se reintenta
        ultimo = e;
      }
    }
    if (ultimo) throw ultimo;   // tenía claves, pero ninguna se pudo usar en este equipo
    return { activada: false, conectado: true, sinLicencia: true, cuenta: c.cuenta, empresa: c.empresa };
  }

  /** { conectado, cuenta, vencido } — al conectarse se recuerda el correo. */
  async estadoCuenta(codigo) {
    const j = await this._llamar('cuenta/estado', { codigo: String(codigo || '') });
    if (j.conectado && j.cuenta) this._cfg({ licInfo: { ...(this._cfg().licInfo || {}), cuenta: j.cuenta } });
    return { conectado: !!j.conectado, cuenta: j.cuenta || null, vencido: !!j.vencido };
  }

  /** Mensaje a soporte con el diagnóstico de la PC: { numero, cuenta }. */
  async soporte({ asunto, mensaje, email, nombre, diagnostico }) {
    this._exigirRegistro();
    const a = String(asunto || '').trim(), m = String(mensaje || '').trim();
    if (a.length < 3 || a.length > 160) throw new Error('El asunto debe tener entre 3 y 160 caracteres.');
    if (m.length < 5 || m.length > 5000) throw new Error('El mensaje debe tener entre 5 y 5000 caracteres.');
    const conectada = !!this._cfg().licInfo?.cuenta;
    if (!conectada && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(email || '').trim())) throw new Error('Escribe tu correo para que te llegue la respuesta.');
    try {
      const j = await this._llamar('soporte', {
        asunto: a, mensaje: m, email: conectada ? undefined : String(email).trim(),
        nombre: String(nombre || '').trim().slice(0, 120) || undefined, diagnostico: diagnostico || {}
      });
      return { numero: j.numero, cuenta: j.cuenta || null };
    } catch (e) {
      if (e.status === 429) e.message = 'Enviaste muchos mensajes en poco tiempo. Espera un rato e inténtalo otra vez.';
      if (e.status === 502) e.message = 'Soporte no pudo recibir tu mensaje ahora. Escríbenos por WhatsApp desde all-novatech.com.';
      throw e;
    }
  }

  /** «Tengo una clave»: activa una clave ALLN-… en esta PC. Devuelve el estado. */
  async activar(clave, { cliente } = {}) {
    const k = String(clave || '').trim().toUpperCase();
    if (!RX_CLAVE.test(k)) throw Object.assign(new Error('La clave tiene la forma ALLN-XXXXX-XXXXX-XXXXX-XXXXX.'), { code: 'CLAVE_INVALIDA' });
    let j;
    try {
      j = await this._llamar('activar', { clave: k, cliente: String(cliente || '').trim() || this._cfg().licCliente || undefined });
    } catch (e) {
      if (e.status === 404) e.message = 'Esa clave no existe para ALLNOVATECH CRM Desktop. Revisa que esté bien escrita o cópiala desde Mi cuenta → Mis licencias.';
      throw e;
    }
    this.guardarToken(j.licencia);
    this._cfg({ licAnulada: null, ...sinAntiguas() });
    this.log('[licencia] activada con clave');
    await this.refrescar({ forzar: true }).catch(() => {});
    return this.estado();
  }

  /**
   * Al abrir y cada pocas horas (sin Internet no pasa nada). Renueva
   * revalidar_hasta, trae la licencia renovada en la cuenta web y detecta
   * anulaciones. Devuelve true si cambió la licencia (para reiniciar el backend).
   */
  async refrescar({ forzar = false } = {}) {
    let c = this._cfg();
    if (CLAVES_ANTIGUAS.some((x) => x in c)) c = this._cfg(sinAntiguas());
    const token = this.leerToken();
    // Sin licencia no hay nada que consultar: se activa con la cuenta o con una clave.
    if (!leerToken(token)) return false;
    if (!forzar && c.licInfo?.visto && Date.now() - new Date(c.licInfo.visto).getTime() < 60 * 60 * 1000) return false;
    let j;
    try { j = await this._llamar('estado', {}); } catch (e) {
      if (e.status === 401 && e.vincular && token) {
        await this._llamar('vincular', { lic_hash: sha(String(token)) }).catch(() => {});
        try { j = await this._llamar('estado', {}); } catch (_) { return false; }
      } else return false;
    }
    this._guardarInfo(j);
    if (j.licencia) {
      if (j.licencia === token) return false;
      // La oficina vuelve a firmar la licencia a diario solo para adelantar
      // revalidar_hasta: se guarda, pero el backend se reinicia solo si cambia
      // lo que él usa (plan, edición, usuarios, empresas, vencimiento, modo).
      const antes = this._huellaBackend();
      try { this.guardarToken(j.licencia); this._cfg({ licAnulada: null }); } catch (_) { return false; }
      return this._huellaBackend() !== antes || this.cambioParaBackend();
    }
    if (token && j.estado && j.estado !== 'activa' && j.estado !== 'pendiente') {
      this.borrarToken();
      this._cfg({ licAnulada: true });
      this.log(`[licencia] la oficina la marcó como ${j.estado}`);
      return true;
    }
    return false;
  }

  /** Libera esta PC para usar la clave en otra. */
  async desactivar() {
    if (!this.leerToken()) return { liberada: false };
    await this._llamar('liberar', {});
    this.borrarToken();
    this._cfg({ licInfo: null });
    return { liberada: true };
  }
}

module.exports = { LicenseAgent, leerToken, PRODUCTO, EDICION_COMPLETA, PAGINA_LICENCIAS };
