package com.yuri.gbacooplink;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;

/**
 * Servicio en primer plano opcional (Avisos → «Avisos con la app en
 * segundo plano», desactivado por defecto). Mantiene vivo el proceso
 * para que el WebSocket de la sala siga recibiendo el aviso de que el
 * compañero entró y la app pueda mostrar la notificación del sistema
 * aunque esté minimizada o con la pantalla apagada.
 *
 * Sin push de Google (FCM) ni cuentas: si el usuario cierra la app del
 * todo, el servicio se detiene y los avisos vuelven al abrirla. Eso se
 * explica en la interfaz.
 */
public class KeepAliveService extends Service {

    static final String CHANNEL_ID = "segundo-plano";
    static final String ACTION_STATE_CHANGED =
            "com.yuri.gbacooplink.KEEP_ALIVE_STATE_CHANGED";
    static final int NOTIFICATION_ID = 2001;

    @Override
    public void onCreate() {
        super.onCreate();
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(
                    CHANNEL_ID, "Avisos en segundo plano",
                    NotificationManager.IMPORTANCE_LOW);
            channel.setDescription("Notificación fija mientras la app espera avisos de tu sala.");
            channel.setShowBadge(false);
            manager.createNotificationChannel(channel);
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        Intent open = new Intent(this, MainActivity.class);
        open.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent pending = PendingIntent.getActivity(this, 0, open,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder builder = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? new Notification.Builder(this, CHANNEL_ID)
                : new Notification.Builder(this);
        Notification notification = builder
                .setSmallIcon(getResources().getIdentifier("ic_notification", "drawable", getPackageName()))
                .setContentTitle("GBA CoopLink")
                .setContentText("Esperando avisos de tu sala. Toca para abrir la app.")
                .setContentIntent(pending)
                .setOngoing(true)
                .build();
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(NOTIFICATION_ID, notification,
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
            } else {
                startForeground(NOTIFICATION_ID, notification);
            }
        } catch (Exception e) {
            // No pudo ponerse en primer plano: no fingir que sigue
            // vivo ni dejar la preferencia diciendo «activado».
            getSharedPreferences("gba-cooplink", MODE_PRIVATE)
                    .edit().putBoolean("keep_alive", false).apply();
            // Avisar a la web (P7 1234) para que desmarque la casilla
            // y corrija el ajuste, no solo la preferencia nativa.
            try {
                Intent changed = new Intent(ACTION_STATE_CHANGED);
                changed.setPackage(getPackageName());
                sendBroadcast(changed);
            } catch (Exception ignored) { /* onResume reconcilia */ }
            stopSelf();
            return START_NOT_STICKY;
        }
        return START_STICKY;
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
