/**
 * Preload: puente mínimo y explícito entre el CRM (Angular) y el proceso
 * principal. Sin Node en la página; solo estas funciones, y el proceso
 * principal además verifica que la llamada venga del CRM local.
 */
const { contextBridge, ipcRenderer } = require('electron');

// 'local' (PC principal o sola) | 'cliente' (conectada a la PC principal por la red).
let modo = 'local';
try { modo = ipcRenderer.sendSync('app:modo') || 'local'; } catch (_) { /* versión sin modo equipo */ }

// Pantalla local de inicio (file://): elección de modo y emparejamiento.
contextBridge.exposeInMainWorld('allnovaInicio', {
  estado: () => ipcRenderer.invoke('inicio:estado'),
  elegirPrincipal: () => ipcRenderer.invoke('inicio:principal'),
  conectar: (datos) => ipcRenderer.invoke('inicio:conectar', datos),
  reintentar: () => ipcRenderer.invoke('inicio:reintentar'),
  desvincular: () => ipcRenderer.invoke('inicio:desvincular')
});

// Avisos de mensajes nuevos: al tocar la notificación se trae la ventana al frente.
contextBridge.exposeInMainWorld('allnovaVentana', {
  enfocar: () => ipcRenderer.send('app:enfocar')
});

// Trabajo en red: en la PC principal se activa/desactiva; en una PC cliente
// solo informa a qué PC principal está conectada.
contextBridge.exposeInMainWorld('allnovaEquipo', {
  modo,
  estado: () => ipcRenderer.invoke('equipo:estado'),
  activar: (sesion) => ipcRenderer.invoke('equipo:activar', { sesion: sesion || null }),
  desactivar: (sesion) => ipcRenderer.invoke('equipo:desactivar', { sesion: sesion || null }),
  cambiarPrincipal: () => ipcRenderer.invoke('equipo:cambiarPrincipal')
});

// Acceso desde fuera de la oficina y desde el celular (solo en la PC principal).
if (modo !== 'cliente') contextBridge.exposeInMainWorld('allnovaRemoto', {
  estado: () => ipcRenderer.invoke('remoto:estado'),
  activar: (sesion) => ipcRenderer.invoke('remoto:activar', { sesion: sesion || null }),
  desactivar: (sesion) => ipcRenderer.invoke('remoto:desactivar', { sesion: sesion || null }),
  cambiarEnlace: (sesion) => ipcRenderer.invoke('remoto:cambiarEnlace', { sesion: sesion || null }),
  vincular: (sesion) => ipcRenderer.invoke('remoto:vincular', { sesion: sesion || null }),
  anularVinculo: (sesion) => ipcRenderer.invoke('remoto:anularVinculo', { sesion: sesion || null }),
  quitarDispositivo: (id, sesion) => ipcRenderer.invoke('remoto:quitarDispositivo', { id, sesion: sesion || null })
});

// En una PC cliente los respaldos, la licencia y WhatsApp viven en la PC principal.
if (modo !== 'cliente') contextBridge.exposeInMainWorld('allnovaDesktop', {
  version: () => ipcRenderer.invoke('app:version'),
  respaldos: {
    estado: () => ipcRenderer.invoke('respaldos:estado'),
    crear: () => ipcRenderer.invoke('respaldos:crear'),
    abrirCarpeta: () => ipcRenderer.invoke('respaldos:abrirCarpeta'),
    elegirCopia: () => ipcRenderer.invoke('respaldos:elegirCopia'),
    quitarCopia: () => ipcRenderer.invoke('respaldos:quitarCopia'),
    elegirArchivo: () => ipcRenderer.invoke('respaldos:elegirArchivo'),
    previsualizar: (archivo, codigo) => ipcRenderer.invoke('respaldos:previsualizar', { archivo, codigo }),
    restaurar: (archivo, codigo, sesion) => ipcRenderer.invoke('respaldos:restaurar', { archivo, codigo, sesion: sesion || null })
  },
  codigo: {
    ver: (sesion) => ipcRenderer.invoke('codigo:ver', { sesion: sesion || null }),
    confirmarGuardado: () => ipcRenderer.invoke('codigo:confirmar')
  },
  licencia: {
    estado: () => ipcRenderer.invoke('licencia:estado'),
    activar: (clave) => ipcRenderer.invoke('licencia:activar', { clave }),
    desactivar: (sesion) => ipcRenderer.invoke('licencia:desactivar', { sesion: sesion || null }),
    revisar: () => ipcRenderer.invoke('licencia:revisar'),
    // Al terminar el asistente: arranca el CRM con la licencia activada en él.
    aplicar: (email) => ipcRenderer.invoke('licencia:aplicar', { email: email || null }),
    cuentaIniciar: () => ipcRenderer.invoke('licencia:cuentaIniciar'),
    cuentaEstado: (codigo) => ipcRenderer.invoke('licencia:cuentaEstado', { codigo }),
    // «Entrar con mi cuenta AllNovaTech»: código + activar la licencia de la cuenta.
    cuentaPreviaIniciar: () => ipcRenderer.invoke('licencia:cuentaPreviaIniciar'),
    cuentaActivar: (codigo) => ipcRenderer.invoke('licencia:cuentaActivar', { codigo }),
    // pagina: 'inicio' | 'licencias' | 'comprar' (comprar y renovar es en la cuenta web).
    verCuenta: (pagina) => ipcRenderer.invoke('licencia:verCuenta', { pagina: pagina || 'inicio' }),
    soporte: (datos) => ipcRenderer.invoke('licencia:soporte', datos)
  },
  // `sesion`: token de la sesión del CRM. Con varias empresas en la PC, el
  // proceso principal pregunta al backend en qué empresa está quien pulsó
  // «Conectar» y guarda la conexión en ESA empresa.
  meta: {
    conectar: (opciones) => ipcRenderer.invoke('meta:conectar', { mensajes: opciones?.mensajes === true, sesion: opciones?.sesion || null }),
    estado: () => ipcRenderer.invoke('meta:estado'),
    cancelar: () => ipcRenderer.invoke('meta:cancelar')
  },
  whatsapp: {
    estado: (sesion) => ipcRenderer.invoke('whatsapp:estado', { sesion: sesion || null }),
    conectar: (sesion) => ipcRenderer.invoke('whatsapp:conectar', { sesion: sesion || null }),
    conectarDirecto: (token, sesion) => ipcRenderer.invoke('whatsapp:conectarDirecto', { token, sesion: sesion || null }),
    desconectar: (sesion) => ipcRenderer.invoke('whatsapp:desconectar', { sesion: sesion || null })
  },
  acceso: {
    recuperar: (email, codigo, password, idEmpresa) => ipcRenderer.invoke('acceso:recuperar', { email, codigo, password, id_empresa: idEmpresa ?? null }),
    // «Entrar con mi cuenta all-novatech.com»
    cuentaIniciar: () => ipcRenderer.invoke('acceso:cuentaIniciar'),
    cuentaEstado: (codigo) => ipcRenderer.invoke('acceso:cuentaEstado', { codigo })
  }
});
