package com.yoylosx.discord2.update;

import java.math.BigInteger;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Arrays;

/**
 * Verificación Ed25519 (RFC 8032, §5.1.7) en Java puro: Android trae Ed25519 solo desde la API 33 y la app
 * llega a la 26. Solo verifica (la firma se hace en el PC con scripts/firmar-actualizacion.js) y solo una vez por
 * actualización, así que prima la claridad sobre la velocidad.
 */
public final class Ed25519 {

    private static final BigInteger P = BigInteger.ONE.shiftLeft(255).subtract(BigInteger.valueOf(19));
    private static final BigInteger L = BigInteger.ONE.shiftLeft(252).add(new BigInteger("27742317777372353535851937790883648493"));
    private static final BigInteger D = BigInteger.valueOf(-121665).multiply(BigInteger.valueOf(121666).modInverse(P)).mod(P);
    private static final BigInteger D2 = D.shiftLeft(1).mod(P);
    private static final BigInteger SQRT_M1 = BigInteger.valueOf(2).modPow(P.subtract(BigInteger.ONE).shiftRight(2), P);
    private static final BigInteger[] B;

    static {
        BigInteger by = BigInteger.valueOf(4).multiply(BigInteger.valueOf(5).modInverse(P)).mod(P);
        BigInteger bx = recoverX(by, 0);
        B = new BigInteger[] { bx, by, BigInteger.ONE, bx.multiply(by).mod(P) };
    }

    /** Prefijo DER de una clave pública Ed25519 en formato SPKI (el de desktop/src/updateKeys.js). */
    private static final byte[] SPKI_PREFIX = { 0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00 };

    private Ed25519() {}

    /** Clave cruda de 32 bytes a partir de la SPKI DER; null si no es Ed25519. */
    public static byte[] rawFromSpki(byte[] spki) {
        if (spki == null || spki.length != SPKI_PREFIX.length + 32) return null;
        if (!Arrays.equals(Arrays.copyOf(spki, SPKI_PREFIX.length), SPKI_PREFIX)) return null;
        return Arrays.copyOfRange(spki, SPKI_PREFIX.length, spki.length);
    }

    public static boolean verify(byte[] publicKey, byte[] message, byte[] signature) {
        if (publicKey == null || publicKey.length != 32 || signature == null || signature.length != 64 || message == null) return false;
        BigInteger[] a = decodePoint(publicKey);
        if (a == null) return false;
        byte[] rBytes = Arrays.copyOfRange(signature, 0, 32);
        if (decodePoint(rBytes) == null) return false;
        BigInteger s = littleEndian(Arrays.copyOfRange(signature, 32, 64));
        if (s.compareTo(L) >= 0) return false;
        BigInteger k;
        try {
            MessageDigest sha = MessageDigest.getInstance("SHA-512");
            sha.update(rBytes);
            sha.update(publicKey);
            sha.update(message);
            k = littleEndian(sha.digest()).mod(L);
        } catch (NoSuchAlgorithmException e) {
            return false;
        }
        // [S]B − [k]A debe ser R. Se comparan codificaciones: R tiene una sola codificación válida.
        BigInteger[] sb = multiply(B, s);
        BigInteger[] ka = multiply(a, k);
        BigInteger[] negKa = { P.subtract(ka[0]).mod(P), ka[1], ka[2], P.subtract(ka[3]).mod(P) };
        return Arrays.equals(encode(add(sb, negKa)), rBytes);
    }

    private static BigInteger[] add(BigInteger[] p, BigInteger[] q) {
        BigInteger a = p[1].subtract(p[0]).multiply(q[1].subtract(q[0])).mod(P);
        BigInteger b = p[1].add(p[0]).multiply(q[1].add(q[0])).mod(P);
        BigInteger c = p[3].multiply(D2).multiply(q[3]).mod(P);
        BigInteger d = p[2].shiftLeft(1).multiply(q[2]).mod(P);
        BigInteger e = b.subtract(a), f = d.subtract(c), g = d.add(c), h = b.add(a);
        return new BigInteger[] { e.multiply(f).mod(P), g.multiply(h).mod(P), f.multiply(g).mod(P), e.multiply(h).mod(P) };
    }

    private static BigInteger[] multiply(BigInteger[] point, BigInteger scalar) {
        BigInteger[] result = { BigInteger.ZERO, BigInteger.ONE, BigInteger.ONE, BigInteger.ZERO };
        BigInteger[] q = point;
        for (int i = 0; i < scalar.bitLength(); i++) {
            if (scalar.testBit(i)) result = add(result, q);
            q = add(q, q);
        }
        return result;
    }

    private static byte[] encode(BigInteger[] p) {
        BigInteger zInv = p[2].modInverse(P);
        BigInteger x = p[0].multiply(zInv).mod(P);
        BigInteger y = p[1].multiply(zInv).mod(P);
        byte[] out = toLittleEndian(y);
        if (x.testBit(0)) out[31] |= (byte) 0x80;
        return out;
    }

    private static BigInteger[] decodePoint(byte[] bytes) {
        byte[] copy = bytes.clone();
        int sign = (copy[31] >> 7) & 1;
        copy[31] &= 0x7f;
        BigInteger y = littleEndian(copy);
        if (y.compareTo(P) >= 0) return null;
        BigInteger x = recoverX(y, sign);
        if (x == null) return null;
        return new BigInteger[] { x, y, BigInteger.ONE, x.multiply(y).mod(P) };
    }

    private static BigInteger recoverX(BigInteger y, int sign) {
        BigInteger y2 = y.multiply(y).mod(P);
        BigInteger x2 = y2.subtract(BigInteger.ONE).multiply(D.multiply(y2).add(BigInteger.ONE).modInverse(P)).mod(P);
        if (x2.signum() == 0) return sign == 0 ? BigInteger.ZERO : null;
        BigInteger x = x2.modPow(P.add(BigInteger.valueOf(3)).shiftRight(3), P);
        if (!x.multiply(x).mod(P).equals(x2)) x = x.multiply(SQRT_M1).mod(P);
        if (!x.multiply(x).mod(P).equals(x2)) return null;
        if (x.testBit(0) != (sign == 1)) x = P.subtract(x);
        return x;
    }

    private static BigInteger littleEndian(byte[] le) {
        byte[] be = new byte[le.length];
        for (int i = 0; i < le.length; i++) be[i] = le[le.length - 1 - i];
        return new BigInteger(1, be);
    }

    private static byte[] toLittleEndian(BigInteger v) {
        byte[] be = v.toByteArray();
        byte[] out = new byte[32];
        for (int i = 0; i < 32 && i < be.length; i++) out[i] = be[be.length - 1 - i];
        return out;
    }
}
