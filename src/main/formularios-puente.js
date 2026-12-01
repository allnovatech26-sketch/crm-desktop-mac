/**
 * Formularios y QR públicos de CRM Desktop.
 *
 * La PC no tiene dirección pública: la página del formulario y los QR los sirve
 * el puente (https://conecta.all-novatech.com/f/<token>, /qr/<token>), 24/7.
 * Este módulo:
 *   1. abre el canal del buzón aunque la empresa no use WhatsApp (asegurarCanal);
 *   2. cada minuto pide al CRM local sus formularios/QR activos y, si cambiaron,
 *      los publica en el puente (POST /v1/formularios/publicar);
 *   3. los envíos y escaneos llegan cifrados por el MISMO buzón que WhatsApp
 *      (object = 'allnova_formulario') y index.js los entrega al CRM.
 *
 * Sin Internet o sin licencia no rompe nada: reintenta en la siguiente vuelta.
 */
const crypto = require('crypto');

const CADA_MS = 60 * 1000;
const REPUBLICAR_MS = 6 * 60 * 60 * 1000; // aunque no cambie nada (por si el puente se limpió)

class FormulariosPuente {
  /**
   * @param {object} o
   * @param {string} o.url                       https://conecta.all-novatech.com
   * @param {import('./whatsapp-puente').PuenteWhatsApp} o.puente  dueño del canal y del buzón
   * @param {() => Promise<{items: object[]}>} o.leerPublicos       del CRM local
   * @param {(m: string) => void} o.log
   */
  constructor(o) {
    this.url = String(o.url).replace(/\/+$/, '');
    this.o = o;
    this.ultimaHuella = null;
    this.ultimaPublicacion = 0;
    this.estado = { publicados: 0, error: null, ultima: null };
  }

  static huella(items) {
    return crypto.createHash('sha256').update(JSON.stringify(items)).digest('hex');
  }

  async vuelta() {
    let items;
    try {
      items = ((await this.o.leerPublicos()) || {}).items || [];
    } catch (e) {
      // El CRM aún arranca (o el módulo está apagado): se intenta en la próxima vuelta.
      this.estado.error = `CRM: ${e.message}`;
      return;
    }
    const huella = FormulariosPuente.huella(items);
    const vence = Date.now() - this.ultimaPublicacion > REPUBLICAR_MS;
    if (huella === this.ultimaHuella && !vence) return;
    // Sin formularios ni QR y sin nada publicado antes: no hace falta abrir el canal.
    if (!items.length && this.ultimaHuella === null && !this.o.puente.autorizacion()) { this.ultimaHuella = huella; return; }
    try {
      await this.o.puente.asegurarCanal();
      const auth = this.o.puente.autorizacion();
      if (!auth) throw new Error('sin canal');
      const r = await fetch(`${this.url}/v1/formularios/publicar`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: auth },
        body: JSON.stringify({ items }),
        signal: AbortSignal.timeout(20000)
      });
      const j = await r.json().catch(() => ({}));
      if (r.status === 401) {
        // La credencial ya no vale: se abre un canal nuevo en la próxima vuelta.
        this.o.puente._guardar({ waCanal: null });
        throw new Error('credencial del canal vencida');
      }
      if (!r.ok) throw new Error(j.error || `el puente respondió ${r.status}`);
      this.ultimaHuella = huella;
      this.ultimaPublicacion = Date.now();
      this.estado = { publicados: j.publicados || 0, error: null, ultima: new Date().toISOString(), rechazados: (j.rechazados || []).length };
      this.o.log(`[formularios] ${j.publicados} formulario(s)/QR publicados en el puente${(j.rechazados || []).length ? `, ${j.rechazados.length} rechazados` : ''}.`);
    } catch (e) {
      this.estado.error = e.message;
      this.o.log(`[formularios] no se pudo publicar: ${e.message}`);
    }
  }

  iniciar() {
    if (this.temporizador) return;
    const correr = () => this.vuelta().catch((e) => this.o.log(`[formularios] ${e.message}`));
    this.inicial = setTimeout(correr, 20 * 1000);
    this.temporizador = setInterval(correr, CADA_MS);
    this.temporizador.unref?.();
    this.inicial.unref?.();
  }

  /** Publicar ya (p. ej. justo después de crear o pausar un formulario). */
  ahora() { this.ultimaHuella = null; return this.vuelta(); }

  detener() { clearTimeout(this.inicial); clearInterval(this.temporizador); this.temporizador = null; }
}

module.exports = { FormulariosPuente };
