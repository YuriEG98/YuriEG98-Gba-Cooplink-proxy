// Notificaciones del móvil (Avisos).
//
// En Android el WebView NO tiene la API web Notification, así que la app
// usa el puente nativo (window.AndroidBridge) con permiso
// POST_NOTIFICATIONS y canal propio. En un navegador normal se usa la
// API web si existe. La interfaz dice siempre el estado real:
//   granted       -> activadas
//   denied        -> denegadas (hay que permitirlas en ajustes del móvil)
//   not_requested -> todavía no pedidas
//   unsupported   -> este entorno no puede (solo navegador sin API)

export const NOTIFICATION_STATES = ['granted', 'denied', 'not_requested', 'unsupported'];

export function normalizeNotificationState(value) {
  return NOTIFICATION_STATES.includes(value) ? value : 'unsupported';
}

export function notificationStatusText(state) {
  switch (normalizeNotificationState(state)) {
    case 'granted':
      return 'Notificaciones activadas: te avisaremos en el móvil cuando tu compañero entre en la sala o te mande un mensaje rápido.';
    case 'denied':
      return 'Notificaciones denegadas. Para activarlas, permite las notificaciones de GBA CoopLink en los ajustes del móvil (botón de abajo). El aviso dentro de la app seguirá saliendo.';
    case 'not_requested':
      return 'Notificaciones todavía no pedidas. Pulsa «Activar notificaciones» y acepta el permiso que te pida el móvil.';
    default:
      return 'En este navegador no se pueden mostrar notificaciones del móvil; el aviso dentro de la app seguirá saliendo. En la app de Android sí funcionan.';
  }
}

/**
 * Notificador con puente nativo Android y respaldo web.
 * bridge: window.AndroidBridge (puede ser undefined en navegador).
 * webNotification: constructor Notification del navegador (opcional).
 */
export function createNotifier({ bridge, webNotification, onClick } = {}) {
  const hasBridge = Boolean(bridge
    && typeof bridge.getNotificationState === 'function'
    && typeof bridge.showNotification === 'function');

  function state() {
    if (hasBridge) {
      try { return normalizeNotificationState(bridge.getNotificationState()); }
      catch { return 'unsupported'; }
    }
    if (webNotification) {
      if (webNotification.permission === 'granted') return 'granted';
      if (webNotification.permission === 'denied') return 'denied';
      return 'not_requested';
    }
    return 'unsupported';
  }

  // Pide el permiso. En Android la respuesta llega por el callback
  // window.__gbaNotificationState(estado) que llama el código nativo;
  // aquí se devuelve el estado tras pedirlo (puede seguir not_requested
  // hasta que el usuario responda al diálogo del sistema).
  async function request() {
    if (hasBridge) {
      try { bridge.requestNotifications(); } catch { /* puente caído */ }
      return state();
    }
    if (webNotification && typeof webNotification.requestPermission === 'function') {
      await webNotification.requestPermission().catch(() => 'denied');
      return state();
    }
    return 'unsupported';
  }

  // Muestra una notificación del sistema. Devuelve true si se mostró.
  function show(title, body) {
    if (state() !== 'granted') return false;
    if (hasBridge) {
      try { return bridge.showNotification(String(title), String(body)) !== false; }
      catch { return false; }
    }
    try {
      // eslint-disable-next-line new-cap
      const notification = new webNotification(String(title), { body: String(body) });
      // Tocar el aviso lleva a la sala/Jugar (sello 1321), no solo
      // enfoca la pestaña donde estuviera.
      notification.onclick = () => {
        try { globalThis.focus?.(); } catch { /* nada */ }
        try { onClick?.(); } catch { /* nada */ }
        try { notification.close?.(); } catch { /* nada */ }
      };
      return true;
    } catch { return false; }
  }

  function openSettings() {
    if (hasBridge && typeof bridge.openNotificationSettings === 'function') {
      try { bridge.openNotificationSettings(); return true; } catch { return false; }
    }
    return false;
  }

  // Servicio en primer plano opcional: mantiene la app viva en segundo
  // plano para recibir avisos con la pantalla apagada o la app minimizada.
  function setKeepAlive(enabled) {
    if (hasBridge && typeof bridge.setKeepAlive === 'function') {
      // Honesto si el servicio no arranca: el puente devuelve false
      // y eso NO es «activado» (antes se decía activado igual).
      try { return bridge.setKeepAlive(Boolean(enabled)) !== false; } catch { return false; }
    }
    return false;
  }

  function keepAlive() {
    if (hasBridge && typeof bridge.getKeepAlive === 'function') {
      try { return Boolean(bridge.getKeepAlive()); } catch { return false; }
    }
    return false;
  }

  return { state, request, show, openSettings, setKeepAlive, keepAlive, native: hasBridge };
}
