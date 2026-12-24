package com.yoylosx.discord2;

import android.content.Context;
import android.media.AudioDeviceCallback;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.util.Log;
import java.util.List;

/**
 * Salida de audio de la llamada (A6): altavoz, auricular del teléfono, con cable o Bluetooth. Vive dentro de
 * {@link CallService} mientras hay llamada. Android 12+ usa {@code setCommunicationDevice}; 8-11, el altavoz y
 * SCO a la antigua. Avisa de los cambios (se conecta o desconecta un dispositivo) con {@link Listener}.
 * Con el auricular elegido retiene el sensor de proximidad, que apaga la pantalla al acercarla a la cara.
 */
final class CallAudio {
    interface Listener {
        void onRoutesChanged();
    }

    private static final String TAG = "CallAudio";

    private final AudioManager am;
    private final PowerManager pm;
    private final Listener listener;
    private final Handler main = new Handler(Looper.getMainLooper());
    /** Lo que eligió el usuario en esta llamada (null = lo que decida Android). */
    private String chosen;
    private PowerManager.WakeLock proximity;

    private final AudioDeviceCallback callback = new AudioDeviceCallback() {
        @Override
        public void onAudioDevicesAdded(AudioDeviceInfo[] added) {
            reapplyAndNotify();
        }

        @Override
        public void onAudioDevicesRemoved(AudioDeviceInfo[] removed) {
            reapplyAndNotify();
        }
    };

    CallAudio(Context context, AudioManager am, Listener listener) {
        this.am = am;
        this.pm = (PowerManager) context.getSystemService(Context.POWER_SERVICE);
        this.listener = listener;
        am.registerAudioDeviceCallback(callback, main);
    }

    /** Dispositivos de salida que sirven para la llamada. */
    private AudioDeviceInfo[] devices() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            List<AudioDeviceInfo> list = am.getAvailableCommunicationDevices();
            return list.toArray(new AudioDeviceInfo[0]);
        }
        return am.getDevices(AudioManager.GET_DEVICES_OUTPUTS);
    }

    private static int[] types(AudioDeviceInfo[] devices) {
        int[] t = new int[devices.length];
        for (int i = 0; i < devices.length; i++) t[i] = devices[i].getType();
        return t;
    }

    /** Clases disponibles ahora (para el selector de la web). */
    List<String> available() {
        List<String> kinds = AudioRoutes.kinds(types(devices()));
        // Android 8-11 no siempre lista el auricular del teléfono como salida, pero en un teléfono existe.
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S && !kinds.contains(AudioRoutes.EARPIECE)
            && !kinds.contains(AudioRoutes.WIRED) && kinds.contains(AudioRoutes.SPEAKER)) {
            kinds.add(1, AudioRoutes.EARPIECE);
        }
        return kinds;
    }

    /** Clase que suena ahora. */
    String current() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            AudioDeviceInfo d = am.getCommunicationDevice();
            String k = d != null ? AudioRoutes.kindOf(d.getType()) : null;
            return k != null ? k : AudioRoutes.EARPIECE;
        }
        if (am.isBluetoothScoOn()) return AudioRoutes.BLUETOOTH;
        if (am.isSpeakerphoneOn()) return AudioRoutes.SPEAKER;
        return available().contains(AudioRoutes.WIRED) ? AudioRoutes.WIRED : AudioRoutes.EARPIECE;
    }

    /** Elige la salida; devuelve si se pudo. */
    boolean select(String kind) {
        if (!available().contains(kind)) return false;
        chosen = kind;
        boolean ok = apply(kind);
        updateProximity();
        return ok;
    }

    @SuppressWarnings("deprecation")
    private boolean apply(String kind) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                AudioDeviceInfo[] devs = devices();
                int i = AudioRoutes.pick(types(devs), kind);
                return i >= 0 && am.setCommunicationDevice(devs[i]);
            }
            boolean bt = AudioRoutes.BLUETOOTH.equals(kind);
            if (bt) {
                am.startBluetoothSco();
                am.setBluetoothScoOn(true);
            } else if (am.isBluetoothScoOn()) {
                am.setBluetoothScoOn(false);
                am.stopBluetoothSco();
            }
            am.setSpeakerphoneOn(AudioRoutes.SPEAKER.equals(kind));
            return true;
        } catch (RuntimeException e) {
            Log.w(TAG, "No se pudo cambiar la salida de audio a " + kind, e);
            return false;
        }
    }

    private void reapplyAndNotify() {
        // Si lo elegido desapareció (se apagaron los auriculares), Android vuelve solo a su salida por defecto.
        if (chosen != null && !available().contains(chosen)) chosen = null;
        updateProximity();
        listener.onRoutesChanged();
    }

    private void updateProximity() {
        boolean want = AudioRoutes.needsProximity(current());
        if (want && proximity == null && pm != null && pm.isWakeLockLevelSupported(PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK)) {
            proximity = pm.newWakeLock(PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK, "discord2:auricular");
            proximity.setReferenceCounted(false);
            proximity.acquire();
        } else if (!want && proximity != null) {
            if (proximity.isHeld()) proximity.release();
            proximity = null;
        }
    }

    /** Fin de la llamada: deja el audio como lo encontró. */
    @SuppressWarnings("deprecation")
    void release() {
        am.unregisterAudioDeviceCallback(callback);
        if (proximity != null && proximity.isHeld()) proximity.release();
        proximity = null;
        if (chosen == null) return;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                am.clearCommunicationDevice();
            } else {
                if (am.isBluetoothScoOn()) {
                    am.setBluetoothScoOn(false);
                    am.stopBluetoothSco();
                }
                am.setSpeakerphoneOn(false);
            }
        } catch (RuntimeException e) {
            Log.w(TAG, "No se pudo restaurar la salida de audio", e);
        }
    }
}
