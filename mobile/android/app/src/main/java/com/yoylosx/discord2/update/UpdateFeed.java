package com.yoylosx.discord2.update;

import java.util.Base64;
import java.util.HashMap;
import java.util.Map;

/**
 * El feed `latest-android.yml` que publica scripts/publicar-android.sh, con el mismo formato que los
 * `latest*.yml` de escritorio: `version`, `path`, `sha512` (base64), `size` y `discord2Signature`.
 * Solo se fía de lo firmado (versión y sha512): el versionCode se deduce de la versión, no del feed.
 */
public final class UpdateFeed {

    public static final String SIGNATURE_FIELD = "discord2Signature";

    /** Claves públicas que la app acepta: las mismas de desktop/src/updateKeys.js (SPKI DER, base64). */
    static final String[] PUBLIC_KEYS = { "MCowBQYDK2VwAyEAGHu1DCBt0h/Egx9SJdpYLjL9oimK0QKZwefzxRdibAU=" };

    public final String version;
    public final String path;
    public final String sha512;
    public final long size;
    public final String signature;

    private UpdateFeed(String version, String path, String sha512, long size, String signature) {
        this.version = version;
        this.path = path;
        this.sha512 = sha512;
        this.size = size;
        this.signature = signature;
    }

    /** null si falta algo imprescindible o el nombre de archivo no es un .apk suelto. */
    public static UpdateFeed parse(String yml) {
        Map<String, String> top = readTopLevel(yml);
        String version = top.get("version");
        String path = top.get("path");
        String sha = top.get("sha512");
        String sig = top.get(SIGNATURE_FIELD);
        if (version == null || path == null || sha == null || sig == null) return null;
        if (versionCode(version) <= 0) return null;
        if (!path.matches("[A-Za-z0-9._-]+\\.apk")) return null;
        long size = -1;
        try {
            if (top.containsKey("size")) size = Long.parseLong(top.get("size"));
        } catch (NumberFormatException e) {
            return null;
        }
        return new UpdateFeed(version, path, sha, size, sig);
    }

    static Map<String, String> readTopLevel(String yml) {
        Map<String, String> out = new HashMap<>();
        for (String line : yml.split("\\r?\\n")) {
            java.util.regex.Matcher m = java.util.regex.Pattern.compile("^([A-Za-z0-9]+):\\s*(.*)$").matcher(line);
            if (!m.matches()) continue;
            String v = m.group(2).trim();
            if (v.length() >= 2 && v.startsWith("'") && v.endsWith("'")) v = v.substring(1, v.length() - 1).replace("''", "'");
            else if (v.length() >= 2 && v.startsWith("\"") && v.endsWith("\"")) v = v.substring(1, v.length() - 1);
            out.put(m.group(1), v);
        }
        return out;
    }

    /** "2.10.3" → 21003 (mayor·10000 + menor·100 + parche). Debe coincidir con publicar-android.sh. -1 si no vale. */
    public static int versionCode(String version) {
        java.util.regex.Matcher m = java.util.regex.Pattern.compile("^(\\d{1,3})\\.(\\d{1,2})\\.(\\d{1,2})$").matcher(version == null ? "" : version);
        if (!m.matches()) return -1;
        return Integer.parseInt(m.group(1)) * 10000 + Integer.parseInt(m.group(2)) * 100 + Integer.parseInt(m.group(3));
    }

    public static String signedMessage(String version, String sha512) {
        return "discord2-update-v1\n" + version + "\n" + sha512 + "\n";
    }

    /** La firma cubre versión y sha512 con alguna clave de la app. */
    public boolean signatureValid() {
        return signatureValid(PUBLIC_KEYS);
    }

    /** Como {@link #signatureValid()} y además con `extraKey` (solo las compilaciones de depuración pasan una, para probar). */
    public boolean signatureValid(String extraKey) {
        if (extraKey == null || extraKey.isEmpty()) return signatureValid();
        String[] keys = java.util.Arrays.copyOf(PUBLIC_KEYS, PUBLIC_KEYS.length + 1);
        keys[PUBLIC_KEYS.length] = extraKey;
        return signatureValid(keys);
    }

    boolean signatureValid(String[] keys) {
        byte[] sig;
        try {
            sig = Base64.getDecoder().decode(signature);
        } catch (IllegalArgumentException e) {
            return false;
        }
        byte[] msg = signedMessage(version, sha512).getBytes(java.nio.charset.StandardCharsets.UTF_8);
        for (String k : keys) {
            byte[] raw;
            try {
                raw = Ed25519.rawFromSpki(Base64.getDecoder().decode(k));
            } catch (IllegalArgumentException e) {
                continue;
            }
            if (raw != null && Ed25519.verify(raw, msg, sig)) return true;
        }
        return false;
    }

    public boolean isNewerThan(int installedVersionCode) {
        return versionCode(version) > installedVersionCode;
    }
}
