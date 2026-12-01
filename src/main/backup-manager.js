/**
 * backup-manager — respaldos y restauración de ALLNOVATECH CRM Desktop.
 *
 * Respaldo = pg_dump (formato custom) + carpeta de archivos de la app, en un
 * único .allnova cifrado (backup-format.js). Un respaldo no cuenta hasta que se
 * VERIFICA: autenticación del archivo completo + `pg_restore --list` del dump.
 *
 * Restauración (siempre reversible):
 *   1. verificar el archivo con el código → 2. comprobar que el esquema del
 *   respaldo no es más nuevo que la app → 3. respaldo del estado actual →
 *   4. pg_restore en una base NUEVA → 5. recién entonces intercambiar base y
 *   archivos (las anteriores quedan como *_prev) → 6. el backend arranca y
 *   `migrate deploy` actualiza si el respaldo es de una versión anterior.
 *
 * Claves de los datos: el backend guarda cifrados con claves PROPIAS de cada
 * PC (secrets.js) los tokens de WhatsApp/Meta, correo SMTP/IMAP, IA,
 * Google/Zoom, Izipay y los secretos de la verificación en 2 pasos. Sin esas
 * claves, una base restaurada en otra PC no puede leerlos. Por eso cada
 * respaldo lleva (dentro de lo cifrado con el código, nunca en la cabecera)
 * esas claves, y al restaurar esta PC adopta las del respaldo. La restauración
 * reemplaza la base COMPLETA de la PC (todas sus empresas), así que adoptar las
 * claves del respaldo es coherente: todo lo cifrado que queda es del respaldo.
 *
 * Sin Electron: recibe un PgManager ya iniciado y las rutas.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const F = require('./backup-format');

// otros: de cada motivo que no es «diario» (manual, antes-de-…) se conservan los N más recientes.
const ROTACION = { diarios: 7, semanales: 4, mensuales: 12, otros: 10 };
const MOTIVOS_SUELTOS = ['manual', 'antes-de-actualizar', 'antes-de-restaurar'];

/**
 * Claves de secrets.js de las que dependen datos guardados en la base:
 * connectorKey/encryptionKey (tokens y secretos cifrados), jwtSecret (enlaces
 * ya enviados por correo: darse de baja, encuestas CSAT, seguimiento) y el par
 * VAPID (las suscripciones a notificaciones del celular guardadas en la base).
 * Lo propio de la PC (contraseñas de PostgreSQL, código de recuperación,
 * desktopToken, certificado de la red) NO viaja en el respaldo.
 */
const CLAVES_DATOS = ['connectorKey', 'encryptionKey', 'jwtSecret', 'vapidPublica', 'vapidPrivada'];
const REGISTRO_CLAVES = 'claves.json';
const AVISO_SIN_CLAVES = 'Este respaldo es de una versión anterior del CRM y no trae las claves de cifrado de la PC donde se hizo. '
  + 'Si viene de otra PC, las conexiones guardadas (WhatsApp, Meta, correo, IA, Google/Zoom, pasarela de pago) '
  + 'hay que volver a conectarlas y quien use la verificación en 2 pasos debe volver a activarla.';

/** Solo las claves de los datos, con el formato esperado (o null). */
function clavesDeDatos(o) {
  if (!o || !/^[0-9a-f]{64}$/i.test(o.connectorKey || '') || !/^[0-9a-f]{64}$/i.test(o.encryptionKey || '')) return null;
  const c = {};
  for (const k of CLAVES_DATOS) if (typeof o[k] === 'string' && o[k]) c[k] = o[k];
  if (!c.vapidPublica || !c.vapidPrivada) { delete c.vapidPublica; delete c.vapidPrivada; } // el par va junto
  return c;
}

/** Lee el registro claves.json de un respaldo (null si no lo trae o no es válido). */
function leerRegistroClaves(buf) {
  if (!buf) return null;
  try { return clavesDeDatos(JSON.parse(buf.toString('utf8'))); } catch (_) { return null; }
}

/**
 * Qué hacer con las claves al restaurar (puro).
 * - El respaldo trae claves distintas a las de esta PC → adoptarlas.
 * - Iguales → nada.
 * - Respaldo anterior sin claves → como siempre; si no es de esta PC (otra sal,
 *   es decir otro código de recuperación), avisar que hay que reconectar.
 */
function decidirClaves({ delRespaldo, actuales, mismaPc }) {
  if (!delRespaldo) return { accion: 'sin_claves', aviso: mismaPc ? null : AVISO_SIN_CLAVES };
  const distintas = Object.keys(delRespaldo).filter((k) => delRespaldo[k] !== (actuales || {})[k]);
  return distintas.length ? { accion: 'adoptar', claves: delRespaldo, distintas, aviso: null } : { accion: 'iguales', aviso: null };
}

function exec(bin, args, env) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { windowsHide: true, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, ...env } }, (err, stdout, stderr) => {
      if (err) { err.message = `${path.basename(bin)}: ${stderr || err.message}`; return reject(err); }
      resolve(stdout);
    });
  });
}

const sello = (d = new Date()) => d.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);

class BackupManager {
  /**
   * @param {object} o
   * @param {import('./pg-manager').PgManager} o.pg
   * @param {object} o.db        { usuario, password, nombre } de la app
   * @param {object} o.su        { usuario, password } superusuario local
   * @param {string} o.archivos  carpeta de archivos de la app (cwd del backend)
   * @param {string} o.carpeta   carpeta principal de respaldos
   * @param {string} o.migraciones carpeta prisma/migrations de la app instalada
   * @param {{clave:Buffer, sal:Buffer}} o.cripto  clave de respaldo (derivada del código)
   * @param {{leer:()=>object, adoptar:(claves:object)=>void}} [o.claves]  claves de los datos de
   *   esta PC (secrets.js): leer las actuales y guardar las de un respaldo restaurado
   * @param {string} o.appVersion
   * @param {(m:string)=>void} [o.log]
   */
  constructor(o) {
    Object.assign(this, o);
    this.log = o.log || (() => {});
    this.bin = (n) => path.join(path.dirname(o.pg.bin('postgres')), `${n}.exe`);
  }

  envDb() { return { PGPASSWORD: this.db.password, PGHOST: '127.0.0.1', PGPORT: String(this.pg.puerto), PGUSER: this.db.usuario }; }
  envSu() { return { PGPASSWORD: this.su.password, PGHOST: '127.0.0.1', PGPORT: String(this.pg.puerto), PGUSER: this.su.usuario }; }

  migracionesLocales() {
    return fs.existsSync(this.migraciones)
      ? fs.readdirSync(this.migraciones, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort()
      : [];
  }

  async resumenBase(db = this.db.nombre) {
    const sql = "SELECT json_build_object("
      + "'empresa',(SELECT nomb_empre FROM empresa ORDER BY id LIMIT 1),"
      + "'conteos',json_build_object('usuarios',(SELECT count(*) FROM usuario),'leads',(SELECT count(*) FROM leads),"
      + "'clientes',(SELECT count(*) FROM clientes),'cotizaciones',(SELECT count(*) FROM cotizaciones),"
      + "'ordenes_venta',(SELECT count(*) FROM orden_venta),'productos',(SELECT count(*) FROM inventario_items)),"
      + "'migraciones',(SELECT coalesce(json_agg(migration_name ORDER BY migration_name),'[]') FROM _prisma_migrations WHERE finished_at IS NOT NULL))";
    const out = await exec(this.bin('psql'), ['-d', db, '-At', '-v', 'ON_ERROR_STOP=1', '-c', sql], this.envDb());
    return JSON.parse(out.trim());
  }

  /**
   * Crea y verifica un respaldo. motivo: diario | manual | antes-de-actualizar | antes-de-restaurar.
   * `conservar`: rutas que la rotación no debe borrar (el respaldo que se está restaurando).
   */
  async crear({ motivo = 'manual', carpeta = this.carpeta, copiaA = null, conservar = [] } = {}) {
    fs.mkdirSync(carpeta, { recursive: true });
    const trabajo = fs.mkdtempSync(path.join(os.tmpdir(), 'alnv-bk-'));
    try {
      const dump = path.join(trabajo, 'db.dump');
      await exec(this.bin('pg_dump'), ['-d', this.db.nombre, '-Fc', '-Z', '0', '-f', dump], this.envDb());
      await exec(this.bin('pg_restore'), ['--list', dump]); // el dump es legible por pg_restore

      const resumen = await this.resumenBase();
      const archivosApp = F.listarArchivos(this.archivos).map(({ abs, rel }) => ({ nombre: `archivos/${rel}`, abs }));
      const entradas = [{ nombre: 'db.dump', abs: dump }, ...archivosApp];
      // Las claves de esta PC van en memoria (nunca a un archivo en claro) y
      // dentro de lo cifrado; la cabecera solo dice que las trae.
      const claves = this.claves ? clavesDeDatos(this.claves.leer()) : null;
      if (claves) entradas.push({ nombre: REGISTRO_CLAVES, datos: Buffer.from(JSON.stringify({ version: 1, ...claves }), 'utf8') });
      const destino = path.join(carpeta, `ALLNOVATECH-respaldo-${sello()}-${motivo}.allnova`);
      await F.escribir({
        destino,
        clave: this.cripto.clave,
        sal: this.cripto.sal,
        cabecera: { app_version: this.appVersion, creado_en: new Date().toISOString(), motivo, ...resumen, archivos: archivosApp.length, ...(claves ? { claves_datos: 1 } : {}) },
        entradas
      });
      await F.verificar({ archivo: destino, clave: this.cripto.clave });
      this.log(`[respaldo] ${path.basename(destino)} verificado (${(fs.statSync(destino).size / 1048576).toFixed(1)} MB)`);

      const copia = copiaA ? this.copiarExtra(destino, copiaA) : null;
      this.rotar(carpeta, { conservar });
      return { archivo: destino, cabecera: F.leerCabecera(destino).cabecera, copia };
    } finally {
      fs.rmSync(trabajo, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }

  /**
   * Copia adicional (USB, Drive…) con la misma rotación que la carpeta
   * principal. No hace fallar el respaldo: devuelve { ok, carpeta, error } para
   * que la pantalla de respaldos muestre el problema.
   */
  copiarExtra(origen, copiaA) {
    const final = path.join(copiaA, path.basename(origen));
    const parcial = `${final}.parcial`; // si se desconecta la USB a mitad, no queda un .allnova roto
    try {
      fs.mkdirSync(copiaA, { recursive: true });
      fs.copyFileSync(origen, parcial);
      if (fs.statSync(parcial).size !== fs.statSync(origen).size) throw new Error('la copia quedó incompleta');
      fs.renameSync(parcial, final);
      this.rotar(copiaA);
      return { ok: true, carpeta: copiaA, error: null };
    } catch (e) {
      try { fs.rmSync(parcial, { force: true }); } catch (_) {}
      this.log(`[respaldo] no se pudo copiar a ${copiaA}: ${e.message}`);
      return { ok: false, carpeta: copiaA, error: e.message };
    }
  }

  listar(carpeta = this.carpeta) {
    if (!fs.existsSync(carpeta)) return [];
    return fs.readdirSync(carpeta)
      .filter((f) => f.endsWith('.allnova'))
      .map((f) => {
        const archivo = path.join(carpeta, f);
        try {
          const { cabecera, sal } = F.leerCabecera(archivo);
          return { archivo, nombre: f, bytes: fs.statSync(archivo).size, ...cabecera, sal: sal.toString('hex') };
        } catch (e) {
          return { archivo, nombre: f, error: e.message };
        }
      })
      .sort((a, b) => String(b.creado_en || '').localeCompare(String(a.creado_en || '')));
  }

  /**
   * Rotación: "diario" = 7 últimos días + 1 por semana (4) + 1 por mes (12);
   * manual y antes-de-… = los ROTACION.otros más recientes de cada motivo.
   * Solo toca los respaldos de ESTA PC (misma sal = mismo código de
   * recuperación): una carpeta compartida (Drive) puede tener los de otra PC.
   */
  rotar(carpeta = this.carpeta, { conservar: noBorrar = [] } = {}) {
    const salPropia = this.cripto.sal.toString('hex');
    const intocables = new Set(noBorrar.map((a) => path.resolve(a)));
    const propios = this.listar(carpeta).filter((r) => r.creado_en && r.sal === salPropia && !intocables.has(path.resolve(r.archivo)));
    const borrar = (r) => {
      try { fs.rmSync(r.archivo, { force: true }); this.log(`[respaldo] rotado ${r.nombre}`); } catch (e) { this.log(`[respaldo] no se pudo rotar ${r.nombre}: ${e.message}`); }
    };
    for (const motivo of MOTIVOS_SUELTOS) propios.filter((r) => r.motivo === motivo).slice(ROTACION.otros).forEach(borrar);
    const diarios = propios.filter((r) => r.motivo === 'diario');
    const conservar = new Set();
    const dias = new Set(); const semanas = new Set(); const meses = new Set();
    for (const r of diarios) {
      const d = new Date(r.creado_en);
      const dia = d.toISOString().slice(0, 10);
      const semana = `${d.getUTCFullYear()}-${Math.floor((d - new Date(Date.UTC(d.getUTCFullYear(), 0, 1))) / 6048e5)}`;
      const mes = d.toISOString().slice(0, 7);
      if (dias.size < ROTACION.diarios && !dias.has(dia)) { dias.add(dia); conservar.add(r.archivo); }
      else if (semanas.size < ROTACION.semanales && !semanas.has(semana)) { semanas.add(semana); conservar.add(r.archivo); }
      else if (meses.size < ROTACION.mensuales && !meses.has(mes)) { meses.add(mes); conservar.add(r.archivo); }
    }
    for (const r of diarios) if (!conservar.has(r.archivo)) borrar(r);
  }

  /** Vista previa antes de restaurar: verifica el código y la compatibilidad. */
  async previsualizar({ archivo, codigo }) {
    const { cabecera, sal } = F.leerCabecera(archivo);
    const clave = codigo ? F.derivarClave(codigo, sal) : this.cripto.clave;
    await F.verificar({ archivo, clave });
    const locales = new Set(this.migracionesLocales());
    const faltan = (cabecera.migraciones || []).filter((m) => !locales.has(m));
    return { cabecera, compatible: faltan.length === 0, faltan, clave, sal };
  }

  /**
   * Restaura. El backend DEBE estar detenido (lo hace quien llama).
   * Devuelve el respaldo de seguridad creado antes de restaurar y `claves`
   * ({ accion, aviso }): si se adoptaron las claves del respaldo o hay que
   * reconectar. Quien llama arranca el backend DESPUÉS, ya con las claves nuevas.
   */
  async restaurar({ archivo, codigo }) {
    const vista = await this.previsualizar({ archivo, codigo });
    if (!vista.compatible) {
      throw Object.assign(new Error('Este respaldo es de una versión más nueva del CRM. Actualiza la aplicación antes de restaurarlo.'), { code: 'RESPALDO_MAS_NUEVO' });
    }
    // El respaldo de seguridad se hace ANTES de adoptar claves, así que lleva
    // las claves actuales de esta PC: si se deshace la restauración con él, la
    // PC recupera también sus claves y lo de antes se vuelve a leer.
    // La rotación de ese respaldo no puede borrar el archivo que se va a restaurar.
    const seguridad = await this.crear({ motivo: 'antes-de-restaurar', conservar: [archivo] });

    // Junto a la carpeta de datos (mismo disco): rename de archivos sin EXDEV.
    const trabajo = fs.mkdtempSync(path.join(path.dirname(this.archivos), '.restaurando-'));
    const tmpDb = `crm_restaurando_${crypto.randomBytes(3).toString('hex')}`;
    try {
      const { memoria } = await F.extraer({ archivo, clave: vista.clave, carpetaDestino: trabajo, enMemoria: [REGISTRO_CLAVES] });
      const delRespaldo = leerRegistroClaves(memoria[REGISTRO_CLAVES]);
      const su = this.envSu();
      await exec(this.bin('psql'), ['-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c', `CREATE DATABASE ${tmpDb} OWNER ${this.db.usuario} ENCODING 'UTF8'`], su);
      await exec(this.bin('pg_restore'), ['-d', tmpDb, '--no-owner', '--role', this.db.usuario, '--exit-on-error', path.join(trabajo, 'db.dump')], su);
      const restaurado = await this.resumenBase(tmpDb);

      // Intercambio: solo ahora se toca lo actual (queda como *_prev).
      const prevDb = `${this.db.nombre}_prev_${sello().replace('-', '_')}`;
      await exec(this.bin('psql'), ['-d', 'postgres', '-v', 'ON_ERROR_STOP=1',
        '-c', `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname IN ('${this.db.nombre}','${tmpDb}') AND pid <> pg_backend_pid()`,
        '-c', `ALTER DATABASE ${this.db.nombre} RENAME TO ${prevDb}`,
        '-c', `ALTER DATABASE ${tmpDb} RENAME TO ${this.db.nombre}`], su);

      const prevArchivos = `${this.archivos}_prev_${sello()}`;
      if (fs.existsSync(this.archivos)) fs.renameSync(this.archivos, prevArchivos);
      const extraidos = path.join(trabajo, 'archivos');
      if (fs.existsSync(extraidos)) fs.renameSync(extraidos, this.archivos);
      else fs.mkdirSync(this.archivos, { recursive: true });

      // Recién con la base y los archivos ya cambiados: si algo falló antes, la
      // PC sigue con sus datos y sus claves.
      const claves = this.aplicarClaves({ delRespaldo, mismaPc: vista.sal.equals(this.cripto.sal) });
      this.log(`[restaurar] ${path.basename(archivo)} → ${restaurado.empresa} (anterior conservado como ${prevDb})`);
      return { restaurado, seguridad: seguridad.archivo, anterior: { db: prevDb, archivos: prevArchivos }, claves };
    } catch (e) {
      await exec(this.bin('psql'), ['-d', 'postgres', '-c', `DROP DATABASE IF EXISTS ${tmpDb}`], this.envSu()).catch(() => {});
      throw e;
    } finally {
      fs.rmSync(trabajo, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }

  /** Adopta (si hace falta) las claves del respaldo. Nunca devuelve las claves. */
  aplicarClaves({ delRespaldo, mismaPc }) {
    if (!this.claves) return { accion: 'sin_gestion', aviso: null };
    const d = decidirClaves({ delRespaldo, actuales: clavesDeDatos(this.claves.leer()) || {}, mismaPc });
    if (d.accion === 'adoptar') {
      try {
        this.claves.adoptar(d.claves);
        this.log(`[restaurar] esta PC adoptó las claves de cifrado del respaldo (${d.distintas.join(', ')}): las conexiones guardadas se vuelven a leer`);
      } catch (e) {
        this.log(`[restaurar] AVISO: no se pudieron guardar las claves del respaldo: ${e.message}`);
        return { accion: 'error', aviso: `No se pudieron guardar las claves de cifrado del respaldo (${e.message}). Las conexiones guardadas (WhatsApp, Meta, correo, IA, pasarela de pago) hay que volver a conectarlas.` };
      }
    } else if (d.aviso) {
      this.log(`[restaurar] AVISO: ${d.aviso}`);
    }
    return { accion: d.accion, aviso: d.aviso };
  }

  /**
   * Prueba de restauración (semanal): restaura el último respaldo verificado en
   * una base TEMPORAL y compara los conteos con su cabecera. No toca la base
   * real ni los archivos. Devuelve { ok, respaldo, detalle }.
   */
  async probarRestauracion() {
    const ultimo = this.listar().find((r) => !r.error && r.creado_en);
    if (!ultimo) return { ok: false, respaldo: null, detalle: 'No hay respaldos para probar.' };
    const vista = await this.previsualizar({ archivo: ultimo.archivo, codigo: null });
    if (!vista.compatible) return { ok: false, respaldo: ultimo.nombre, detalle: 'El último respaldo es de una versión más nueva.' };
    const trabajo = fs.mkdtempSync(path.join(os.tmpdir(), 'alnv-prueba-'));
    const tmpDb = `crm_prueba_${crypto.randomBytes(3).toString('hex')}`;
    const su = this.envSu();
    try {
      await F.extraer({ archivo: ultimo.archivo, clave: vista.clave, carpetaDestino: trabajo, enMemoria: [REGISTRO_CLAVES] });
      await exec(this.bin('psql'), ['-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c', `CREATE DATABASE ${tmpDb} OWNER ${this.db.usuario} ENCODING 'UTF8'`], su);
      await exec(this.bin('pg_restore'), ['-d', tmpDb, '--no-owner', '--role', this.db.usuario, '--exit-on-error', path.join(trabajo, 'db.dump')], su);
      const r = await this.resumenBase(tmpDb);
      const esperado = vista.cabecera.conteos || {};
      const distintos = Object.keys(esperado).filter((k) => Number(esperado[k]) !== Number(r.conteos?.[k]));
      const ok = distintos.length === 0;
      this.log(`[respaldo] prueba de restauración de ${ultimo.nombre}: ${ok ? 'OK' : 'conteos distintos: ' + distintos.join(', ')}`);
      return { ok, respaldo: ultimo.nombre, detalle: ok ? 'Se restauró completo en una base de prueba.' : `Conteos distintos: ${distintos.join(', ')}` };
    } finally {
      await exec(this.bin('psql'), ['-d', 'postgres', '-c', `DROP DATABASE IF EXISTS ${tmpDb}`], su).catch(() => {});
      fs.rmSync(trabajo, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }

  /**
   * Limpia lo que dejan las restauraciones: bases y carpetas *_prev_* de más
   * de `dias` días (siempre conserva las `conservar` más recientes) y restos
   * de restauraciones o pruebas interrumpidas. Antes de cada restauración se
   * creó y verificó un respaldo, así que nada se pierde.
   */
  async limpiarAnteriores({ dias = 30, conservar = 2, ahora = new Date() } = {}) {
    const limite = ahora.getTime() - dias * 864e5;
    const fechaDe = (nombre) => {
      const m = /_prev_(\d{8})[_-](\d{6})/.exec(nombre);
      return m ? Date.UTC(+m[1].slice(0, 4), +m[1].slice(4, 6) - 1, +m[1].slice(6, 8), +m[2].slice(0, 2), +m[2].slice(2, 4), +m[2].slice(4, 6)) : null;
    };
    const elegir = (nombres) => nombres
      .map((n) => ({ n, t: fechaDe(n) })).filter((x) => x.t !== null)
      .sort((a, b) => b.t - a.t)
      .filter((x, i) => i >= conservar && x.t < limite)
      .map((x) => x.n);
    const borrados = { bases: [], carpetas: [] };
    const su = this.envSu();

    const out = await exec(this.bin('psql'), ['-d', 'postgres', '-At', '-c', 'SELECT datname FROM pg_database'], su);
    const bases = out.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
    const prefijo = `${this.db.nombre}_prev_`;
    const huerfanas = bases.filter((b) => /^crm_(restaurando|prueba)_[0-9a-f]{6}$/.test(b));
    for (const b of [...elegir(bases.filter((x) => x.startsWith(prefijo))), ...huerfanas]) {
      try {
        await exec(this.bin('psql'), ['-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c', `DROP DATABASE IF EXISTS "${b.replace(/"/g, '')}"`], su);
        borrados.bases.push(b);
      } catch (e) { this.log(`[respaldo] no se pudo borrar la base ${b}: ${e.message}`); }
    }

    const padre = path.dirname(this.archivos);
    const base = path.basename(this.archivos);
    const entradas = fs.existsSync(padre) ? fs.readdirSync(padre) : [];
    const carpetasPrev = elegir(entradas.filter((n) => n.startsWith(`${base}_prev_`)));
    const restos = entradas.filter((n) => n.startsWith('.restaurando-'));
    for (const c of [...carpetasPrev, ...restos]) {
      try { fs.rmSync(path.join(padre, c), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); borrados.carpetas.push(c); } catch (e) { this.log(`[respaldo] no se pudo borrar ${c}: ${e.message}`); }
    }
    if (borrados.bases.length || borrados.carpetas.length) this.log(`[respaldo] limpieza: ${borrados.bases.length} base(s) y ${borrados.carpetas.length} carpeta(s) antiguas`);
    return borrados;
  }
}

module.exports = { BackupManager, ROTACION, CLAVES_DATOS, clavesDeDatos, decidirClaves, leerRegistroClaves };
