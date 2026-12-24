package com.yoylosx.discord2;

import java.util.ArrayList;
import java.util.List;

/**
 * Reglas puras de la salida de audio de la llamada (sin android.*: se prueban con `npm test`).
 * {@link CallAudio} les pasa los tipos de {@code AudioDeviceInfo}; aquí se deciden la clase de salida que ve el
 * usuario (altavoz, auricular, con cable, Bluetooth) y qué hacer con cada una.
 */
public final class AudioRoutes {
    private AudioRoutes() {}

    public static final String SPEAKER = "speaker";
    public static final String EARPIECE = "earpiece";
    public static final String WIRED = "wired";
    public static final String BLUETOOTH = "bluetooth";

    // Constantes de AudioDeviceInfo (copiadas para no depender de android.*).
    static final int TYPE_BUILTIN_EARPIECE = 1;
    static final int TYPE_BUILTIN_SPEAKER = 2;
    static final int TYPE_WIRED_HEADSET = 3;
    static final int TYPE_WIRED_HEADPHONES = 4;
    static final int TYPE_BLUETOOTH_SCO = 7;
    static final int TYPE_BLUETOOTH_A2DP = 8;
    static final int TYPE_USB_DEVICE = 11;
    static final int TYPE_USB_HEADSET = 22;
    static final int TYPE_HEARING_AID = 23;
    static final int TYPE_BLE_HEADSET = 26;
    static final int TYPE_BLE_SPEAKER = 27;

    /** Clase de salida de un tipo de dispositivo, o null si no sirve para la llamada. */
    public static String kindOf(int type) {
        switch (type) {
            case TYPE_BUILTIN_SPEAKER:
                return SPEAKER;
            case TYPE_BUILTIN_EARPIECE:
                return EARPIECE;
            case TYPE_WIRED_HEADSET:
            case TYPE_WIRED_HEADPHONES:
            case TYPE_USB_DEVICE:
            case TYPE_USB_HEADSET:
                return WIRED;
            case TYPE_BLUETOOTH_SCO:
            case TYPE_BLUETOOTH_A2DP:
            case TYPE_HEARING_AID:
            case TYPE_BLE_HEADSET:
            case TYPE_BLE_SPEAKER:
                return BLUETOOTH;
            default:
                return null;
        }
    }

    /**
     * Para la llamada, en Bluetooth vale más el perfil de manos libres (SCO o LE Audio), que también lleva el
     * micro, que el A2DP de solo música. Devuelve la prioridad (mayor = mejor) dentro de su clase.
     */
    public static int priority(int type) {
        switch (type) {
            case TYPE_BLE_HEADSET:
                return 3;
            case TYPE_BLUETOOTH_SCO:
                return 2;
            case TYPE_WIRED_HEADSET:
            case TYPE_USB_HEADSET:
                return 2;
            default:
                return 1;
        }
    }

    /** Clases presentes, sin repetir y en el orden en que se muestran. */
    public static List<String> kinds(int[] types) {
        List<String> out = new ArrayList<>();
        for (String k : new String[] {SPEAKER, EARPIECE, WIRED, BLUETOOTH}) {
            for (int t : types) {
                if (k.equals(kindOf(t))) {
                    out.add(k);
                    break;
                }
            }
        }
        // Con unos auriculares con cable puestos, Android no deja usar el auricular del teléfono.
        if (out.contains(WIRED)) out.remove(EARPIECE);
        return out;
    }

    /** Índice del mejor dispositivo de la clase {@code kind} en {@code types}, o -1. */
    public static int pick(int[] types, String kind) {
        int best = -1;
        for (int i = 0; i < types.length; i++) {
            if (!kind.equals(kindOf(types[i]))) continue;
            if (best < 0 || priority(types[i]) > priority(types[best])) best = i;
        }
        return best;
    }

    /** Con el auricular pegado a la oreja hay que apagar la pantalla para que la mejilla no pulse nada. */
    public static boolean needsProximity(String kind) {
        return EARPIECE.equals(kind);
    }
}
