package com.yoylosx.discord2.update;

import java.nio.charset.StandardCharsets;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.Signature;
import java.util.Base64;

/** Prueba sin dependencias del verificador Ed25519 (contra el RFC 8032 y el firmador del JDK) y del feed. */
public class UpdateFeedTest {
    static int fails = 0;

    static void eq(String what, Object expected, Object actual) {
        boolean ok = expected == null ? actual == null : expected.equals(actual);
        System.out.println((ok ? "ok   " : "FAIL ") + what + (ok ? "" : "  esperado=" + expected + " obtenido=" + actual));
        if (!ok) fails++;
    }

    static byte[] hex(String s) {
        byte[] out = new byte[s.length() / 2];
        for (int i = 0; i < out.length; i++) out[i] = (byte) Integer.parseInt(s.substring(2 * i, 2 * i + 2), 16);
        return out;
    }

    public static void main(String[] args) throws Exception {
        // RFC 8032 §7.1, TEST 1 (mensaje vacío) y TEST 2 (un byte).
        byte[] pub1 = hex("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a");
        byte[] sig1 = hex("e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b");
        eq("RFC 8032 test 1", true, Ed25519.verify(pub1, new byte[0], sig1));
        byte[] pub2 = hex("3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c");
        byte[] sig2 = hex("92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00");
        eq("RFC 8032 test 2", true, Ed25519.verify(pub2, hex("72"), sig2));
        eq("mensaje cambiado", false, Ed25519.verify(pub2, hex("73"), sig2));
        byte[] bad = sig2.clone();
        bad[10] ^= 1;
        eq("firma cambiada", false, Ed25519.verify(pub2, hex("72"), bad));
        eq("clave de otro", false, Ed25519.verify(pub1, hex("72"), sig2));

        // Feed firmado como lo haría scripts/firmar-actualizacion.js (mismo mensaje, clave nueva del JDK).
        KeyPair kp = KeyPairGenerator.getInstance("Ed25519").generateKeyPair();
        String spki = Base64.getEncoder().encodeToString(kp.getPublic().getEncoded());
        String sha = Base64.getEncoder().encodeToString(new byte[64]);
        Signature signer = Signature.getInstance("Ed25519");
        signer.initSign(kp.getPrivate());
        signer.update(UpdateFeed.signedMessage("2.11.0", sha).getBytes(StandardCharsets.UTF_8));
        String sig = Base64.getEncoder().encodeToString(signer.sign());
        String yml = "version: 2.11.0\nfiles:\n  - url: Discord2-2.11.0.apk\n    sha512: otro\npath: Discord2-2.11.0.apk\nsha512: " + sha
            + "\nsize: 1234\nreleaseDate: '2026-12-22T10:00:00.000Z'\ndiscord2Signature: " + sig + "\n";
        UpdateFeed feed = UpdateFeed.parse(yml);
        eq("lee el feed", "Discord2-2.11.0.apk", feed == null ? null : feed.path);
        eq("ignora claves anidadas (sha512 de files)", sha, feed.sha512);
        eq("tamaño", 1234L, feed.size);
        eq("firma válida con su clave", true, feed.signatureValid(new String[] { spki }));
        eq("la clave de la app no la acepta", false, feed.signatureValid());
        UpdateFeed otherVersion = UpdateFeed.parse(yml.replace("version: 2.11.0", "version: 2.12.0"));
        eq("cambiar la versión rompe la firma", false, otherVersion.signatureValid(new String[] { spki }));
        eq("es más nueva que 2.10.0", true, feed.isNewerThan(UpdateFeed.versionCode("2.10.0")));
        eq("no es más nueva que sí misma", false, feed.isNewerThan(21100));

        eq("versionCode 2.10.3", 21003, UpdateFeed.versionCode("2.10.3"));
        eq("versionCode 0.1.0", 100, UpdateFeed.versionCode("0.1.0"));
        eq("versionCode con sufijo no", -1, UpdateFeed.versionCode("2.10.0-beta"));
        eq("ruta con carpeta no", null, UpdateFeed.parse(yml.replace("path: Discord2-2.11.0.apk", "path: ../x.apk")));
        eq("sin firma no", null, UpdateFeed.parse(yml.replace("discord2Signature", "otra")));
        eq("SPKI de la app es Ed25519", 32, Ed25519.rawFromSpki(Base64.getDecoder().decode(UpdateFeed.PUBLIC_KEYS[0])).length);

        if (fails > 0) {
            System.out.println(fails + " fallos");
            System.exit(1);
        }
    }
}
