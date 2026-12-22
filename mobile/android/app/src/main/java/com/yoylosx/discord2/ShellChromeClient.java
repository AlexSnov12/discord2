package com.yoylosx.discord2;

import android.app.Activity;
import android.content.ClipData;
import android.content.Intent;
import android.net.Uri;
import android.os.Environment;
import android.provider.MediaStore;
import android.webkit.ValueCallback;
import android.webkit.WebView;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.content.FileProvider;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeWebChromeClient;
import com.getcapacitor.Logger;
import java.io.File;
import java.io.IOException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

/**
 * Selector de archivos de la WebView con «Cámara» además de la galería y los archivos: cuando la página pide
 * un archivo que puede ser una imagen (sin `capture`), se abre el selector del sistema con la cámara como
 * opción extra. El resto (permisos de micro, `capture`, consola) lo sigue haciendo Capacitor.
 */
public class ShellChromeClient extends BridgeWebChromeClient {

    private final Bridge bridge;
    private final ActivityResultLauncher<Intent> chooserLauncher;
    private ValueCallback<Uri[]> pendingCallback;
    private Uri pendingPhoto;

    public ShellChromeClient(Bridge bridge) {
        super(bridge);
        this.bridge = bridge;
        AppCompatActivity activity = bridge.getActivity();
        chooserLauncher = activity.registerForActivityResult(new ActivityResultContracts.StartActivityForResult(), (result) -> {
            ValueCallback<Uri[]> callback = pendingCallback;
            Uri photo = pendingPhoto;
            pendingCallback = null;
            pendingPhoto = null;
            if (callback == null) return;
            callback.onReceiveValue(result.getResultCode() == Activity.RESULT_OK ? urisFrom(result.getData(), photo) : null);
        });
    }

    @Override
    public boolean onShowFileChooser(WebView webView, ValueCallback<Uri[]> filePathCallback, FileChooserParams params) {
        if (params.isCaptureEnabled() || !acceptsImages(params.getAcceptTypes())) {
            return super.onShowFileChooser(webView, filePathCallback, params);
        }
        Intent pick = params.createIntent();
        pick.addCategory(Intent.CATEGORY_OPENABLE);
        if (pick.getType() == null || pick.getType().isEmpty() || pick.getType().startsWith(".")) pick.setType("*/*");
        if (params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE) pick.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        String[] mimes = mimeTypes(params.getAcceptTypes());
        if (mimes.length > 0) pick.putExtra(Intent.EXTRA_MIME_TYPES, mimes);

        Intent chooser = Intent.createChooser(pick, "Adjuntar");
        Uri photo = null;
        try {
            photo = newPhotoUri();
            Intent camera = new Intent(MediaStore.ACTION_IMAGE_CAPTURE).putExtra(MediaStore.EXTRA_OUTPUT, photo);
            camera.addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_READ_URI_PERMISSION);
            chooser.putExtra(Intent.EXTRA_INITIAL_INTENTS, new Intent[] { camera });
        } catch (IOException e) {
            Logger.warn("ShellChromeClient", "Sin cámara en el selector: " + e.getMessage());
        }
        if (pendingCallback != null) pendingCallback.onReceiveValue(null);
        pendingCallback = filePathCallback;
        pendingPhoto = photo;
        try {
            chooserLauncher.launch(chooser);
        } catch (RuntimeException e) {
            pendingCallback = null;
            pendingPhoto = null;
            return super.onShowFileChooser(webView, filePathCallback, params);
        }
        return true;
    }

    /** Las uris elegidas, o la foto recién hecha si se usó la cámara. */
    private Uri[] urisFrom(Intent data, Uri photo) {
        if (data != null) {
            ClipData clip = data.getClipData();
            if (clip != null && clip.getItemCount() > 0) {
                Uri[] uris = new Uri[clip.getItemCount()];
                for (int i = 0; i < uris.length; i++) uris[i] = clip.getItemAt(i).getUri();
                return uris;
            }
            if (data.getData() != null) return new Uri[] { data.getData() };
        }
        return photo != null ? new Uri[] { photo } : null;
    }

    private Uri newPhotoUri() throws IOException {
        File dir = bridge.getActivity().getExternalFilesDir(Environment.DIRECTORY_PICTURES);
        File file = File.createTempFile("foto_", ".jpg", dir);
        return FileProvider.getUriForFile(bridge.getContext(), bridge.getContext().getPackageName() + ".fileprovider", file);
    }

    static boolean acceptsImages(String[] acceptTypes) {
        List<String> types = new ArrayList<>();
        for (String t : acceptTypes == null ? new String[0] : acceptTypes) {
            for (String part : t.split(",")) if (!part.trim().isEmpty()) types.add(part.trim().toLowerCase());
        }
        if (types.isEmpty()) return true;
        for (String t : types) {
            if (t.equals("*/*") || t.startsWith("image/") || Arrays.asList(".jpg", ".jpeg", ".png", ".webp", ".gif").contains(t)) return true;
        }
        return false;
    }

    private static String[] mimeTypes(String[] acceptTypes) {
        List<String> out = new ArrayList<>();
        for (String t : acceptTypes == null ? new String[0] : acceptTypes) {
            for (String part : t.split(",")) {
                String p = part.trim().toLowerCase();
                if (p.contains("/")) out.add(p);
            }
        }
        return out.toArray(new String[0]);
    }
}
