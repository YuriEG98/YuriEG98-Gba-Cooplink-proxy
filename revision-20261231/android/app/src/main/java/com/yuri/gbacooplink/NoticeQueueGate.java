package com.yuri.gbacooplink;

import java.util.ArrayList;
import java.util.List;

/**
 * Puerta de avisos en pantalla completa (sello 1250).
 *
 * En inmersivo con la app delante, Toast y notificaciones se encolan
 * para no salir encima del juego y se vacían escalonados al salir de
 * pantalla completa. Al pasar a segundo plano también se vacían:
 * antes quedaban encolados sin salir nunca, justo cuando debían
 * avisar fuera de la app. En segundo plano nada se encola.
 *
 * Cola ÚNICA cronológica (sello 1350): Toast y notificaciones se
 * intercalan en el orden en que llegaron. Antes había dos colas y
 * el vaciado soltaba todos los Toast y luego todas las
 * notificaciones, rompiendo el orden real de los avisos.
 *
 * Lógica pura sin Android para poder probarla en la JVM
 * (android/test/NoticeQueueGateTest.java). Métodos sincronizados:
 * el puente JS puede preguntar si queda cola desde otro hilo para
 * coordinar el vaciado web/nativo sin solapar avisos.
 */
public final class NoticeQueueGate {

    private static final int MAX_QUEUED_PER_KIND = 4;

    /** Un aviso encolado: Toast (notification=false) o notificación. */
    public static final class Notice {
        public final boolean notification;
        public final String title; // solo notificaciones; Toast: null
        public final String body;  // texto del Toast o cuerpo

        public Notice(boolean notification, String title, String body) {
            this.notification = notification;
            this.title = title;
            this.body = body;
        }
    }

    private static final class Entry {
        final Notice notice;
        long seq;

        Entry(Notice notice, long seq) {
            this.notice = notice;
            this.seq = seq;
        }
    }

    private boolean immersive = false;
    private boolean foreground = false;
    private final List<Entry> queue = new ArrayList<>();
    private long nextSeq = 1;

    /** La puerta solo encola con pantalla completa Y app delante. */
    public synchronized boolean gate() {
        return immersive && foreground;
    }

    /** @return true si hay que vaciar la cola (se salió de inmersivo). */
    public synchronized boolean setImmersive(boolean on) {
        immersive = on;
        return !on;
    }

    /** @return true si hay que vaciar la cola (se pasó a segundo plano). */
    public synchronized boolean setForeground(boolean on) {
        foreground = on;
        return !on;
    }

    /** @return true si quedó encolado; false si debe mostrarse ya. */
    public synchronized boolean offerToast(String text) {
        if (!gate()) return false;
        if (!contains(false, null, text)) {
            queue.add(new Entry(new Notice(false, null, text), nextSeq++));
        }
        trimKind(false);
        return true;
    }

    /** @return true si quedó encolada; false si debe mostrarse ya. */
    public synchronized boolean offerNotification(String title, String body) {
        if (!gate()) return false;
        // Dedupe por CONTENIDO (sello 1321), como los Toast: el mismo
        // aviso repetido no ocupa dos huecos de la cola.
        if (!contains(true, title, body)) {
            queue.add(new Entry(new Notice(true, title, body), nextSeq++));
        }
        trimKind(true);
        return true;
    }

    private boolean contains(boolean notification, String title, String body) {
        for (Entry entry : queue) {
            if (entry.notice.notification == notification
                    && java.util.Objects.equals(entry.notice.title, title)
                    && java.util.Objects.equals(entry.notice.body, body)) {
                return true;
            }
        }
        return false;
    }

    private void trimKind(boolean notification) {
        int count = 0;
        for (Entry entry : queue) {
            if (entry.notice.notification == notification) count++;
        }
        while (count > MAX_QUEUED_PER_KIND) {
            for (int i = 0; i < queue.size(); i++) {
                if (queue.get(i).notice.notification == notification) {
                    queue.remove(i);
                    count--;
                    break;
                }
            }
        }
    }

    /** ¿Queda algo encolado? Para encadenar vaciados sin solapar. */
    public synchronized boolean hasQueued() {
        return !queue.isEmpty();
    }

    /** Saca TODOS los avisos en orden cronológico intercalado. */
    public synchronized List<Notice> drainAll() {
        List<Notice> out = new ArrayList<>();
        for (Entry entry : queue) out.add(entry.notice);
        queue.clear();
        return out;
    }

    /** Saca todos los Toast encolados, en orden. */
    public synchronized List<String> drainToasts() {
        List<String> out = new ArrayList<>();
        queue.removeIf(entry -> {
            if (!entry.notice.notification) out.add(entry.notice.body);
            return !entry.notice.notification;
        });
        return out;
    }

    /** Saca todas las notificaciones encoladas, en orden. */
    public synchronized List<String[]> drainNotifications() {
        List<String[]> out = new ArrayList<>();
        queue.removeIf(entry -> {
            if (entry.notice.notification) {
                out.add(new String[]{entry.notice.title, entry.notice.body});
            }
            return entry.notice.notification;
        });
        return out;
    }

    /**
     * Vuelve a encolar un bloque al principio conservando su orden
     * cronológico intercalado, delante de lo encolado después, sin
     * duplicar por contenido y con el tope por tipo.
     */
    public synchronized void requeueFront(List<Notice> notices) {
        if (notices == null || notices.isEmpty()) return;
        List<Notice> front = new ArrayList<>();
        for (Notice notice : notices) {
            if (notice == null) continue;
            boolean already = contains(notice.notification, notice.title, notice.body);
            for (Notice kept : front) {
                if (kept.notification == notice.notification
                        && java.util.Objects.equals(kept.title, notice.title)
                        && java.util.Objects.equals(kept.body, notice.body)) {
                    already = true;
                    break;
                }
            }
            if (!already) front.add(notice);
        }
        if (front.isEmpty()) return;
        long base = queue.isEmpty()
                ? nextSeq
                : queue.stream().mapToLong(entry -> entry.seq).min().orElse(nextSeq)
                        - front.size();
        List<Entry> merged = new ArrayList<>();
        for (int i = 0; i < front.size(); i++) {
            merged.add(new Entry(front.get(i), base + i));
        }
        merged.addAll(queue);
        queue.clear();
        queue.addAll(merged);
        if (base + front.size() > nextSeq) nextSeq = base + front.size();
        trimKind(false);
        trimKind(true);
    }

    /** Vuelve a encolar al principio: la puerta se cerró antes de salir. */
    public void requeueToastFront(String text) {
        requeueToastsFront(List.of(text));
    }

    /** Bloque de Toast al principio en orden (compatibilidad). */
    public synchronized void requeueToastsFront(List<String> texts) {
        if (texts == null) return;
        List<Notice> notices = new ArrayList<>();
        for (String text : texts) {
            if (text != null) notices.add(new Notice(false, null, text));
        }
        requeueFront(notices);
    }

    /** Vuelve a encolar al principio: la puerta se cerró antes de salir. */
    public void requeueNotificationFront(String[] item) {
        requeueNotificationsFront(List.<String[]>of(item));
    }

    /** Bloque de notificaciones al principio en orden (compatibilidad). */
    public synchronized void requeueNotificationsFront(List<String[]> items) {
        if (items == null) return;
        List<Notice> notices = new ArrayList<>();
        for (String[] item : items) {
            if (item != null && item.length >= 2) {
                notices.add(new Notice(true, item[0], item[1]));
            }
        }
        requeueFront(notices);
    }
}
