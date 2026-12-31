// GBA CoopLink (Android): script inyectado por la app nativa en el <head>
// de index.html al servir los assets locales. NO forma parte de public/ y
// no modifica la parte web; solo le ofrece el contrato que ya espera:
//
//   window.GBA_COOPLINK_SERVER  -> URL del servidor configurada en la app
//                                  (la lee resolveServerBase() de
//                                  public/link-client.mjs).
//   window.GBA_COOPLINK_ANDROID -> true dentro de la APK.
//   window.AndroidBridge        -> puente nativo (ver android/README.md).
//
// Además:
//  - fetch() a /api/ se enruta por el puente nativo. Así funciona aunque el
//    servidor sea http:// en red local (sin CORS y sin bloqueo de contenido
//    mixto desde el origen https local). Sin servidor configurado devuelve
//    un 503 con el motivo en español, para que la web lo enseñe en vez de
//    fallar en silencio.
//  - El campo «servidor» de la web (localStorage gba-cooplink-server) y el
//    ajuste nativo «Servidor» se mantienen sincronizados.
//  - En la APK no se usa service worker (los assets ya van dentro); se
//    evita que una caché vieja sirva una versión anterior tras actualizar.
//  - Descargas blob: (partida .sav) se guardan vía puente nativo.
//  - Si la Gamepad API entrega el mando a la web, se apaga el reenvío
//    nativo de botones para evitar dobles pulsaciones.
(function () {
  'use strict';
  var NATIVE_SERVER = __GBA_SERVER_URL_JSON__;
  var STORAGE_KEY = 'gba-cooplink-server';
  // Las dos rutas conocidas al mismo servidor (principal y
  // alternativa gba-cooplink2): la web elige cuál responde y el
  // puente nativo debe llamar a ESA, no siempre a la guardada.
  var KNOWN_SERVERS = [
    'https://yurieg98-gba-cooplink-proxy-1.onrender.com',
    'https://gba-cooplink.yuriesgil98.workers.dev',
    'https://yurieg98-gba-cooplink-proxy.onrender.com',
    'https://gba-cooplink-yuri.pages.dev',
    'https://gba-cooplink2.yuriesgil98.workers.dev'
  ];

  window.GBA_COOPLINK_ANDROID = true;
  window.GBA_COOPLINK_SERVER = NATIVE_SERVER || '';
  window.GBA_COOPLINK_NATIVE_GAMEPAD = true;

  function bridge() {
    return window.AndroidBridge || null;
  }

  function storedServer() {
    try {
      return (window.localStorage.getItem(STORAGE_KEY) || '').replace(/\/+$/, '');
    } catch (e) {
      return '';
    }
  }

  // El ajuste nativo manda al arrancar: se refleja en localStorage para que
  // el campo de la web enseñe el mismo valor.
  try {
    if (NATIVE_SERVER) window.localStorage.setItem(STORAGE_KEY, NATIVE_SERVER);
  } catch (e) { /* sin localStorage */ }

  // Cambios desde el campo web -> ajuste nativo (y viceversa al recargar).
  try {
    var proto = window.Storage && window.Storage.prototype;
    if (proto && !proto.__gbaCoopLinkWrapped) {
      var origSet = proto.setItem;
      var origRemove = proto.removeItem;
      proto.setItem = function (key, value) {
        var result = origSet.apply(this, arguments);
        if (key === STORAGE_KEY && bridge() && bridge().setServerUrl) {
          bridge().setServerUrl(String(value || '').replace(/\/+$/, ''));
        }
        return result;
      };
      proto.removeItem = function (key) {
        var result = origRemove.apply(this, arguments);
        if (key === STORAGE_KEY && bridge() && bridge().setServerUrl) {
          bridge().setServerUrl('');
        }
        return result;
      };
      proto.__gbaCoopLinkWrapped = true;
    }
  } catch (e) { /* sincronización opcional */ }

  function effectiveServer() {
    return storedServer() || NATIVE_SERVER || '';
  }

  // --- fetch /api/ por puente nativo -------------------------------------
  var originalFetch = window.fetch ? window.fetch.bind(window) : null;
  var pending = {};
  var nextId = 1;

  window.__gbaApiResolve = function (id, status, bodyText) {
    var entry = pending[id];
    if (!entry) return;
    delete pending[id];
    try {
      entry.resolve(new Response(bodyText, {
        status: status,
        headers: { 'content-type': 'application/json; charset=utf-8' }
      }));
    } catch (e) {
      entry.reject(e);
    }
  };

  function jsonError(status, message) {
    // network:true = no se pudo contactar; la web mantiene la sesión
    // guardada y reintenta sola, nunca la cierra por esto.
    return Promise.resolve(new Response(JSON.stringify({ error: message, network: true }), {
      status: status,
      headers: { 'content-type': 'application/json; charset=utf-8' }
    }));
  }

  if (originalFetch) {
    window.fetch = function (input, options) {
      options = options || {};
      var rawUrl = typeof input === 'string' ? input : (input && input.url) || '';
      var url;
      try {
        url = new URL(rawUrl, window.location.href);
      } catch (e) {
        return originalFetch(input, options);
      }
      var isApi = url.pathname.indexOf('/api/') === 0;
      var server = effectiveServer();
      var knownOrigin = KNOWN_SERVERS.indexOf(url.origin) >= 0 ? url.origin : '';
      var isOurApi = isApi && (
        url.origin === window.location.origin ||
        Boolean(knownOrigin) ||
        (server && rawUrl.indexOf(server + '/api/') === 0) ||
        (NATIVE_SERVER && rawUrl.indexOf(NATIVE_SERVER + '/api/') === 0)
      );
      // Si la web pidió una ruta conocida concreta (principal o
      // alternativa), esa manda sobre la guardada.
      if (knownOrigin) server = knownOrigin;
      // Si la web llamó en relativo y el servidor guardado es uno
      // conocido, también cuenta como conocido (antes esas llamadas
      // iban solo por la vía nativa que a Yuri le falla).
      var knownServer = KNOWN_SERVERS.indexOf(server) >= 0;
      if (!isOurApi) return originalFetch(input, options);

      if (!server) {
        return jsonError(503,
          'Sin servidor configurado. Toca «Servidor» arriba en la app y escribe ' +
          'la dirección del servidor de GBA CoopLink (ejemplo: ' +
          'http://192.168.1.50:4173). Sin servidor no hay cuentas ni salas.');
      }
      if (!bridge() || !bridge().apiRequest) {
        return originalFetch(input, options);
      }
      var body = options.body;
      if (body !== undefined && body !== null && typeof body !== 'string') {
        return originalFetch(input, options); // cuerpos no-JSON: vía normal
      }
      var headers = {};
      var rawHeaders = options.headers || {};
      if (typeof Headers !== 'undefined' && rawHeaders instanceof Headers) {
        rawHeaders.forEach(function (value, key) { headers[key] = value; });
      } else {
        for (var key in rawHeaders) {
          if (Object.prototype.hasOwnProperty.call(rawHeaders, key)) {
            headers[key] = rawHeaders[key];
          }
        }
      }
      var method = String(options.method || 'GET').toUpperCase();
      var path = url.pathname + url.search;
      function nativeRequest() {
        var id = nextId++;
        return new Promise(function (resolve, reject) {
          // Timeout propio: si el puente nativo no responde nunca,
          // la promesa no se queda colgada para siempre.
          var timer = typeof window.setTimeout === 'function'
            ? window.setTimeout(function () {
              delete pending[id];
              reject(new Error('vía nativa: timeout'));
            }, 20000) : null;
          pending[id] = {
            resolve: function (v) { if (timer) window.clearTimeout(timer); resolve(v); },
            reject: function (e) { if (timer) window.clearTimeout(timer); reject(e); }
          };
          // Si la web abandona por su tope, no esperar al timeout
          // nativo de 20 s: la petición nativa termina sola detrás.
          if (options.signal && options.signal.addEventListener) {
            options.signal.addEventListener('abort', function () {
              if (pending[id]) { delete pending[id]; reject(new Error('vía nativa: abortada')); }
            }, { once: true });
          }
          try {
            bridge().apiRequest(id, method, server, path,
              JSON.stringify(headers), body || '');
          } catch (e) {
            delete pending[id];
            reject(e);
          }
        });
      }
      // Doble vía para TODO el tráfico (Yuri, 2026-12-19: con
      // 1925 el inicio de sesión sí iba pero lo demás no). Antes la
      // doble vía solo cubría GET, login y presencia; crear/unirse a
      // sala, ajustes, nube, borrar, etc. iban solo por el puente
      // nativo TCP clásico, que es la vía que muere en su red.
      // Ahora: la vía que gana una carrera queda guardada como
      // preferida; las peticiones duplicables corren en carrera y
      // actualizan la preferida, y las delicadas (crear sala o
      // cuenta, recuperar, cambiar contraseña...) van PRIMERO por
      // la preferida —la que ya demostró responder, p. ej. en el
      // login— y solo si esa no conecta caen a la otra, sin
      // duplicar la petición en paralelo.
      var WAY_KEY = 'gba-cooplink-way';
      function preferredWay() {
        try { return window.localStorage.getItem(WAY_KEY) || ''; } catch (e) { return ''; }
      }
      function rememberWay(way) {
        try { window.localStorage.setItem(WAY_KEY, way); } catch (e) { /* sin storage */ }
      }
      function isNetworkFailure(response) {
        return response && (response.status === 502
          || response.status === 503 || response.status === 504);
      }
      function webviewRequest() {
        return originalFetch(server + path, {
          method: method,
          headers: headers,
          body: (method === 'GET' || method === 'HEAD') ? undefined : (body || undefined),
          cache: 'no-store',
          credentials: 'omit',
          // El tope de la web (fetchWithTimeout) aborta de verdad esta
          // vía; sin pasar la señal la petición quedaba colgada.
          signal: options.signal || undefined
        }).then(function (response) {
          if (isNetworkFailure(response)) throw new Error('vía WebView: HTTP ' + response.status);
          return response;
        }, function (error) {
          throw new Error('vía WebView: ' + (error && error.message ? error.message : error));
        });
      }
      function nativeWay() {
        return nativeRequest().then(function (response) {
          if (!isNetworkFailure(response)) return response;
          return response.clone().json().then(function (data) {
            throw new Error('vía nativa: ' + (data.detail || data.error || ('HTTP ' + response.status)));
          }, function () {
            throw new Error('vía nativa: HTTP ' + response.status);
          });
        });
      }
      function noConnection(failures) {
        return new Response(JSON.stringify({
          error: 'Sin conexión con el servidor.',
          network: true,
          detail: failures.join(' · ')
        }), {
          status: 502,
          headers: { 'content-type': 'application/json; charset=utf-8' }
        });
      }
      // Login NO duplicable: correrlo por las dos vías creaba dos
      // sesiones y contaba doble en el límite de intentos.
      var duplicable = method === 'GET' || method === 'HEAD'
        || path.indexOf('/presence') >= 0;
      var signal = options.signal || null;
      function abortError() {
        if (signal && signal.reason) return signal.reason;
        var error = new Error('petición abortada');
        error.name = 'AbortError';
        return error;
      }
      // No duplicable ya abortada por la app: rechazar sin llamar
      // al puente ni a la vía WebView (ejecutarla crearía la
      // sesión/sala que la app ya abandonó).
      if (!duplicable && signal && signal.aborted) {
        return Promise.reject(abortError());
      }
      if (!knownServer) return nativeRequest();
      // Rutas que NO se pueden repetir si la primera vía pudo llegar
      // (auditoría 1057): recuperar rota el código y la contraseña,
      // registrar/crear sala duplicaría, change-code invalidaría el
      // código que el compañero ya tiene. La segunda vía solo corre
      // si el error prueba que la petición nunca salió (DNS caído,
      // conexión rechazada, sin ruta, TLS antes de enviar). Un
      // timeout o un «Failed to fetch» no prueban nada: pudo llegar.
      var sensitive = method === 'POST' && (
        url.pathname === '/api/recover'
        || url.pathname === '/api/register'
        || url.pathname === '/api/rooms'
        || /^\/api\/rooms\/[A-Z0-9]{6}\/change-code$/.test(url.pathname));
      function provablyNotSent(error) {
        var text = String(error && error.message ? error.message : error);
        return /ConnectException|UnknownHost|NoRouteToHost|SSLHandshake|ERR_NAME_NOT_RESOLVED|ERR_NAME_RESOLUTION_FAILED|ERR_CONNECTION_REFUSED|ERR_ADDRESS_UNREACHABLE|ERR_INTERNET_DISCONNECTED|ERR_TUNNEL_CONNECTION_FAILED|ERR_PROXY_CONNECTION_FAILED/.test(text);
      }
      if (!duplicable) {
        var first = preferredWay() === 'webview' ? webviewRequest : nativeWay;
        var second = first === webviewRequest ? nativeWay : webviewRequest;
        var firstName = first === webviewRequest ? 'webview' : 'native';
        var secondName = first === webviewRequest ? 'native' : 'webview';
        return first().then(function (response) {
          rememberWay(firstName);
          return response;
        }, function (firstError) {
          // Si la primera vía falló porque la app abortó (su tope),
          // NO probar la segunda: la petición delicada ya pudo
          // llegar al servidor y repetirla la duplicaría.
          if (signal && signal.aborted) throw abortError();
          if (sensitive && !provablyNotSent(firstError)) {
            return noConnection([
              String(firstError && firstError.message ? firstError.message : firstError),
              'no se repite por la otra vía: pudo haber llegado'
            ]);
          }
          return second().then(function (response) {
            rememberWay(secondName);
            return response;
          }, function (secondError) {
            return noConnection([
              String(firstError && firstError.message ? firstError.message : firstError),
              String(secondError && secondError.message ? secondError.message : secondError)
            ]);
          });
        });
      }
      var ways = [
        { name: 'webview', promise: webviewRequest() },
        { name: 'native', promise: nativeWay() }
      ];
      return new Promise(function (resolve) {
        var failures = [];
        var pendingWays = ways.length;
        var settled = false;
        ways.forEach(function (way) {
          way.promise.then(function (response) {
            if (settled) return;
            settled = true;
            rememberWay(way.name);
            resolve(response);
          }, function (error) {
            failures.push(String(error && error.message ? error.message : error));
            pendingWays -= 1;
            if (!pendingWays && !settled) {
              settled = true;
              resolve(noConnection(failures));
            }
          });
        });
      });
    };
  }

  // --- sin service worker dentro de la APK --------------------------------
  try {
    if (navigator.serviceWorker) {
      if (navigator.serviceWorker.getRegistrations) {
        navigator.serviceWorker.getRegistrations().then(function (regs) {
          regs.forEach(function (reg) { reg.unregister(); });
        }).catch(function () {});
      }
      navigator.serviceWorker.register = function () {
        return Promise.reject(new Error('Service worker desactivado en la APK'));
      };
    }
    if (window.caches && caches.keys) {
      caches.keys().then(function (keys) {
        keys.forEach(function (key) { caches.delete(key); });
      }).catch(function () {});
    }
  } catch (e) { /* opcional */ }

  // --- descargas blob: (partida .sav) --------------------------------------
  // La web crea un <a download> suelto y le hace click(); en un WebView eso
  // no descarga nada, así que se intercepta el click y se guarda vía puente.
  function downloadError(name) {
    // Error honesto: nunca decir «guardado» si no se guardó. La web
    // ya anunció la descarga al pulsar, así que este aviso corrige.
    var text = 'No se pudo guardar la descarga: ' + name + '. Inténtalo otra vez.';
    try {
      window.dispatchEvent(typeof CustomEvent === 'function'
        ? new CustomEvent('gba-download-error', { detail: { name: name, text: text } })
        : { type: 'gba-download-error', detail: { name: name, text: text } });
    } catch (e) { /* sigue el aviso visible */ }
    // En pantalla completa NO sale ningún div sobre el juego (P3
    // 1234): el evento de arriba ya lo encola como aviso de la app y
    // se enseña al salir. El div solo es respaldo fuera de inmersivo.
    var immersive = document.body
      && document.body.classList.contains('immersive');
    var exitButton = document.getElementById('exitFullscreenButton');
    if (immersive || (exitButton && !exitButton.hidden)
        || document.fullscreenElement) return;
    try {
      var el = document.createElement('div');
      el.textContent = text;
      el.setAttribute('role', 'alert');
      el.style.cssText = 'position:fixed;top:8px;left:50%;transform:translateX(-50%);'
        + 'z-index:9999;background:#2a1218;color:#fff;border:1px solid #c13b52;'
        + 'border-radius:999px;padding:6px 12px;font:600 13px sans-serif;max-width:92vw;';
      document.body.appendChild(el);
      setTimeout(function () { el.remove(); }, 5000);
    } catch (e) { /* sin DOM: queda el evento */ }
  }
  function saveBlobDownload(anchor) {
    var name = anchor.getAttribute('download') || 'partida.sav';
    originalFetch(anchor.href).then(function (res) {
      if (!res.ok) throw new Error('descarga no disponible');
      return res.arrayBuffer();
    })
      .then(function (buffer) {
        var bytes = new Uint8Array(buffer);
        var binary = '';
        var chunk = 0x8000;
        for (var i = 0; i < bytes.length; i += chunk) {
          binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
        }
        bridge().saveDownload(name, btoa(binary));
      }).catch(function () { downloadError(name); });
  }
  try {
    var origAnchorClick = window.HTMLAnchorElement.prototype.click;
    window.HTMLAnchorElement.prototype.click = function () {
      if (this.href && this.href.indexOf('blob:') === 0 &&
          this.getAttribute('download') !== null &&
          bridge() && bridge().saveDownload && originalFetch) {
        saveBlobDownload(this);
        return;
      }
      return origAnchorClick.apply(this, arguments);
    };
  } catch (e) { /* opcional */ }
  document.addEventListener('click', function (event) {
    var anchor = event.target && event.target.closest
      ? event.target.closest('a[download]') : null;
    if (!anchor || !anchor.href || anchor.href.indexOf('blob:') !== 0) return;
    if (!bridge() || !bridge().saveDownload || !originalFetch) return;
    event.preventDefault();
    saveBlobDownload(anchor);
  }, true);

  // --- mando: la Gamepad API manda si el WebView la entrega ---------------
  window.__gbaNativeGamepadConnected = false;
  window.__gbaNativeGamepadName = '';
  window.__gbaNativeGamepadInfo = null;
  // info (opcional): {name, vendorId, productId, sources} de Android,
  // para que la web detecte el modo del mando (X tipo Xbox, etc.).
  window.__gbaNativeGamepad = function (connected, name, info) {
    window.__gbaNativeGamepadConnected = !!connected;
    window.__gbaNativeGamepadName = connected ? (name || (info && info.name) || '') : '';
    window.__gbaNativeGamepadInfo = connected ? (info || null) : null;
    var detail = { connected: !!connected, name: window.__gbaNativeGamepadName, info: window.__gbaNativeGamepadInfo };
    window.dispatchEvent(typeof CustomEvent === 'function'
      ? new CustomEvent('gba-native-gamepad', { detail: detail })
      : { type: 'gba-native-gamepad', detail: detail });
  };
  // Botón físico nativo con índice estándar (A=0, B=1, X=2, Y=3,
  // L1=4, R1=5, L2=6, R2=7, Select=8, Start=9, cruceta 12-15): la web
  // lo pasa por el mapa guardado y el remapeo lo escucha igual que la
  // Gamepad API. Antes llegaba ya traducido a acción fija y el
  // remapeo nunca lo veía.
  window.__gbaPadButton = function (index, down) {
    // Solo pulsar marca conectado (menor 1156): un release viejo tras
    // desconectar resucitaba el mando y ocultaba los táctiles. Y solo
    // si se conoce qué mando es (sello 1321): tras desconectar, el
    // nombre/info se vacían y un botón tardío resucitaba un mando
    // genérico «USB/Bluetooth» que ocultaba los táctiles sin mando.
    // Quien anuncia la conexión de verdad es Android
    // (notifyNativeGamepad), con nombre.
    if (down && !window.__gbaNativeGamepadConnected
        && (window.__gbaNativeGamepadName
          || (window.__gbaNativeGamepadInfo && window.__gbaNativeGamepadInfo.name))) {
      window.__gbaNativeGamepad(true, window.__gbaNativeGamepadName, window.__gbaNativeGamepadInfo);
    }
    var detail = { index: index, down: !!down };
    window.dispatchEvent(typeof CustomEvent === 'function'
      ? new CustomEvent('gba-native-button', { detail: detail })
      : { type: 'gba-native-button', detail: detail });
  };
  window.__gbaPadKey = function (code, key, down) {
    // Las flechas del stick/hat NO van como KeyboardEvent fijo: eso
    // ignoraba el remapeo de direcciones. Entran por el canal que ya
    // existe (__gbaPadButton, índices de cruceta 12-15) y la web las
    // pasa por el mapa guardado igual que la cruceta física. La vía
    // nativa ya manda el eje así; esto cubre cualquier flecha que
    // llegue por __gbaPadKey.
    var directionIndex = { ArrowUp: 12, ArrowDown: 13, ArrowLeft: 14, ArrowRight: 15 }[code];
    if (directionIndex !== undefined) {
      window.__gbaPadButton(directionIndex, down);
      return;
    }
    if (down && !window.__gbaNativeGamepadConnected
        && (window.__gbaNativeGamepadName
          || (window.__gbaNativeGamepadInfo && window.__gbaNativeGamepadInfo.name))) {
      window.__gbaNativeGamepad(true, window.__gbaNativeGamepadName, window.__gbaNativeGamepadInfo);
    }
    if (code === 'TurboToggle') {
      if (down) window.dispatchEvent(typeof CustomEvent === 'function'
        ? new CustomEvent('gba-turbo-toggle') : { type: 'gba-turbo-toggle' });
      return;
    }
    var ev = new KeyboardEvent(down ? 'keydown' : 'keyup', {
      code: code, key: key, bubbles: true
    });
    ev.__gbaSource = 'native-axis'; // ejes aparte de botones: soltar cruceta no apaga el stick
    window.dispatchEvent(ev); // la marca pressed va por fuentes en app.js
  };
  // Lo que no es un mando de verdad (uinput-fpc = sensor de huella,
  // sensores, teclados virtuales) no cuenta: si contara, apagaría el
  // reenvío nativo y el EasySMX real dejaría de mandar botones.
  function isRealPad(pad) {
    // Mismo criterio que la web (isRealGamepad, sello 1119): un
    // dispositivo falso (teclado/ratón/sensor genérico) no apaga la
    // vía nativa del mando de verdad.
    if (!pad || !pad.connected) return false;
    var name = String(pad.id || pad.name || '').trim();
    if (!name) return false;
    if (/uinput|fingerprint|\bfpc\b|huella|sensor|virtual\s*(keyboard|device|teclado|dispositivo)|teclado\s*virtual|touchscreen|touch\s*screen|pantalla\s*t[aá]ctil|stylus|accelerometer|aceler[oó]metro|gyroscope|giroscopio|magnetometer|proximity|proximidad|light\s*sensor|gravity|gravedad|rotation\s*vector|step\s*counter|heart\s*rate|generic\s*keyboard/i.test(name)) return false;
    var known = /easysmx|easy ?smx|xbox|xinput|dualsense|dualshock|playstation|nintendo|pro controller|gamepad|controller|joystick|8bitdo|gamesir|razer|nacon|hori|thrustmaster|logitech|mando/i.test(name);
    if (/keyboard|teclado/i.test(name) && !known) return false;
    if (/mouse|rat[oó]n/i.test(name) && !known) return false;
    if (pad.buttons && pad.buttons.length < 8) return false;
    if (known) return true;
    if (/\b(045e|054c|057e)[:\- ]/i.test(name)) return true;
    return !!(pad.buttons && pad.buttons.length >= 8);
  }
  // Reenvío nativo por dispositivo (sello 1321): apagarlo entero al
  // conectar cualquier mando por Gamepad API dejaba muerto un
  // SEGUNDO mando distinto que solo llega por la vía nativa. Si el
  // mando de la API se puede identificar por fabricante/producto
  // (formato Chrome «Vendor: 045e Product: 028e» o «045e-028e-…»),
  // solo se excluye ESE dispositivo nativo; los demás siguen
  // reenviando. Sin identificación segura, se apaga entero como
  // antes: nunca doble pulsación del mismo mando.
  function padVendorProduct(pad) {
    var id = String((pad && (pad.id || pad.name)) || '');
    var m = id.match(/vendor[:\s]*([0-9a-f]{4})[^0-9a-f]+product[:\s]*([0-9a-f]{4})/i)
      || id.match(/\b([0-9a-f]{4})[:\- ]([0-9a-f]{4})\b/i);
    return m ? (parseInt(m[1], 16) + ':' + parseInt(m[2], 16)) : null;
  }
  function syncNativeForwarding() {
    if (!bridge() || !bridge().setNativeGamepadForwarding) return;
    var pads = navigator.getGamepads ? navigator.getGamepads() : [];
    // Conteo por fabricante:producto (sello 1350): si hay UN mando
    // de un tipo en la API y DOS nativos idénticos, solo se excluye
    // uno nativo y el segundo sigue reenviando. Sin serie en la
    // Gamepad API no se puede saber cuál es cuál; el nativo excluye
    // los primeros N en orden determinista.
    var counts = {};
    var unidentified = false;
    for (var i = 0; i < pads.length; i++) {
      if (!isRealPad(pads[i])) continue;
      var key = padVendorProduct(pads[i]);
      if (key) counts[key] = (counts[key] || 0) + 1;
      else unidentified = true;
    }
    var keys = Object.keys(counts).map(function (key) {
      return key + ':' + counts[key];
    });
    if (unidentified || !bridge().setNativeGamepadForwardingExcluded) {
      if (keys.length || unidentified) {
        bridge().setNativeGamepadForwarding(false);
      } else {
        bridge().setNativeGamepadForwarding(true);
      }
      return;
    }
    bridge().setNativeGamepadForwardingExcluded(keys.join(','));
    bridge().setNativeGamepadForwarding(true);
  }
  window.addEventListener('gamepadconnected', function (event) {
    if (!isRealPad(event.gamepad)) return;
    syncNativeForwarding();
  });
  window.addEventListener('gamepaddisconnected', function () {
    syncNativeForwarding();
  });
})();
