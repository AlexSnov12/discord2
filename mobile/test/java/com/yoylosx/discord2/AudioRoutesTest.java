package com.yoylosx.discord2;

import java.util.Arrays;

/** Prueba sin dependencias de AudioRoutes (se ejecuta con `java`, como las demás). */
public class AudioRoutesTest {
    static int fails = 0;

    static void eq(String what, Object expected, Object actual) {
        boolean ok = expected == null ? actual == null : expected.equals(actual);
        System.out.println((ok ? "ok   " : "FAIL ") + what + (ok ? "" : "  esperado=" + expected + " obtenido=" + actual));
        if (!ok) fails++;
    }

    public static void main(String[] args) {
        int[] phone = {AudioRoutes.TYPE_BUILTIN_EARPIECE, AudioRoutes.TYPE_BUILTIN_SPEAKER};
        eq("teléfono solo: altavoz y auricular", Arrays.asList("speaker", "earpiece"), AudioRoutes.kinds(phone));
        int[] bt = {AudioRoutes.TYPE_BUILTIN_SPEAKER, AudioRoutes.TYPE_BUILTIN_EARPIECE, AudioRoutes.TYPE_BLUETOOTH_A2DP, AudioRoutes.TYPE_BLUETOOTH_SCO};
        eq("con BT: aparece una vez", Arrays.asList("speaker", "earpiece", "bluetooth"), AudioRoutes.kinds(bt));
        eq("BT: manos libres antes que A2DP", 3, AudioRoutes.pick(bt, "bluetooth"));
        int[] le = {AudioRoutes.TYPE_BLUETOOTH_SCO, AudioRoutes.TYPE_BLE_HEADSET};
        eq("LE Audio antes que SCO", 1, AudioRoutes.pick(le, "bluetooth"));
        int[] wired = {AudioRoutes.TYPE_BUILTIN_EARPIECE, AudioRoutes.TYPE_BUILTIN_SPEAKER, AudioRoutes.TYPE_WIRED_HEADSET};
        eq("con cable no se ofrece el auricular", Arrays.asList("speaker", "wired"), AudioRoutes.kinds(wired));
        eq("sin esa clase", -1, AudioRoutes.pick(phone, "bluetooth"));
        eq("tipo desconocido", null, AudioRoutes.kindOf(999));
        eq("proximidad solo con el auricular", true, AudioRoutes.needsProximity("earpiece"));
        eq("sin proximidad con altavoz", false, AudioRoutes.needsProximity("speaker"));
        if (fails > 0) System.exit(1);
    }
}
