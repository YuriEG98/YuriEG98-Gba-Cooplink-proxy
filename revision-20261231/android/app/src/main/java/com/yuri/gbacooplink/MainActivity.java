package com.yuri.gbacooplink;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.ComponentName;
import android.content.Context;
import android.content.IntentFilter;
import android.content.ContentValues;
import android.content.pm.PackageManager;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.provider.Settings;
import android.text.InputType;
import android.util.Base64;
import android.view.Gravity;
import android.hardware.input.InputManager;
import android.view.InputDevice;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.View;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.PermissionRequest;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * GBA CoopLink para Android: WebView a pantalla completa con los assets web
 * de public/ empaquetados dentro del APK (assets/www, copiados al compilar).
 *
 * La parte local abre sin servidor: los assets se sirven desde un origen
 * https virtual (https://gba-cooplink.local/) interceptando las peticiones.
 * Ese origen https es importante: da contexto seguro para IndexedDB, OPFS,
 * crypto.subtle (huella SHA-256 del juego) y almacenamiento DOM.
 *
 * Cuentas/salas/link viven en el servidor (server.mjs): la URL se configura
 * con el botón «Servidor» y se guarda en SharedPreferences. Se inyecta a la
 * web como window.GBA_COOPLINK_SERVER (contrato de public/link-client.mjs)
 * y las llamadas fetch a /api/ pasan por el puente nativo (sin CORS y sin
 * bloqueo de contenido mixto si el servidor local es http://). El WebSocket
 * del link va directo del WebView al servidor (ws:// o wss:// según la URL).
 *
 * Mandos: no se bloquea ningún evento de gamepad. Los botones/ejes llegan
 * al WebView (Gamepad API en public/gamepad.mjs) y, como respaldo por si el
 * WebView no entrega Gamepad API, también se traducen a eventos de teclado
 * con los códigos que usa la web. Si la web detecta el mando por Gamepad
 * API, apaga el respaldo para evitar dobles pulsaciones. Ver GamepadMapping.
 */
public class MainActivity extends Activity {

    private static final String ORIGIN_HOST = "gba-cooplink.local";
    private static final String START_URL = "https://" + ORIGIN_HOST + "/";
    private static final String PREFS = "gba-cooplink";
    private static final String PREF_SERVER_URL = "server_url";
    // Servidor público por defecto: permanente de Cloudflare (ver
    // cloudflare/README.md), igual que DEFAULT_SERVER_BASE en
    // public/session.mjs. El túnel tunnl.gg es solo respaldo local y su
    // URL efímera no debe quedar como servidor por defecto; el ajuste
    // «Servidor» permite cambiarla sin recompilar.
    private static final String DEFAULT_SERVER_URL = "https://gba-cooplink.yuriesgil98.workers.dev";
    private static final int REQUEST_FILE_CHOOSER = 1001;
    private static final int REQUEST_NOTIFICATIONS = 1002;
    private static final String NOTIFY_CHANNEL_ID = "avisos";
    private static final String PREF_NOTIFY_REQUESTED = "notify_requested";
    private static final String PREF_KEEP_ALIVE = "keep_alive";
    // Respaldo de la sesión (token + usuario) en preferencias privadas:
    // si el WebView pierde su localStorage al actualizar, la web lo
    // restaura y la sesión no aparece cerrada (Yuri, 2026-12-19).
    private static final String PREF_SESSION_BACKUP = "session_backup";

    private WebView webView;
    // Pantalla completa del juego: ningún Toast encima (sello 1119).
    // La web avisa con setImmersive; los Toast que lleguen en
    // inmersivo (p. ej. una descarga async) se encolan y salen al
    // salir de pantalla completa.
    // Solo se lee/escribe en el hilo UI (V7 1156): el puente JS llama
    // desde otro hilo y leerlo ahí era una carrera (aviso encima del
    // juego o encolado ya fuera de pantalla completa).
    // Puerta inmersivo + colas (NoticeQueueGate, lógica pura
    // probada en JVM): solo encola con la app delante; al pasar a
    // segundo plano la cola se vacía (sello 1250) en vez de quedarse
    // sin salir nunca, justo cuando debe avisar fuera de la app.
    private final NoticeQueueGate noticeGate = new NoticeQueueGate();
    private boolean pendingOpenFromNotification = false;
    private volatile boolean noticeFlushActive = false;
    private boolean noticeFlushAgainRequested = false;
    private java.util.List<NoticeQueueGate.Notice> flushingNotices = null;
    private int flushingIndex = 0;
    // Listener de dispositivos guardado para desregistrarlo en
    // onDestroy (sello 1350): el anónimo nunca se desregistraba y
    // podía llamar a un WebView ya destruido.
    private InputManager inputManager;
    private InputManager.InputDeviceListener inputDeviceListener;
    private volatile boolean destroyed = false;
    private boolean immersiveGate() { return noticeGate.gate(); }
    private final Handler uiHandler = new Handler(Looper.getMainLooper());
    private int nextNotificationId = 3000;
    private void showToast(String text, int duration) {
        runOnUiThread(() -> {
            if (destroyed) return;
            if (noticeGate.offerToast(text)) return;
            Toast.makeText(this, text, duration).show();
        });
    }
    private TextView loadingView;
    private ValueCallback<Uri[]> fileChooserCallback;
    private final ExecutorService ioExecutor = Executors.newCachedThreadPool();

    // Respaldo de mando: activo hasta que la web confirme Gamepad API.
    private volatile boolean nativeGamepadForwarding = true;
    // Dispositivos nativos excluidos del reenvío por estar ya en la
    // Gamepad API (sello 1321), POR CONTEO (sello 1350): clave
    // fabricante:producto -> cuántos de ese tipo hay en la API.
    // Solo se excluyen los primeros N nativos de ese tipo (orden
    // determinista por descriptor/id): un segundo mando idéntico
    // solo-nativo sigue reenviando. La Gamepad API no da número de
    // serie, así que si el de la API no es el primero nativo
    // ordenado puede excluirse el equivocado; es la solución segura
    // sin duplicar inputs en el caso normal. Mapa inmutable en
    // referencia volatile: asignar entero, sin clear/addAll que
    // dejaba una ventana con el conjunto vacío duplicando inputs.
    private volatile java.util.Map<String, Integer> nativeForwardingExcluded =
            java.util.Collections.emptyMap();
    // Referencias POR DISPOSITIVO (P12 1234): cada mando lleva su
    // cuenta de botones y sus conjuntos de eje. Antes había un mando
    // «activo» global y cuentas compartidas: un segundo mando robaba
    // el activo al pulsar y su centro/suelta liberaba lo que el
    // primero seguía manteniendo. Ahora a la web solo llega la unión:
    // pulsado si algún mando lo mantiene, suelto cuando ninguno.
    private final Map<Integer, Map<Integer, Integer>> padButtonRefCountByDevice =
            new HashMap<>();
    private final Map<Integer, Set<Integer>> axisDirectionByDevice = new HashMap<>();
    private final Map<Integer, Set<Integer>> axisButtonsByDevice = new HashMap<>();
    private SharedPreferences prefs() {
        return getSharedPreferences(PREFS, MODE_PRIVATE);
    }

    private String serverUrl() {
        String value = prefs().getString(PREF_SERVER_URL, DEFAULT_SERVER_URL);
        return value == null ? "" : value.trim();
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        // Si el mando se apaga/desconecta con un botón mantenido no
        // llega ACTION_UP: soltar todo para que nada quede pegado.
        inputManager = (InputManager) getSystemService(INPUT_SERVICE);
        if (inputManager != null) {
            inputDeviceListener = new InputManager.InputDeviceListener() {
                @Override public void onInputDeviceAdded(int deviceId) {
                    if (!destroyed) notifyNativeGamepad();
                }
                @Override public void onInputDeviceRemoved(int deviceId) {
                    if (destroyed) return;
                    // Solo se sueltan las referencias DE ESE
                    // dispositivo (P12 1234): retirar otro no toca lo
                    // que un mando puesto sigue manteniendo.
                    releasePadDevice(deviceId);
                    notifyNativeGamepad();
                }
                @Override public void onInputDeviceChanged(int deviceId) {
                    if (!destroyed) notifyNativeGamepad();
                }
            };
            inputManager.registerInputDeviceListener(inputDeviceListener, null);
        }
        try {
            IntentFilter keepAliveFilter =
                    new IntentFilter(KeepAliveService.ACTION_STATE_CHANGED);
            if (Build.VERSION.SDK_INT >= 33) {
                registerReceiver(keepAliveReceiver, keepAliveFilter,
                        Context.RECEIVER_NOT_EXPORTED);
            } else {
                registerReceiver(keepAliveReceiver, keepAliveFilter);
            }
        } catch (Exception ignored) { /* onResume reconcilia igual */ }
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        // APK distribuida: sin inspección del WebView por USB
        // (chrome://inspect podría leer la sesión guardada).
        WebView.setWebContentsDebuggingEnabled(false);

        // Sin cabecera nativa (petición de Yuri): la WebView ocupa toda la
        // pantalla siempre, en inmersivo permanente. El servidor se cambia
        // desde Configuración dentro de la app.
        android.widget.FrameLayout root = new android.widget.FrameLayout(this);
        root.setBackgroundColor(Color.parseColor("#0b0b0d"));

        webView = new WebView(this);
        webView.setLayoutParams(new android.widget.FrameLayout.LayoutParams(
                android.widget.FrameLayout.LayoutParams.MATCH_PARENT,
                android.widget.FrameLayout.LayoutParams.MATCH_PARENT));
        webView.setBackgroundColor(Color.parseColor("#0b0b0d"));
        // El WebView es el único elemento enfocable: así el mando (cruceta,
        // botones, sticks) no pierde el foco hacia botones nativos.
        webView.setFocusable(true);
        webView.setFocusableInTouchMode(true);
        configureWebView();
        root.addView(webView);

        // Aviso de carga visible hasta que la interfaz web termina de
        // cargar: nunca una pantalla negra vacía sin explicación.
        loadingView = new TextView(this);
        loadingView.setText("GBA CoopLink\nCargando la aplicación…");
        loadingView.setTextColor(Color.WHITE);
        loadingView.setTextSize(17);
        loadingView.setGravity(Gravity.CENTER);
        loadingView.setBackgroundColor(Color.parseColor("#0b0b0d"));
        loadingView.setLayoutParams(new android.widget.FrameLayout.LayoutParams(
                android.widget.FrameLayout.LayoutParams.MATCH_PARENT,
                android.widget.FrameLayout.LayoutParams.MATCH_PARENT));
        root.addView(loadingView);

        setContentView(root);
        if (getIntent() != null
                && getIntent().getBooleanExtra("gba-open-from-notification", false)) {
            pendingOpenFromNotification = true;
        }
        ensureNotificationChannel();
        applyPermanentFullscreen();
        webView.loadUrl(START_URL);
        webView.requestFocus();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        if (intent != null
                && intent.getBooleanExtra("gba-open-from-notification", false)) {
            pendingOpenFromNotification = true;
            pushOpenFromNotificationToWeb();
        }
    }

    /** Navega en la web a la sala/Jugar al tocar una notificación.
     *  El pendiente solo se limpia cuando la web confirma que lo
     *  aceptó (sello 1350): antes se limpiaba antes de evaluar y,
     *  si el handler aún no existía o no había sesión, la
     *  navegación se perdía. La web guarda su propio pendiente y
     *  devuelve true al aceptarlo; se reintenta en onPageFinished
     *  y onResume. */
    private void pushOpenFromNotificationToWeb() {
        if (!pendingOpenFromNotification || webView == null || destroyed) return;
        runOnUiThread(() -> {
            if (destroyed || webView == null || !pendingOpenFromNotification) return;
            webView.evaluateJavascript(
                    "(function(){try{return !!(window.__gbaOpenFromNotification"
                            + " && window.__gbaOpenFromNotification());}"
                            + "catch(e){return false;}})()",
                    value -> {
                        if ("true".equals(value)) {
                            pendingOpenFromNotification = false;
                        }
                    });
        });
    }

    // --- Notificaciones nativas (Avisos) -----------------------------------
    // El WebView de Android no tiene la API web Notification: sin este
    // puente la app decía «este dispositivo no admite notificaciones».
    private void ensureNotificationChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager == null) return;
        NotificationChannel channel = new NotificationChannel(
                NOTIFY_CHANNEL_ID, "Avisos de la sala",
                NotificationManager.IMPORTANCE_DEFAULT);
        channel.setDescription("Aviso cuando tu compañero entra en la sala o te manda un mensaje rápido.");
        manager.createNotificationChannel(channel);
    }

    /** Canal de avisos bloqueado por el usuario (importancia NONE):
     *  Android descarta en silencio todo lo que se mande por él. */
    private boolean notificationChannelBlocked(NotificationManager manager) {
        if (manager == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return false;
        NotificationChannel channel = manager.getNotificationChannel(NOTIFY_CHANNEL_ID);
        return channel != null
                && channel.getImportance() == NotificationManager.IMPORTANCE_NONE;
    }

    /** granted | denied | not_requested, el estado real del permiso. */
    private String notificationState() {
        NotificationManager manager = getSystemService(NotificationManager.class);
        // Con el canal bloqueado los avisos NO están activados aunque
        // el permiso general esté concedido: decir «granted» hacía
        // que la web diera los avisos por buenos y no llegara ninguno.
        if (notificationChannelBlocked(manager)) return "denied";
        boolean enabled = manager != null && manager.areNotificationsEnabled();
        if (Build.VERSION.SDK_INT >= 33) {
            boolean granted = checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                    == PackageManager.PERMISSION_GRANTED;
            if (granted && enabled) return "granted";
            if (!prefs().getBoolean(PREF_NOTIFY_REQUESTED, false)) return "not_requested";
            return "denied";
        }
        // Android 12 o anterior: no hay permiso en tiempo de ejecución,
        // manda el interruptor de notificaciones de la app.
        if (enabled) return "granted";
        return prefs().getBoolean(PREF_NOTIFY_REQUESTED, false) ? "denied" : "not_requested";
    }

    // KeepAlive caído al arrancar (P7 1234): la web se entera y
    // desmarca la casilla; antes la preferencia nativa quedaba a
    // false pero ajustes/casilla seguían diciendo «activado».
    private void pushKeepAliveStateToWeb() {
        boolean enabled = prefs().getBoolean(PREF_KEEP_ALIVE, false);
        runOnUiThread(() -> {
            if (!destroyed && webView != null) {
                webView.evaluateJavascript(
                        "window.__gbaKeepAliveState && window.__gbaKeepAliveState("
                                + enabled + ")", null);
            }
        });
    }
    private final BroadcastReceiver keepAliveReceiver = new BroadcastReceiver() {
        @Override public void onReceive(Context context, Intent intent) {
            pushKeepAliveStateToWeb();
        }
    };

    private void pushNotificationStateToWeb() {
        runOnUiThread(() -> {
            if (destroyed || webView == null) return;
            webView.evaluateJavascript(
                "window.__gbaNotificationState && window.__gbaNotificationState("
                        + JSONObject.quote(notificationState()) + ")", null);
        });
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions,
                                           int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQUEST_NOTIFICATIONS) pushNotificationStateToWeb();
    }

    private boolean showSystemNotification(String title, String body) {
        // Crear el canal primero (si no existe) y comprobar después:
        // si el usuario lo tiene bloqueado, crearNotificationChannel
        // no le cambia la importancia y notificationState dice
        // «denied», así que no se devuelve true por un aviso que
        // Android va a descartar (tampoco encolado en inmersivo).
        ensureNotificationChannel();
        if (!"granted".equals(notificationState())) return false;
        // Puerta inmersivo (U5 1137 + V7 1156): la decisión se toma
        // en el hilo UI, que es quien escribe immersive; leerlo en
        // el hilo del puente JS era una carrera y el aviso podía
        // salir encima del juego. En pantalla completa se encola y
        // sale escalonado al salir, igual que los Toast.
        if (!Looper.getMainLooper().isCurrentThread()) {
            runOnUiThread(() -> showSystemNotification(title, body));
            return true; // aceptado: se muestra o queda en cola
        }
        if (noticeGate.offerNotification(title, body)) return true;
        Intent open = new Intent(this, MainActivity.class);
        // Tocar el aviso navega a la sala/Jugar (sello 1321).
        open.putExtra("gba-open-from-notification", true);
        open.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent pending = PendingIntent.getActivity(this, 1, open,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder builder = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? new Notification.Builder(this, NOTIFY_CHANNEL_ID)
                : new Notification.Builder(this);
        Notification notification = builder
                .setSmallIcon(getResources().getIdentifier("ic_notification", "drawable", getPackageName()))
                .setContentTitle(title == null || title.isEmpty() ? "GBA CoopLink" : title)
                .setContentText(body == null ? "" : body)
                .setStyle(new Notification.BigTextStyle().bigText(body == null ? "" : body))
                .setContentIntent(pending)
                .setAutoCancel(true)
                .build();
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager == null) return false;
        // Id único creciente: en ráfaga, el id por milisegundos
        // repetía y una notificación pisaba a la anterior.
        manager.notify(nextNotificationId++, notification);
        return true;
    }

    // Devuelve si de verdad quedó como se pidió: la preferencia solo
    // se guarda si el servicio arrancó/paró, y la web dice la verdad
    // si no pudo (antes «activado» aunque el servicio fallara).
    private boolean setKeepAliveService(boolean enabled) {
        // Sin permiso de notificaciones no se activa fingiendo
        // (sello 1350): la notificación fija no se vería y los
        // avisos no llegarían. Se pide el permiso y se devuelve
        // false para que la web lo diga claro y desmarque.
        if (enabled && !"granted".equals(notificationState())) {
            prefs().edit().putBoolean(PREF_NOTIFY_REQUESTED, true).apply();
            if (Build.VERSION.SDK_INT >= 33
                    && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                            != PackageManager.PERMISSION_GRANTED) {
                runOnUiThread(() -> {
                    if (!destroyed) {
                        requestPermissions(
                                new String[]{Manifest.permission.POST_NOTIFICATIONS},
                                REQUEST_NOTIFICATIONS);
                    }
                });
            }
            return false;
        }
        Intent service = new Intent(this, KeepAliveService.class);
        try {
            if (enabled) {
                android.content.ComponentName started =
                        Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                                ? startForegroundService(service)
                                : startService(service);
                if (started == null) return false;
            } else {
                stopService(service);
            }
        } catch (Exception e) {
            return false;
        }
        prefs().edit().putBoolean(PREF_KEEP_ALIVE, enabled).apply();
        return true;
    }

    /** Pantalla completa permanente: sin cabecera y sin barras del sistema.
     *  Deslizar desde el borde las enseña un momento (transitorias) y se
     *  vuelven a ocultar solas. Se reaplica al recuperar el foco. */
    private void applyPermanentFullscreen() {
        View decor = getWindow().getDecorView();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            android.view.WindowInsetsController controller = decor.getWindowInsetsController();
            if (controller != null) {
                controller.hide(android.view.WindowInsets.Type.systemBars());
                controller.setSystemBarsBehavior(
                        android.view.WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            }
        } else {
            decor.setSystemUiVisibility(
                    View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                            | View.SYSTEM_UI_FLAG_FULLSCREEN
                            | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                            | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                            | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                            | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION);
        }
    }

    private void showServerDialog() {
        final EditText input = new EditText(this);
        input.setHint("Ejemplo: http://192.168.1.50:4173");
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        input.setSingleLine(true);
        input.setText(serverUrl());
        input.setSelection(input.getText().length());

        new AlertDialog.Builder(this)
                .setTitle("Servidor de GBA CoopLink")
                .setMessage("Dirección del servidor de cuentas y salas. "
                        + "Normalmente no hay que tocarla: el servidor permanente "
                        + "ya viene puesto. También puedes cambiarla en "
                        + "Configuración dentro de la app.")
                .setView(input)
                .setPositiveButton("Guardar", (dialog, which) -> {
                    String normalized = normalizeServerUrl(input.getText().toString());
                    if (normalized == null) {
                        showToast("Dirección no válida. Ejemplo: http://192.168.1.50:4173",
                                Toast.LENGTH_LONG);
                        refocusWebView();
                        return;
                    }
                    saveServerUrl(normalized);
                    showToast(normalized.isEmpty()
                            ? "Servidor borrado. Sin cuentas ni salas hasta configurar uno."
                            : "Servidor guardado: " + normalized, Toast.LENGTH_LONG);
                    webView.reload();
                    refocusWebView();
                })
                .setNeutralButton("Borrar", (dialog, which) -> {
                    saveServerUrl("");
                    webView.reload();
                    refocusWebView();
                })
                .setNegativeButton("Cancelar", (dialog, which) -> refocusWebView())
                .setOnCancelListener(dialog -> refocusWebView())
                .show();
    }

    private void saveServerUrl(String value) {
        prefs().edit().putString(PREF_SERVER_URL, value).apply();
    }

    /** Normaliza la URL del servidor; null si no es válida, "" si está vacía. */
    static String normalizeServerUrl(String raw) {
        if (raw == null) return "";
        String value = raw.trim();
        if (value.isEmpty()) return "";
        if (value.contains(" ") || value.contains("\n")) return null;
        if (!value.startsWith("http://") && !value.startsWith("https://")) {
            value = "http://" + value;
        }
        while (value.endsWith("/")) value = value.substring(0, value.length() - 1);
        try {
            URL url = new URL(value);
            if (url.getHost() == null || url.getHost().isEmpty()) return null;
            String host = url.getHost().toLowerCase(java.util.Locale.ROOT);
            boolean localHost = host.equals("localhost") || host.endsWith(".local")
                || host.startsWith("127.") || host.startsWith("10.")
                || host.startsWith("192.168.") || host.equals("::1")
                || host.matches("172\\.(1[6-9]|2[0-9]|3[01])\\..*");
            if ("http".equals(url.getProtocol()) && !localHost) return null;
            // Solo origen (esquema://host:puerto): las rutas /api las pone la web.
            StringBuilder origin = new StringBuilder();
            origin.append(url.getProtocol()).append("://");
            if (host.contains(":")) origin.append('[').append(host).append(']');
            else origin.append(host);
            if (url.getPort() != -1) origin.append(':').append(url.getPort());
            return origin.toString();
        } catch (Exception e) {
            return null;
        }
    }

    private void configureWebView() {
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        // User-Agent propio de la app (no de navegador): el túnel público
        // sirve una página de aviso anti-phishing a los navegadores y eso
        // rompería el WebSocket del cable link dentro de la app.
        settings.setUserAgentString("GBA-CoopLink/1.1.5 Android");
        settings.setDomStorageEnabled(true);       // localStorage/sessionStorage + IndexedDB
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(false);        // assets por origen https interceptado
        settings.setAllowContentAccess(true);      // selector de archivos del sistema
        settings.setMediaPlaybackRequiresUserGesture(false); // audio del juego
        settings.setSupportMultipleWindows(false);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        settings.setBuiltInZoomControls(false);
        settings.setDisplayZoomControls(false);
        settings.setUseWideViewPort(true);
        settings.setLoadWithOverviewMode(false);
        settings.setTextZoom(100);
        // Permite ws:// y http:// hacia un servidor local de pruebas desde el
        // origen https de la app. Para servidor público usar https/wss.
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        CookieManager.getInstance().setAcceptCookie(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, false);

        webView.addJavascriptInterface(new AndroidBridge(), "AndroidBridge");
        webView.setWebViewClient(new LocalAssetsClient());
        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(final PermissionRequest request) {
                // Chat de voz (1.1.5): la web solo pide micrófono cuando el
                // jugador pulsa «Activar voz». Se concede solo audio y solo
                // si Android ya dio el permiso RECORD_AUDIO; si no, se pide
                // el permiso del sistema y la web puede reintentarlo.
                runOnUiThread(() -> {
                    boolean wantsAudio = false;
                    for (String resource : request.getResources()) {
                        if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(resource)) wantsAudio = true;
                    }
                    if (!wantsAudio) { request.deny(); return; }
                    if (checkSelfPermission(Manifest.permission.RECORD_AUDIO)
                            == android.content.pm.PackageManager.PERMISSION_GRANTED) {
                        request.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
                    } else {
                        requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, 2002);
                        request.deny();
                    }
                });
            }

            @Override
            public boolean onShowFileChooser(WebView view,
                                             ValueCallback<Uri[]> callback,
                                             FileChooserParams params) {
                if (fileChooserCallback != null) {
                    fileChooserCallback.onReceiveValue(null);
                }
                fileChooserCallback = callback;
                Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                // .gba/.gb/.gbc/.sgb no tienen MIME fiable en Android: se deja
                // elegir cualquier archivo y la web valida la extensión.
                intent.setType("*/*");
                try {
                    startActivityForResult(intent, REQUEST_FILE_CHOOSER);
                } catch (Exception e) {
                    fileChooserCallback = null;
                    callback.onReceiveValue(null);
                    showToast("No se pudo abrir el selector de archivos.",
                            Toast.LENGTH_LONG);
                }
                return true;
            }
        });
        webView.setDownloadListener((url, userAgent, contentDisposition, mimeType, length) -> {
            // Descargas http(s) normales (las blob: .sav van por el puente).
            try {
                startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)));
            } catch (Exception e) {
                showToast("No se pudo abrir la descarga.", Toast.LENGTH_SHORT);
            }
        });
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQUEST_FILE_CHOOSER && fileChooserCallback != null) {
            Uri[] result = null;
            if (resultCode == RESULT_OK && data != null && data.getData() != null) {
                result = new Uri[]{data.getData()};
            }
            fileChooserCallback.onReceiveValue(result);
            fileChooserCallback = null;
            refocusWebView();
        }
    }

    /** Sirve assets/www desde https://gba-cooplink.local/ sin servidor. */
    private class LocalAssetsClient extends WebViewClient {
        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            if (!ORIGIN_HOST.equals(uri.getHost())) return null;
            String path = uri.getPath();
            if (path == null || path.equals("/")) path = "/index.html";
            if (path.contains("..")) {
                return textResponse(403, "Prohibido");
            }
            try {
                InputStream stream = getAssets().open("www" + path);
                if (path.equals("/index.html")) {
                    String html = new String(readAll(stream), StandardCharsets.UTF_8);
                    html = injectBootstrap(html);
                    WebResourceResponse indexResponse = new WebResourceResponse("text/html", "utf-8",
                            new ByteArrayInputStream(html.getBytes(StandardCharsets.UTF_8)));
                    Map<String, String> indexHeaders = new HashMap<>();
                    indexHeaders.put("Cache-Control", "no-store");
                    indexResponse.setResponseHeaders(indexHeaders);
                    return indexResponse;
                }
                WebResourceResponse response = new WebResourceResponse(
                        mimeType(path), mimeType(path).startsWith("text/") ? "utf-8" : null, stream);
                Map<String, String> headers = new HashMap<>();
                headers.put("Cache-Control", "no-store"); // assets siempre de esta versión del APK
                response.setResponseHeaders(headers);
                return response;
            } catch (Exception e) {
                return textResponse(404, "No encontrado: " + path);
            }
        }

        @Override
        public void onPageFinished(WebView view, String url) {
            super.onPageFinished(view, url);
            notifyNativeGamepad();
            pushOpenFromNotificationToWeb();
            if (loadingView != null) loadingView.setVisibility(View.GONE);
        }

        @Override
        public void onReceivedError(WebView view, WebResourceRequest request,
                                    android.webkit.WebResourceError error) {
            super.onReceivedError(view, request, error);
            if (request.isForMainFrame() && loadingView != null) {
                loadingView.setVisibility(View.VISIBLE);
                loadingView.setText("GBA CoopLink\nNo se pudo cargar la interfaz. "
                        + "Cierra y vuelve a abrir la aplicación.");
            }
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            if (ORIGIN_HOST.equals(uri.getHost())) return false;
            // Enlaces externos: fuera de la app, en el navegador del móvil.
            try {
                startActivity(new Intent(Intent.ACTION_VIEW, uri));
            } catch (Exception ignored) {
                showToast("No se pudo abrir el enlace.", Toast.LENGTH_SHORT);
            }
            return true;
        }
    }

    private WebResourceResponse textResponse(int status, String body) {
        WebResourceResponse response = new WebResourceResponse("text/plain", "utf-8",
                new ByteArrayInputStream(body.getBytes(StandardCharsets.UTF_8)));
        response.setStatusCodeAndReasonPhrase(status, status == 404 ? "Not Found" : "Forbidden");
        return response;
    }

    /** Inserta inject.js (con la URL del servidor) antes que app.js. */
    private String injectBootstrap(String html) {
        try {
            String script = new String(readAll(getAssets().open("inject.js")), StandardCharsets.UTF_8);
            script = script.replace("__GBA_SERVER_URL_JSON__", JSONObject.quote(serverUrl()));
            String tag = "<script>\n" + script + "\n</script>\n";
            int headEnd = html.indexOf("</head>");
            if (headEnd >= 0) return html.substring(0, headEnd) + tag + html.substring(headEnd);
            return tag + html;
        } catch (Exception e) {
            return html;
        }
    }

    private static byte[] readAll(InputStream stream) throws Exception {
        java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
        byte[] buffer = new byte[8192];
        int read;
        while ((read = stream.read(buffer)) != -1) out.write(buffer, 0, read);
        stream.close();
        return out.toByteArray();
    }

    private static String mimeType(String path) {
        String lower = path.toLowerCase();
        if (lower.endsWith(".html")) return "text/html";
        if (lower.endsWith(".css")) return "text/css";
        if (lower.endsWith(".js") || lower.endsWith(".mjs")) return "text/javascript";
        if (lower.endsWith(".json")) return "application/json";
        if (lower.endsWith(".webmanifest")) return "application/manifest+json";
        if (lower.endsWith(".png")) return "image/png";
        if (lower.endsWith(".webp")) return "image/webp";
        if (lower.endsWith(".wasm")) return "application/wasm";
        if (lower.endsWith(".md")) return "text/markdown";
        return "application/octet-stream";
    }

    /** Resultado real de una descarga a la web (P5 1234). */
    private void pushDownloadEventToWeb(boolean saved, String name, String text) {
        String type = saved ? "gba-download-saved" : "gba-download-error";
        runOnUiThread(() -> {
            if (webView == null) return;
            webView.evaluateJavascript(
                    "window.dispatchEvent(new CustomEvent(" + JSONObject.quote(type)
                            + ",{detail:{name:" + JSONObject.quote(name)
                            + ",text:" + JSONObject.quote(text) + "}}))",
                    null);
        });
    }

    /** Vacía Toast y notificaciones encolados escalonados (V7 1156):
     *  salir de pantalla completa soltaba hasta 8 avisos de golpe.
     *  Orden cronológico INTERCALADO (sello 1350), un solo vaciado
     *  activo y, si se reentra y se vuelve a salir durante el
     *  vaciado, el paso siguiente sigue sin esperar a que termine
     *  todo el temporizador anterior. Solo hilo UI. */
    private void flushQueuedNoticesStaggered() {
        if (destroyed) return;
        if (noticeFlushActive) {
            // Re-salir durante el vaciado: el paso ya programado
            // continúa en cuanto la puerta esté abierta.
            noticeFlushAgainRequested = true;
            return;
        }
        java.util.List<NoticeQueueGate.Notice> notices = noticeGate.drainAll();
        if (notices.isEmpty()) return;
        noticeFlushActive = true;
        flushingNotices = notices;
        flushingIndex = 0;
        uiHandler.post(this::flushNextNotice);
    }

    private void flushNextNotice() {
        if (destroyed) {
            noticeFlushActive = false;
            flushingNotices = null;
            return;
        }
        if (flushingNotices == null || flushingIndex >= flushingNotices.size()) {
            noticeFlushActive = false;
            flushingNotices = null;
            flushingIndex = 0;
            boolean again = noticeFlushAgainRequested;
            noticeFlushAgainRequested = false;
            if (!immersiveGate() && (again || noticeGate.hasQueued())) {
                flushQueuedNoticesStaggered();
            }
            return;
        }
        if (immersiveGate()) {
            // Reentró a pantalla completa: reencolar lo que queda
            // como bloque cronológico, nada encima del juego. Si
            // ya se volvió a salir (again), el vaciado sigue.
            if (noticeFlushAgainRequested) {
                noticeFlushAgainRequested = false;
                uiHandler.postDelayed(this::flushNextNotice, 300);
                return;
            }
            noticeGate.requeueFront(flushingNotices.subList(
                    flushingIndex, flushingNotices.size()));
            noticeFlushActive = false;
            flushingNotices = null;
            flushingIndex = 0;
            return;
        }
        NoticeQueueGate.Notice notice = flushingNotices.get(flushingIndex++);
        if (notice.notification) {
            showSystemNotification(notice.title, notice.body);
        } else {
            Toast.makeText(MainActivity.this, notice.body,
                    Toast.LENGTH_LONG).show();
        }
        uiHandler.postDelayed(this::flushNextNotice, 1200);
    }

    /** Puente JavaScript <-> nativo. Contrato documentado en android/README.md. */
    public class AndroidBridge {

        /** Pantalla completa del juego: encolar Toast hasta salir. */
        @JavascriptInterface
        public void setImmersive(boolean on) {
            runOnUiThread(() -> {
                if (noticeGate.setImmersive(on)) flushQueuedNoticesStaggered();
            });
        }

        /** ¿Quedan avisos nativos encolados/vaciándose? La web lo
         *  pregunta al salir de pantalla completa para no solapar
         *  su vaciado con el nativo (sello 1350). */
        @JavascriptInterface
        public boolean hasQueuedNotices() {
            return noticeFlushActive || noticeGate.hasQueued();
        }

        /** La web ya guardó la partida: cerrar la app de verdad. */
        @JavascriptInterface
        public void finishApp() {
            runOnUiThread(() -> finish());
        }

        /** Icono de la app elegido en Aspecto: vino | rojo | grafito. */
        @JavascriptInterface
        public String getAppIcon() {
            PackageManager pm = getPackageManager();
            String[] names = {"IconVino", "IconRojo", "IconGrafito"};
            String[] ids = {"vino", "rojo", "grafito"};
            for (int i = 0; i < names.length; i++) {
                int state = pm.getComponentEnabledSetting(
                        new ComponentName(MainActivity.this, getPackageName() + "." + names[i]));
                if (state == PackageManager.COMPONENT_ENABLED_STATE_ENABLED) return ids[i];
            }
            return "vino";
        }

        /** Cambia el icono del lanzador sin matar la app (activity-alias). */
        @JavascriptInterface
        public void setAppIcon(String id) {
            String[] names = {"IconVino", "IconRojo", "IconGrafito"};
            String[] ids = {"vino", "rojo", "grafito"};
            int chosen = 0;
            for (int i = 0; i < ids.length; i++) if (ids[i].equals(id)) chosen = i;
            PackageManager pm = getPackageManager();
            // Primero activar el elegido y luego desactivar los demás,
            // para que nunca quede la app sin icono en el lanzador.
            pm.setComponentEnabledSetting(
                    new ComponentName(MainActivity.this, getPackageName() + "." + names[chosen]),
                    PackageManager.COMPONENT_ENABLED_STATE_ENABLED,
                    PackageManager.DONT_KILL_APP);
            for (int i = 0; i < names.length; i++) {
                if (i == chosen) continue;
                pm.setComponentEnabledSetting(
                        new ComponentName(MainActivity.this, getPackageName() + "." + names[i]),
                        PackageManager.COMPONENT_ENABLED_STATE_DISABLED,
                        PackageManager.DONT_KILL_APP);
            }
        }

        /** Estado real del permiso: granted | denied | not_requested. */
        @JavascriptInterface
        public String getNotificationState() {
            return notificationState();
        }

        /** Pide POST_NOTIFICATIONS (Android 13+); la respuesta llega a
         *  window.__gbaNotificationState(estado). */
        @JavascriptInterface
        public void requestNotifications() {
            prefs().edit().putBoolean(PREF_NOTIFY_REQUESTED, true).apply();
            if (Build.VERSION.SDK_INT >= 33
                    && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                            != PackageManager.PERMISSION_GRANTED) {
                runOnUiThread(() -> requestPermissions(
                        new String[]{Manifest.permission.POST_NOTIFICATIONS},
                        REQUEST_NOTIFICATIONS));
            } else {
                pushNotificationStateToWeb();
            }
        }

        /** Notificación del sistema (compañero entró / mensaje rápido). */
        @JavascriptInterface
        public boolean showNotification(String title, String body) {
            return showSystemNotification(title, body);
        }

        /** Ajustes de notificaciones de la app, si el usuario denegó. */
        @JavascriptInterface
        public void openNotificationSettings() {
            runOnUiThread(() -> {
                try {
                    Intent intent;
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                        intent = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS);
                        intent.putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName());
                    } else {
                        intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
                        intent.setData(Uri.parse("package:" + getPackageName()));
                    }
                    startActivity(intent);
                } catch (Exception ignored) {
                    showToast("Abre Ajustes, Aplicaciones, GBA CoopLink, Notificaciones.",
                            Toast.LENGTH_LONG);
                }
            });
        }

        /** Avisos en segundo plano: servicio en primer plano opcional.
         *  Devuelve false si el servicio no arrancó, para que la web
         *  no diga «activado» cuando no lo está. */
        @JavascriptInterface
        public boolean setKeepAlive(boolean enabled) {
            return setKeepAliveService(enabled);
        }

        @JavascriptInterface
        public boolean getKeepAlive() {
            return prefs().getBoolean(PREF_KEEP_ALIVE, false);
        }

        @JavascriptInterface
        public String getServerUrl() {
            return serverUrl();
        }

        /** La web sincroniza aquí su campo «servidor» (sin recargar). */
        @JavascriptInterface
        public void setServerUrl(String value) {
            String normalized = normalizeServerUrl(value);
            if (normalized == null) return;
            if (!normalized.equals(serverUrl())) {
                saveServerUrl(normalized);
            }
        }

        @JavascriptInterface
        public void openServerSettings() {
            runOnUiThread(MainActivity.this::showServerDialog);
        }

        /** Respaldo de sesión guardado por la web (JSON o vacío). */
        @JavascriptInterface
        public String getSessionBackup() {
            String value = prefs().getString(PREF_SESSION_BACKUP, "");
            return value == null ? "" : value;
        }

        /** La web guarda/borra su sesión aquí; vacío = cerrada de verdad. */
        @JavascriptInterface
        public void setSessionBackup(String value) {
            if (value == null || value.isEmpty()) {
                prefs().edit().remove(PREF_SESSION_BACKUP).apply();
            } else {
                prefs().edit().putString(PREF_SESSION_BACKUP, value).apply();
            }
        }

        @JavascriptInterface
        public void setNativeGamepadForwarding(boolean enabled) {
            nativeGamepadForwarding = enabled;
            if (!enabled) releaseAllPadCodes();
        }

        /** Excluye del reenvío nativo solo los mandos que ya van por
         *  la Gamepad API: claves "fabricante:producto:cuántos"
         *  separadas por comas (sello 1350). Solo se excluyen los
         *  primeros N nativos de cada tipo; un segundo idéntico
         *  solo-nativo sigue reenviando. Asignación atómica del
         *  mapa entero y soltar solo los recién excluidos, en UI. */
        @JavascriptInterface
        public void setNativeGamepadForwardingExcluded(String keysCsv) {
            java.util.Map<String, Integer> next = new java.util.HashMap<>();
            if (keysCsv != null) {
                for (String key : keysCsv.split(",")) {
                    String trimmed = key.trim();
                    java.util.regex.Matcher matcher = java.util.regex.Pattern
                            .compile("(\\d+):(\\d+)(?::(\\d+))?")
                            .matcher(trimmed);
                    if (matcher.matches()) {
                        int count = matcher.group(3) == null
                                ? 1 : Integer.parseInt(matcher.group(3));
                        if (count > 0) {
                            next.put(matcher.group(1) + ":" + matcher.group(2),
                                    count);
                        }
                    }
                }
            }
            java.util.Set<Integer> before = excludedNativeDeviceIds(
                    nativeForwardingExcluded);
            nativeForwardingExcluded =
                    java.util.Collections.unmodifiableMap(next);
            java.util.Set<Integer> after = excludedNativeDeviceIds(next);
            after.removeAll(before);
            for (int id : after) releasePadDevice(id);
        }

        /**
         * Petición /api/ al servidor configurado, hecha en nativo para evitar
         * CORS/contenido mixto. Responde a window.__gbaApiResolve(id, status, json).
         */
        @JavascriptInterface
        public void apiRequest(int id, String method, String base, String path,
                               String headersJson, String body) {
            ioExecutor.execute(() -> {
                int status;
                String responseBody;
                try {
                    String normalizedBase = normalizeServerUrl(base);
                    if (normalizedBase == null || normalizedBase.isEmpty()
                            || path == null || !path.startsWith("/api/")) {
                        throw new IllegalArgumentException("Servidor o ruta no válidos");
                    }
                    HttpURLConnection connection = (HttpURLConnection)
                            new URL(normalizedBase + path).openConnection();
                    connection.setRequestMethod(method == null ? "GET" : method);
                    // 6 s para conectar: si esa ruta no llega (la red
                    // de Yuri dejó de llegar al nombre principal), la
                    // web prueba la ruta alternativa sin esperar 10 s.
                    connection.setConnectTimeout(8000);
                    connection.setReadTimeout(15000);
                    connection.setInstanceFollowRedirects(false);
                    connection.setRequestProperty("User-Agent", "GBA-CoopLink/1.1.5 Android");
                    if (headersJson != null && !headersJson.isEmpty()) {
                        JSONObject headers = new JSONObject(headersJson);
                        Iterator<String> keys = headers.keys();
                        while (keys.hasNext()) {
                            String key = keys.next();
                            connection.setRequestProperty(key, headers.optString(key));
                        }
                    }
                    if (body != null && !body.isEmpty()
                            && !"GET".equalsIgnoreCase(method)
                            && !"HEAD".equalsIgnoreCase(method)) {
                        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
                        connection.setDoOutput(true);
                        connection.setFixedLengthStreamingMode(bytes.length);
                        try (OutputStream out = connection.getOutputStream()) {
                            out.write(bytes);
                        }
                    }
                    status = connection.getResponseCode();
                    InputStream stream = status >= 400
                            ? connection.getErrorStream() : connection.getInputStream();
                    responseBody = stream == null ? "{}"
                            : new String(readAll(stream), StandardCharsets.UTF_8);
                    if (responseBody.trim().isEmpty()) responseBody = "{}";
                    connection.disconnect();
                } catch (Exception e) {
                    // Sin conexión (p. ej. el Wi-Fi de Yuri no llegaba
                    // al servidor, timeout de 10 s): se marca network
                    // para que la web mantenga la sesión guardada,
                    // avise en simple y reintente sola. Nada de
                    // detalle técnico con IP/puerto en pantalla.
                    status = 502;
                    // Detalle real para el diagnóstico (no para la
                    // pantalla principal): qué excepción y a qué host.
                    String detail = e.getClass().getSimpleName()
                            + (e.getMessage() == null ? "" : ": " + e.getMessage());
                    responseBody = "{\"error\":\"Sin conexión con el servidor.\","
                            + "\"network\":true,\"detail\":"
                            + JSONObject.quote(detail) + "}";
                }
                final int finalStatus = status;
                final String finalBody = responseBody;
                runOnUiThread(() -> webView.evaluateJavascript(
                        "window.__gbaApiResolve && window.__gbaApiResolve(" + id + ","
                                + finalStatus + "," + JSONObject.quote(finalBody) + ")",
                        null));
            });
        }

        /** Qué es lo descargado, para el Toast (auditoría 1057). */
        private String downloadKind(String safeName) {
            String lower = safeName.toLowerCase(java.util.Locale.ROOT);
            if (lower.endsWith(".sav")) return "Partida guardada";
            if (lower.endsWith(".state")) return "Estado guardado";
            if (lower.endsWith(".txt")) return "Diagnóstico guardado";
            if (lower.endsWith(".png") || lower.endsWith(".jpg")) return "Captura guardada";
            if (lower.endsWith(".webm") || lower.endsWith(".mp4")) return "Vídeo guardado";
            if (lower.endsWith(".zip")) return "Copia guardada";
            return "Archivo guardado";
        }

        /** Guarda una descarga blob: en Descargas. */
        @JavascriptInterface
        public void saveDownload(String name, String base64) {
            ioExecutor.execute(() -> {
                String safeName = name == null ? "partida.sav"
                        : name.replaceAll("[^A-Za-z0-9._-]", "_");
                try {
                    byte[] bytes = Base64.decode(base64, Base64.DEFAULT);
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                        ContentValues values = new ContentValues();
                        values.put(MediaStore.Downloads.DISPLAY_NAME, safeName);
                        values.put(MediaStore.Downloads.MIME_TYPE, "application/octet-stream");
                        values.put(MediaStore.Downloads.RELATIVE_PATH,
                                Environment.DIRECTORY_DOWNLOADS);
                        Uri uri = getContentResolver().insert(
                                MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                        if (uri == null) throw new IllegalStateException("Sin URI de descarga");
                        try (OutputStream out = getContentResolver().openOutputStream(uri)) {
                            if (out == null) throw new IllegalStateException("Sin salida");
                            out.write(bytes);
                        }
                    } else {
                        File dir = getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
                        if (dir == null) dir = getFilesDir();
                        try (FileOutputStream out = new FileOutputStream(new File(dir, safeName))) {
                            out.write(bytes);
                        }
                    }
                    showToast(downloadKind(safeName) + " en Descargas: " + safeName,
                            Toast.LENGTH_LONG);
                    pushDownloadEventToWeb(true, safeName,
                            downloadKind(safeName) + " en Descargas: " + safeName);
                } catch (Exception e) {
                    showToast("No se pudo guardar: " + safeName + " (" + e.getMessage() + ")",
                            Toast.LENGTH_LONG);
                    // Error nativo a la web (P5 1234): sin esto la web
                    // ya había dicho «exportado» y el fallo solo era
                    // un Toast que podía ni verse.
                    pushDownloadEventToWeb(false, safeName,
                            "No se pudo guardar la descarga: " + safeName
                                    + ". Inténtalo otra vez.");
                }
            });
        }
    }

    // --- Mando: observar y reenviar como respaldo, sin bloquear nunca -------

    // Lo que no es un mando de verdad nunca cuenta como mando: el
    // sensor de huella de Yuri se presenta como «uinput-fpc» y se
    // colaba en Probar mando (2026-12-19); también sensores, teclados
    // virtuales, pantalla táctil, ratón y stylus.
    private static boolean isNotGamepadName(String name) {
        String n = name == null ? "" : name.toLowerCase();
        return n.contains("uinput") || n.contains("fingerprint")
                || n.equals("fpc") || n.contains("-fpc") || n.contains("_fpc")
                || n.contains("huella") || n.contains("sensor")
                || n.contains("virtual keyboard") || n.contains("teclado virtual")
                || n.contains("virtual device") || n.contains("touchscreen")
                || n.contains("touch screen") || n.contains("stylus")
                || n.contains("accelerometer") || n.contains("gyroscope")
                || n.contains("magnetometer") || n.contains("proximity")
                || n.contains("gravity") || n.contains("step counter")
                || n.contains("heart rate") || n.contains("generic keyboard");
    }

    private static boolean looksLikeGamepad(InputDevice device) {
        if (device == null || device.isVirtual()) return false;
        if (isNotGamepadName(device.getName())) return false;
        int sources = device.getSources();
        if ((sources & InputDevice.SOURCE_GAMEPAD) == InputDevice.SOURCE_GAMEPAD
                || (sources & InputDevice.SOURCE_JOYSTICK) == InputDevice.SOURCE_JOYSTICK) {
            return true;
        }
        // Algunos mandos telescópicos USB-C se presentan como teclado:
        // si el nombre dice mando, es mando (EasySMX de Yuri).
        String name = device.getName() == null ? "" : device.getName().toLowerCase();
        if ((name.contains("keyboard") || name.contains("teclado")
                || name.contains("mouse") || name.contains("raton")
                || name.contains("ratón"))
                && !name.contains("easysmx") && !name.contains("gamepad")
                && !name.contains("controller")) {
            return false;
        }
        return name.contains("easysmx") || name.contains("gamepad")
                || name.contains("controller") || name.contains("xbox")
                || name.contains("dualsense") || name.contains("dualshock")
                || name.contains("joystick");
    }

    /**
     * ¿Viene el evento de una fuente gamepad/joystick de verdad (la
     * del evento o la del dispositivo)? Es la puerta para traducir
     * las teclas ambiguas BACK/DPAD_CENTER/ENTER a B/A: el botón
     * Atrás del móvil y el Enter de un teclado no la pasan.
     */
    private static boolean hasGamepadSource(KeyEvent event) {
        InputDevice device = event.getDevice();
        if (device != null
                && (device.isVirtual() || isNotGamepadName(device.getName()))) {
            return false;
        }
        int source = event.getSource();
        if ((source & InputDevice.SOURCE_GAMEPAD) == InputDevice.SOURCE_GAMEPAD
                || (source & InputDevice.SOURCE_JOYSTICK) == InputDevice.SOURCE_JOYSTICK) {
            return true;
        }
        if (device == null) return false;
        int deviceSources = device.getSources();
        return (deviceSources & InputDevice.SOURCE_GAMEPAD) == InputDevice.SOURCE_GAMEPAD
                || (deviceSources & InputDevice.SOURCE_JOYSTICK) == InputDevice.SOURCE_JOYSTICK;
    }

    private static boolean isGamepadEvent(KeyEvent event) {
        if (event.getDevice() != null
                && (event.getDevice().isVirtual()
                    || isNotGamepadName(event.getDevice().getName()))) {
            return false;
        }
        if (hasGamepadSource(event)) return true;
        // Un KEYCODE_BUTTON_* solo lo manda un mando, venga con la
        // fuente que venga; y un dispositivo con nombre de mando
        // también, aunque se presente como teclado.
        if (GamepadMapping.buttonIndexForKeyCode(event.getKeyCode()) >= 0
                && event.getKeyCode() != KeyEvent.KEYCODE_DPAD_UP
                && event.getKeyCode() != KeyEvent.KEYCODE_DPAD_DOWN
                && event.getKeyCode() != KeyEvent.KEYCODE_DPAD_LEFT
                && event.getKeyCode() != KeyEvent.KEYCODE_DPAD_RIGHT) {
            return true;
        }
        return looksLikeGamepad(event.getDevice());
    }

    /** Ids nativos excluidos según el mapa por conteo: los
     *  primeros N de cada fabricante:producto, orden determinista
     *  por descriptor y luego id. */
    private java.util.Set<Integer> excludedNativeDeviceIds(
            java.util.Map<String, Integer> excludedCounts) {
        java.util.Set<Integer> excluded = new java.util.HashSet<>();
        if (excludedCounts == null || excludedCounts.isEmpty()) return excluded;
        java.util.Map<String, java.util.List<InputDevice>> byKey =
                new java.util.HashMap<>();
        for (int id : InputDevice.getDeviceIds()) {
            InputDevice device = InputDevice.getDevice(id);
            if (device == null || !looksLikeGamepad(device)) continue;
            String key = device.getVendorId() + ":" + device.getProductId();
            if (excludedCounts.containsKey(key)) {
                byKey.computeIfAbsent(key, k -> new java.util.ArrayList<>())
                        .add(device);
            }
        }
        for (java.util.Map.Entry<String, java.util.List<InputDevice>> entry
                : byKey.entrySet()) {
            java.util.List<InputDevice> devices = entry.getValue();
            devices.sort((a, b) -> {
                String da = a.getDescriptor() == null ? "" : a.getDescriptor();
                String db = b.getDescriptor() == null ? "" : b.getDescriptor();
                int byDescriptor = da.compareTo(db);
                return byDescriptor != 0 ? byDescriptor
                        : Integer.compare(a.getId(), b.getId());
            });
            int count = excludedCounts.getOrDefault(entry.getKey(), 0);
            for (int i = 0; i < Math.min(count, devices.size()); i++) {
                excluded.add(devices.get(i).getId());
            }
        }
        return excluded;
    }

    /** ¿Reenviar botones nativos de este dispositivo? No si el
     *  reenvío está apagado o si ese mando concreto ya va por
     *  Gamepad API (por conteo, sello 1350). */
    private boolean nativeForwardingFor(int deviceId) {
        if (!nativeGamepadForwarding) return false;
        if (nativeForwardingExcluded.isEmpty()) return true;
        return !excludedNativeDeviceIds(nativeForwardingExcluded)
                .contains(deviceId);
    }

    @Override
    public boolean dispatchKeyEvent(KeyEvent event) {
        if (isGamepadEvent(event)) {
            // Con puerta de fuente: en mandos genéricos/Android el
            // botón sur llega como DPAD_CENTER/ENTER (=A) y el este
            // como BACK (=B). Sin traducir, DPAD_CENTER se consumía
            // sin hacer nada y BACK abría el diálogo de Salir.
            // Mando en modo teclado (auditoría 1057): se presenta como
            // teclado pero con nombre de mando; su BACK es B y su
            // ENTER/DPAD_CENTER es A. El Atrás del móvil (virtual/sin
            // dispositivo) y el Enter de un teclado genérico no pasan
            // esta puerta y siguen siendo Atrás/Enter normales.
            int buttonIndex = GamepadMapping.buttonIndexForKeyCode(
                    event.getKeyCode(), hasGamepadSource(event)
                            || looksLikeGamepad(event.getDevice()));
            if (buttonIndex >= 0) {
                if (nativeForwardingFor(event.getDeviceId())) {
                    // Botón crudo con índice estándar: la web lo pasa
                    // por el mapa guardado (A=A, B=B, L1=L, R1=R por
                    // defecto) y el remapeo lo escucha. Antes llegaba
                    // traducido a acción fija y cambiar botones no
                    // hacía nada por esta vía.
                    if (event.getAction() == KeyEvent.ACTION_DOWN) {
                        // Repetición (repeatCount>0) de un botón que ya
                        // no está registrado EN ESTE mando —p. ej. tras
                        // una suelta general con el botón aún
                        // mantenido— lo vuelve a registrar; si sigue
                        // registrado se ignora para no inflar su cuenta.
                        if (event.getRepeatCount() == 0
                                || !padButtonHeldBy(event.getDeviceId(), buttonIndex)) {
                            padButtonDown(event.getDeviceId(), buttonIndex);
                        }
                    } else if (event.getAction() == KeyEvent.ACTION_UP
                            && padButtonHeldBy(event.getDeviceId(), buttonIndex)) {
                        // Solo suelta quien lo mantenía (P12): la
                        // suelta de otro mando no libera este botón.
                        padButtonUp(event.getDeviceId(), buttonIndex);
                    }
                }
                // Se consume siempre (también con Gamepad API activa):
                // si siguiera al WebView, Android lo convierte en
                // Enter/clic sobre el botón con foco (p.ej. Iniciar) y
                // la cruceta mueve el foco. Eso reiniciaba el coop al
                // pulsar A/Start del mando (EasySMX de Yuri, 2026-12-19).
                return true;
            }
            // Cualquier otra tecla del mando tampoco llega al WebView:
            // si no, la cruceta/X/Y mueven el foco y bajan la pantalla
            // de Ajustes o de la sala sin parar (Yuri, 2026-12-19).
            if (event.getKeyCode() != KeyEvent.KEYCODE_BACK) return true;
        }
        // Solo se intercepta el botón Atrás físico
        // del móvil (no el de un mando) en onBackPressed/dispatch de abajo.
        if (event.getKeyCode() == KeyEvent.KEYCODE_BACK && !isGamepadEvent(event)
                && event.getAction() == KeyEvent.ACTION_UP) {
            handleBack();
            return true;
        }
        return super.dispatchKeyEvent(event);
    }

    @Override
    public boolean dispatchGenericMotionEvent(MotionEvent event) {
        if (event.getDevice() != null
                && (event.getDevice().isVirtual()
                    || isNotGamepadName(event.getDevice().getName()))) {
            return super.dispatchGenericMotionEvent(event);
        }
        if (nativeForwardingFor(event.getDeviceId())
                && (event.getSource() & InputDevice.SOURCE_JOYSTICK)
                        == InputDevice.SOURCE_JOYSTICK
                && event.getAction() == MotionEvent.ACTION_MOVE) {
            // Stick/hat como índices de cruceta (12-15), no como
            // flechas fijas: así pasan por el remapeo guardado igual
            // que la cruceta física (antes el eje ignoraba el remapeo
            // de direcciones) y comparten cuenta de referencias con
            // ella, así soltar el stick no apaga la cruceta mantenida.
            Set<Integer> now = GamepadMapping.directionButtonsForMotion(event);
            Set<Integer> triggerNow = GamepadMapping.triggerButtonsForMotion(event);
            // Conjuntos de eje POR DISPOSITIVO (P12 1234): el centro
            // de un segundo mando solo suelta SUS direcciones, nunca
            // las que el primero sigue manteniendo con su stick.
            int deviceId = event.getDeviceId();
            Set<Integer> axisDirectionButtonsDown = axisDirectionByDevice
                    .computeIfAbsent(deviceId, k -> new HashSet<>());
            Set<Integer> axisButtonsDown = axisButtonsByDevice
                    .computeIfAbsent(deviceId, k -> new HashSet<>());
            for (Integer index : now) {
                if (!axisDirectionButtonsDown.contains(index)) {
                    padButtonDown(deviceId, index);
                }
            }
            for (Integer index : new HashSet<>(axisDirectionButtonsDown)) {
                if (!now.contains(index)) padButtonUp(deviceId, index);
            }
            axisDirectionButtonsDown.clear();
            axisDirectionButtonsDown.addAll(now);
            for (Integer index : triggerNow) {
                if (!axisButtonsDown.contains(index)) {
                    padButtonDown(deviceId, index);
                }
            }
            for (Integer index : new HashSet<>(axisButtonsDown)) {
                if (!triggerNow.contains(index)) padButtonUp(deviceId, index);
            }
            axisButtonsDown.clear();
            axisButtonsDown.addAll(triggerNow);
        }
        // Los ejes del mando se consumen: si llegan al WebView, el
        // stick (o su deriva) hace scroll y la pantalla de Ajustes o
        // de la sala se baja sola hasta abajo (Yuri, 2026-12-19).
        if ((event.getSource() & InputDevice.SOURCE_JOYSTICK)
                == InputDevice.SOURCE_JOYSTICK) {
            return true;
        }
        return super.dispatchGenericMotionEvent(event);
    }

    /** Mando físico conectado ahora, o null si no hay. */
    private InputDevice nativeGamepadDevice() {
        for (int id : InputDevice.getDeviceIds()) {
            InputDevice device = InputDevice.getDevice(id);
            if (looksLikeGamepad(device)) return device;
        }
        return null;
    }

    /** Nombre del mando físico conectado ahora, o null si no hay. */
    private String nativeGamepadName() {
        InputDevice device = nativeGamepadDevice();
        if (device == null) return null;
        String name = device.getName();
        return name == null || name.trim().isEmpty() ? "Mando" : name.trim();
    }

    /**
     * Datos del mando para detectar su modo en la web: nombre, fabricante
     * y producto. En modo X (XInput) muchos mandos se presentan como Xbox
     * (fabricante Microsoft 0x045e); eso permite decir «modo X, tipo Xbox»
     * con seguridad. Sin eso, la web dice que no es seguro, sin inventar.
     */
    private JSONObject nativeGamepadInfo() {
        InputDevice device = nativeGamepadDevice();
        if (device == null) return null;
        JSONObject info = new JSONObject();
        try {
            String name = device.getName();
            info.put("name", name == null || name.trim().isEmpty() ? "Mando" : name.trim());
            info.put("vendorId", device.getVendorId());
            info.put("productId", device.getProductId());
            info.put("sources", device.getSources());
            info.put("native", true);
        } catch (Exception ignored) { /* la web se apaña solo con el nombre */ }
        return info;
    }

    /** Avisa a la web: mando detectado con nombre y modo, o ninguno. */
    private void notifyNativeGamepad() {
        if (destroyed || webView == null) return;
        String name = nativeGamepadName();
        boolean connected = name != null;
        JSONObject info = connected ? nativeGamepadInfo() : null;
        runOnUiThread(() -> {
            if (!destroyed && webView != null) {
                webView.evaluateJavascript(
                        "window.__gbaNativeGamepad && window.__gbaNativeGamepad("
                                + connected + "," + JSONObject.quote(connected ? name : "")
                                + "," + (info == null ? "null" : info.toString())
                                + ")",
                        null);
            }
        });
    }

    private int totalPadButtonCount(int index) {
        int total = 0;
        for (Map<Integer, Integer> byIndex : padButtonRefCountByDevice.values()) {
            total += byIndex.getOrDefault(index, 0);
        }
        return total;
    }

    private boolean padButtonHeldBy(int deviceId, int index) {
        Map<Integer, Integer> byIndex = padButtonRefCountByDevice.get(deviceId);
        return byIndex != null && byIndex.getOrDefault(index, 0) > 0;
    }

    private void padButtonDown(int deviceId, int index) {
        boolean wasHeld = totalPadButtonCount(index) > 0;
        Map<Integer, Integer> byIndex = padButtonRefCountByDevice
                .computeIfAbsent(deviceId, k -> new HashMap<>());
        byIndex.put(index, byIndex.getOrDefault(index, 0) + 1);
        if (!wasHeld) sendPadButton(index, true);
    }

    private void padButtonUp(int deviceId, int index) {
        Map<Integer, Integer> byIndex = padButtonRefCountByDevice.get(deviceId);
        if (byIndex == null || byIndex.getOrDefault(index, 0) <= 0) return;
        int count = byIndex.get(index) - 1;
        if (count <= 0) byIndex.remove(index);
        else byIndex.put(index, count);
        if (byIndex.isEmpty()) padButtonRefCountByDevice.remove(deviceId);
        if (totalPadButtonCount(index) == 0) sendPadButton(index, false);
    }

    private void sendPadButton(int index, boolean down) {
        if (destroyed || webView == null) return;
        webView.evaluateJavascript(
                "window.__gbaPadButton && window.__gbaPadButton(" + index + "," + down + ")",
                null);
    }

    /** Suelta solo las referencias de un dispositivo (P12 1234). */
    private void releasePadDevice(int deviceId) {
        runOnUiThread(() -> {
            Map<Integer, Integer> byIndex = padButtonRefCountByDevice.remove(deviceId);
            axisDirectionByDevice.remove(deviceId);
            axisButtonsByDevice.remove(deviceId);
            if (byIndex == null) return;
            for (Integer index : byIndex.keySet()) {
                if (totalPadButtonCount(index) == 0) sendPadButton(index, false);
            }
        });
    }

    private void releaseAllPadCodes() {
        runOnUiThread(() -> {
            Set<Integer> held = new HashSet<>();
            for (Map<Integer, Integer> byIndex : padButtonRefCountByDevice.values()) {
                held.addAll(byIndex.keySet());
            }
            padButtonRefCountByDevice.clear();
            // Los conjuntos del eje también se vacían: si el stick
            // sigue inclinado, el siguiente ACTION_MOVE lo vuelve a
            // registrar como pulsación nueva.
            axisDirectionByDevice.clear();
            axisButtonsByDevice.clear();
            for (Integer index : held) sendPadButton(index, false);
        });
    }

    private void handleBack() {
        if (destroyed || webView == null) return;
        if (webView.canGoBack()) {
            webView.goBack();
        } else {
            new AlertDialog.Builder(this)
                    .setTitle("Salir de GBA CoopLink")
                    .setMessage("¿Seguro que quieres salir? La partida guardada "
                            + "dentro del juego se conserva en el móvil.")
                    .setPositiveButton("Salir", (dialog, which) -> {
                        // Guardar la partida antes de cerrar (la web
                        // llama a finishApp al terminar); si no responde
                        // en 2 s, se cierra igual.
                        if (destroyed || webView == null) return;
                        webView.evaluateJavascript(
                                "window.__gbaBeforeExit && window.__gbaBeforeExit()", null);
                        webView.postDelayed(() -> {
                            if (!destroyed && !isFinishing()) finish();
                        }, 2000);
                    })
                    .setNegativeButton("Seguir jugando", (dialog, which) -> refocusWebView())
                    .setOnCancelListener(dialog -> refocusWebView())
                    .show();
        }
    }

    @Override
    public void onBackPressed() {
        handleBack();
    }

    private void refocusWebView() {
        if (destroyed || webView == null) return;
        webView.post(() -> {
            if (!destroyed && webView != null) webView.requestFocus();
        });
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) {
            applyPermanentFullscreen();
            refocusWebView(); // al conectar mando USB/BT no perder foco
            notifyNativeGamepad(); // detectado al entrar, sin pulsar nada
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (destroyed || webView == null) return;
        noticeGate.setForeground(true);
        applyPermanentFullscreen();
        webView.onResume();
        pushNotificationStateToWeb();
        pushKeepAliveStateToWeb();
        pushOpenFromNotificationToWeb();
        refocusWebView();
    }

    @Override
    protected void onPause() {
        // Avisos encolados en pantalla completa: al pasar a segundo
        // plano salen escalonados (sello 1250), no se quedan dentro.
        // Si se vuelve delante antes de que salgan, la puerta los
        // reencola y nada aparece encima del juego.
        if (noticeGate.setForeground(false)) flushQueuedNoticesStaggered();
        // Con los avisos en segundo plano activados el WebView sigue vivo
        // para recibir el aviso del compañero; sin ellos se pausa normal.
        if (!destroyed && webView != null
                && !prefs().getBoolean(PREF_KEEP_ALIVE, false)) webView.onPause();
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        destroyed = true;
        // Desregistrar el listener de dispositivos (sello 1350):
        // sin esto seguía vivo y llamaba a un WebView destruido.
        try {
            if (inputManager != null && inputDeviceListener != null) {
                inputManager.unregisterInputDeviceListener(inputDeviceListener);
            }
        } catch (Exception ignored) {}
        inputDeviceListener = null;
        inputManager = null;
        uiHandler.removeCallbacksAndMessages(null);
        try { unregisterReceiver(keepAliveReceiver); } catch (Exception ignored) {}
        ioExecutor.shutdownNow();
        if (webView != null) {
            WebView view = webView;
            webView = null;
            try { view.stopLoading(); } catch (Exception ignored) {}
            view.destroy();
        }
        super.onDestroy();
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }
}
