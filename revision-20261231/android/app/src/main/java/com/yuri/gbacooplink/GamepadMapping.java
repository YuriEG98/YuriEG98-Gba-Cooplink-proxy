package com.yuri.gbacooplink;

import android.view.KeyEvent;
import android.view.MotionEvent;

/**
 * Traducción de eventos nativos de mando a los códigos de teclado que ya
 * escucha la parte web (public/app.js: flechas, KeyX=A, KeyZ=B, KeyA=L,
 * KeyS=R, Enter=Start, ShiftRight=Select).
 *
 * Es solo un RESPALDO: la vía principal es la Gamepad API en
 * public/gamepad.mjs. Si el WebView entrega el mando a la web
 * (evento gamepadconnected), el script inyectado apaga este reenvío
 * nativo para que no haya dobles pulsaciones y la reasignación web mande.
 * Si el WebView no entrega Gamepad API, este reenvío hace que el mando
 * funcione igualmente (EasySMX USB-C, DualSense, Xbox y genéricos
 * Bluetooth/USB, que en Android usan estos KEYCODE_BUTTON_* estándar).
 *
 * Clase pura (sin estado Android) para poder probarla en la JVM:
 * ver android/test/GamepadMappingTest.java.
 */
final class GamepadMapping {

    private GamepadMapping() {
    }

    /** Código web para un keyCode de mando, o null si no se traduce. */
    static String codeForKeyCode(int keyCode) {
        switch (keyCode) {
            case KeyEvent.KEYCODE_DPAD_UP:
                return "ArrowUp";
            case KeyEvent.KEYCODE_DPAD_DOWN:
                return "ArrowDown";
            case KeyEvent.KEYCODE_DPAD_LEFT:
                return "ArrowLeft";
            case KeyEvent.KEYCODE_DPAD_RIGHT:
                return "ArrowRight";
            // Botón sur: A en Xbox/EasySMX, Cruz en DualSense/DualShock.
            case KeyEvent.KEYCODE_BUTTON_A:
                return "KeyX"; // A de GBA
            // Botón este: B en Xbox/EasySMX, Círculo en PlayStation.
            case KeyEvent.KEYCODE_BUTTON_B:
                return "KeyZ"; // B de GBA
            // X no hace nada: A con A y B con B, como pidió Yuri.
            // Y es el botón Turbo asignable (encender/apagar).
            case KeyEvent.KEYCODE_BUTTON_Y:
                return "TurboToggle";
            case KeyEvent.KEYCODE_BUTTON_L1:
            case KeyEvent.KEYCODE_BUTTON_L2:
                return "KeyA"; // L de GBA
            case KeyEvent.KEYCODE_BUTTON_R1:
            case KeyEvent.KEYCODE_BUTTON_R2:
                return "KeyS"; // R de GBA
            case KeyEvent.KEYCODE_BUTTON_START:
                return "Enter"; // Start
            case KeyEvent.KEYCODE_BUTTON_SELECT:
                return "ShiftRight"; // Select
            default:
                // KEYCODE_BUTTON_MODE (guía/PS), THUMBL/THUMBR, C/Z y
                // cualquier otra tecla no se traducen ni se bloquean.
                return null;
        }
    }

    /**
     * Índice estándar de botón físico para un keyCode de mando, o -1.
     * Es la vía que usa la web para remapear: A=0, B=1, X=2, Y=3,
     * L1=4, R1=5, L2=6, R2=7, Select=8, Start=9, cruceta 12-15.
     * Por defecto en la web: A con A, B con B, L1 con L, R1 con R.
     */
    static int buttonIndexForKeyCode(int keyCode) {
        switch (keyCode) {
            case KeyEvent.KEYCODE_BUTTON_A: return 0;
            case KeyEvent.KEYCODE_BUTTON_B: return 1;
            case KeyEvent.KEYCODE_BUTTON_X: return 2;
            case KeyEvent.KEYCODE_BUTTON_Y: return 3;
            case KeyEvent.KEYCODE_BUTTON_L1: return 4;
            case KeyEvent.KEYCODE_BUTTON_R1: return 5;
            case KeyEvent.KEYCODE_BUTTON_L2: return 6;
            case KeyEvent.KEYCODE_BUTTON_R2: return 7;
            case KeyEvent.KEYCODE_BUTTON_SELECT: return 8;
            case KeyEvent.KEYCODE_BUTTON_START: return 9;
            case KeyEvent.KEYCODE_BUTTON_THUMBL: return 10;
            case KeyEvent.KEYCODE_BUTTON_THUMBR: return 11;
            case KeyEvent.KEYCODE_DPAD_UP: return 12;
            case KeyEvent.KEYCODE_DPAD_DOWN: return 13;
            case KeyEvent.KEYCODE_DPAD_LEFT: return 14;
            case KeyEvent.KEYCODE_DPAD_RIGHT: return 15;
            case KeyEvent.KEYCODE_BUTTON_MODE: return 16;
            case KeyEvent.KEYCODE_BUTTON_C: return 17;
            case KeyEvent.KEYCODE_BUTTON_Z: return 18;
            default:
                // Mandos genéricos que mandan KEYCODE_BUTTON_1..16:
                // índice propio para que la captura de remapeo los
                // vea (antes eran invisibles en la vía nativa).
                if (keyCode >= KeyEvent.KEYCODE_BUTTON_1
                        && keyCode <= KeyEvent.KEYCODE_BUTTON_16) {
                    return 19 + (keyCode - KeyEvent.KEYCODE_BUTTON_1);
                }
                return -1;
        }
    }

    /**
     * Como buttonIndexForKeyCode, pero además traduce las teclas
     * ambiguas que mandan algunos mandos genéricos/Android como
     * botón de acción: DPAD_CENTER y ENTER son el botón sur (A=0) y
     * BACK es el botón este (B=1). SOLO si el evento viene de una
     * fuente gamepad/joystick: sin esa puerta, el botón Atrás del
     * móvil (o el Enter de un teclado) se convertiría en botón del
     * juego y ya no se podría salir. Por eso estas tres teclas NO
     * están en buttonIndexForKeyCode a secas: esa función también
     * sirve para reconocer si un evento es de mando, y meter BACK
     * ahí haría que el Atrás del móvil contara como mando.
     * Al llegar como índices 0/1, la captura de remapeo los ve igual
     * que BUTTON_A/BUTTON_B.
     */
    static int buttonIndexForKeyCode(int keyCode, boolean fromGamepadSource) {
        if (fromGamepadSource) {
            switch (keyCode) {
                case KeyEvent.KEYCODE_DPAD_CENTER:
                case KeyEvent.KEYCODE_ENTER:
                    return 0; // A
                case KeyEvent.KEYCODE_BACK:
                    return 1; // B
                default:
                    break;
            }
        }
        return buttonIndexForKeyCode(keyCode);
    }

    /** Índice de cruceta (12-15) para un código Arrow*, o -1. El eje
     *  (stick/hat) entra por este índice y no como flecha fija, para
     *  que pase por el remapeo guardado como la cruceta física. */
    static int buttonIndexForDirectionCode(String code) {
        if (code == null) return -1;
        switch (code) {
            case "ArrowUp": return 12;
            case "ArrowDown": return 13;
            case "ArrowLeft": return 14;
            case "ArrowRight": return 15;
            default: return -1;
        }
    }

    /** Valor KeyboardEvent.key coherente con el código (como en app.js). */
    static String keyForCode(String code) {
        if (code != null && code.startsWith("Key") && code.length() == 4) {
            return code.substring(3).toLowerCase();
        }
        return code;
    }

    /**
     * Direcciones (códigos Arrow*) activas según ejes de stick/hat/gatillos.
     * Cubre: stick izquierdo (AXIS_X/Y), hat de cruceta (AXIS_HAT_X/Y, típico
     * en DualSense/genéricos) y gatillos analógicos (AXIS_LTRIGGER/RTRIGGER,
     * típicos en Xbox/DualSense cuando no llegan como BUTTON_L2/R2).
     * Devuelve códigos Arrow* y, para gatillos, KeyA/KeyS.
     */
    static java.util.Set<String> codesForAxes(float axisX, float axisY,
                                              float hatX, float hatY,
                                              float leftTrigger, float rightTrigger) {
        java.util.Set<String> codes = new java.util.HashSet<>();
        final float threshold = 0.5f;
        if (axisX <= -threshold || hatX <= -threshold) codes.add("ArrowLeft");
        if (axisX >= threshold || hatX >= threshold) codes.add("ArrowRight");
        if (axisY <= -threshold || hatY <= -threshold) codes.add("ArrowUp");
        if (axisY >= threshold || hatY >= threshold) codes.add("ArrowDown");
        // Gatillos analógicos NO van como KeyA/KeyS: eso saltaba el
        // remapeo. Van como botones 6/7 (triggerButtonsForAxes).
        return codes;
    }

    /** Gatillos analógicos como índices de botón estándar (L2=6, R2=7),
     * para que pasen por el remapeo guardado como cualquier botón. */
    static java.util.Set<Integer> triggerButtonsForAxes(float leftTrigger, float rightTrigger) {
        java.util.Set<Integer> buttons = new java.util.HashSet<>();
        if (leftTrigger >= 0.5f) buttons.add(6);
        if (rightTrigger >= 0.5f) buttons.add(7);
        return buttons;
    }

    static java.util.Set<Integer> triggerButtonsForMotion(MotionEvent event) {
        return triggerButtonsForAxes(
                Math.max(event.getAxisValue(MotionEvent.AXIS_LTRIGGER),
                        event.getAxisValue(MotionEvent.AXIS_BRAKE)),
                Math.max(event.getAxisValue(MotionEvent.AXIS_RTRIGGER),
                        event.getAxisValue(MotionEvent.AXIS_GAS)));
    }

    /** Extrae los ejes relevantes de un MotionEvent de joystick. */
    static java.util.Set<String> codesForMotion(MotionEvent event) {
        // Stick derecho (AXIS_Z/RZ) también mueve: muchos mandos lo
        // usan de cruceta y antes no hacía nada en la vía nativa.
        float rightX = event.getAxisValue(MotionEvent.AXIS_Z);
        float rightY = event.getAxisValue(MotionEvent.AXIS_RZ);
        java.util.Set<String> codes = codesForAxes(
                Math.abs(event.getAxisValue(MotionEvent.AXIS_X)) >= Math.abs(rightX)
                        ? event.getAxisValue(MotionEvent.AXIS_X) : rightX,
                Math.abs(event.getAxisValue(MotionEvent.AXIS_Y)) >= Math.abs(rightY)
                        ? event.getAxisValue(MotionEvent.AXIS_Y) : rightY,
                event.getAxisValue(MotionEvent.AXIS_HAT_X),
                event.getAxisValue(MotionEvent.AXIS_HAT_Y),
                Math.max(event.getAxisValue(MotionEvent.AXIS_LTRIGGER),
                        event.getAxisValue(MotionEvent.AXIS_BRAKE)),
                Math.max(event.getAxisValue(MotionEvent.AXIS_RTRIGGER),
                        event.getAxisValue(MotionEvent.AXIS_GAS)));
        return codes;
    }

    /** Direcciones del stick/hat como índices de cruceta (12-15),
     *  para que el remapeo de direcciones también mande sobre el eje
     *  y no solo sobre la cruceta física. */
    static java.util.Set<Integer> directionButtonsForMotion(MotionEvent event) {
        java.util.Set<Integer> buttons = new java.util.HashSet<>();
        for (String code : codesForMotion(event)) {
            int index = buttonIndexForDirectionCode(code);
            if (index >= 0) buttons.add(index);
        }
        return buttons;
    }
}
