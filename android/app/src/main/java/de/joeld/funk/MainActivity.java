package de.joeld.funk;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.Insets;
import android.net.http.SslError;
import android.os.Build;
import android.os.Bundle;
import android.text.InputType;
import android.util.Log;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.view.inputmethod.EditorInfo;
import android.webkit.PermissionRequest;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.SslErrorHandler;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.window.OnBackInvokedDispatcher;

import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.cert.X509Certificate;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

/** A shell around the page of the server, like the desktop client: everything visible comes from there. */
public class MainActivity extends Activity {
    private static final String CHAT = "chat";
    private static final int ASK_MIC = 1;

    private Server server;
    private FrameLayout root;
    private FunkWebView web;
    private View offline;
    private TextView offlineText;
    private View fullscreen;
    private WebChromeClient.CustomViewCallback leaveFullscreen;
    private PermissionRequest waiting;      // the page's microphone request while Android asks the user
    private boolean front;
    private boolean inCall;
    private boolean muted;
    private boolean failed;
    private final Runnable retry = () -> load();

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        root = new FrameLayout(this);
        root.setBackgroundColor(getColor(R.color.bg));
        setContentView(root);
        fitSystemBars();
        if (Build.VERSION.SDK_INT >= 33) getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                OnBackInvokedDispatcher.PRIORITY_DEFAULT, this::back);
        getSystemService(NotificationManager.class).createNotificationChannel(
                new NotificationChannel(CHAT, "Nachrichten", NotificationManager.IMPORTANCE_DEFAULT));

        server = Server.load(this);
        if (server == null) setup();
        else open();
    }

    // The page must not slide under the status bar, the gesture bar or the keyboard.
    private void fitSystemBars() {
        if (Build.VERSION.SDK_INT < 30) return;
        getWindow().setDecorFitsSystemWindows(false);
        root.setOnApplyWindowInsetsListener((view, insets) -> {
            Insets space = insets.getInsets(WindowInsets.Type.systemBars()
                    | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
            view.setPadding(space.left, space.top, space.right, space.bottom);
            return WindowInsets.CONSUMED;
        });
    }

    /* ---------- first start: which server, and is it the right one ---------- */

    private void setup() {
        endCall();
        closeWeb();
        root.removeAllViews();

        LinearLayout form = column();
        TextView title = text("Funk", 28);
        TextView help = text("Adresse des Servers im WireGuard-Netz. WireGuard muss an sein.", 15);
        EditText address = new EditText(this);
        address.setHint("10.8.0.1");
        address.setSingleLine();
        address.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        address.setImeOptions(EditorInfo.IME_ACTION_GO);
        address.setTextColor(Color.WHITE);
        address.setHintTextColor(0xff6a645e);
        if (server != null) address.setText(server.origin.substring("https://".length()));
        Button connect = new Button(this);
        connect.setText("Verbinden");
        TextView status = text("", 14);
        for (View part : new View[]{title, help, address, connect, status}) form.addView(part);
        root.addView(form);

        Runnable go = () -> {
            String origin = Server.originOf(address.getText().toString());
            if (origin == null) {
                status.setText("Das ist keine Adresse.");
                return;
            }
            connect.setEnabled(false);
            status.setText("Verbinde …");
            new Thread(() -> {
                try {
                    String pin = Server.probe(origin);
                    runOnUiThread(() -> {
                        connect.setEnabled(true);
                        status.setText("");
                        confirm(origin, pin);
                    });
                } catch (IOException | GeneralSecurityException error) {
                    Log.w("funk", "probe", error);
                    runOnUiThread(() -> {
                        connect.setEnabled(true);
                        status.setText("Kein Funk unter dieser Adresse erreichbar. Ist WireGuard an?\n\n" + error.getMessage());
                    });
                }
            }).start();
        };
        connect.setOnClickListener(view -> go.run());
        address.setOnEditorActionListener((view, action, event) -> {
            if (connect.isEnabled()) go.run();
            return true;
        });
    }

    private void confirm(String origin, String pin) {
        if (isFinishing() || isDestroyed()) return;
        StringBuilder blocks = new StringBuilder();
        for (int at = 0; at < pin.length(); at += 4)
            blocks.append(pin, at, at + 4).append(at % 16 == 12 ? "\n" : " ");
        new AlertDialog.Builder(this)
                .setTitle("Zertifikat prüfen")
                .setMessage("Fingerabdruck (SHA-256) von " + origin.substring("https://".length())
                        + ":\n\n" + blocks + "\nVergleiche ihn mit dem des Betreibers. Nur diesem Zertifikat wird vertraut.")
                .setPositiveButton("Vertrauen", (dialog, which) -> {
                    Server.save(this, origin, pin);
                    server = Server.load(this);
                    open();
                })
                .setNegativeButton("Abbrechen", null)
                .show();
    }

    /* ---------- the page ---------- */

    private void open() {
        closeWeb();
        root.removeAllViews();
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)
                || !WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            root.addView(text("Bitte aktualisiere „Android System WebView“ im Play Store.", 16));
            return;
        }
        web = new FunkWebView(this);
        web.setBackgroundColor(getColor(R.color.bg));
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);

        // Both only for pages of the server.
        WebViewCompat.addWebMessageListener(web, "funkNative", Collections.singleton(server.origin),
                (view, message, source, mainFrame, reply) -> {
                    if (mainFrame) hear(message.getData());
                });
        WebViewCompat.addDocumentStartJavaScript(web, asset("bridge.js"), Collections.singleton(server.origin));

        web.setWebViewClient(new Pages());
        web.setWebChromeClient(new Chrome());
        root.addView(web, new FrameLayout.LayoutParams(-1, -1));

        LinearLayout box = column();
        box.setBackgroundColor(getColor(R.color.bg));
        box.setClickable(true);
        offlineText = text("", 16);
        Button again = new Button(this);
        again.setText("Erneut versuchen");
        again.setOnClickListener(view -> load());
        Button other = new Button(this);
        other.setText("Server ändern");
        other.setOnClickListener(view -> setup());
        box.addView(offlineText);
        box.addView(again);
        box.addView(other);
        box.setVisibility(View.GONE);
        offline = box;
        root.addView(box, new FrameLayout.LayoutParams(-1, -1));

        CallService.press = button -> runOnUiThread(() -> {
            if (web != null) web.evaluateJavascript("document.getElementById('" + ("mute".equals(button) ? "mute" : "call") + "')?.click()", null);
        });
        load();
    }

    private void load() {
        if (web == null) return;
        root.removeCallbacks(retry);
        failed = false;
        web.loadUrl(server.origin + "/");
    }

    private void showOffline(String message) {
        failed = true;
        endCall();
        offlineText.setText(message);
        offline.setVisibility(View.VISIBLE);
        root.removeCallbacks(retry);
        root.postDelayed(retry, 4000);
    }

    private final class Pages extends WebViewClient {
        @Override
        public void onPageStarted(WebView view, String url, Bitmap icon) {
            endCall();      // a new page is never in a call
        }

        @Override
        public void onPageFinished(WebView view, String url) {
            if (!failed && server.owns(url)) offline.setVisibility(View.GONE);
        }

        @Override
        public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
            if (request.isForMainFrame()) showOffline("Funk ist nicht erreichbar.\nIst WireGuard an?");
        }

        // The certificate is self-signed: exactly the confirmed one passes, nothing else.
        @Override
        public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
            if (server.owns(error.getUrl()) && pinned(error)) {
                handler.proceed();
                return;
            }
            handler.cancel();
            showOffline("Das Zertifikat passt nicht zum gespeicherten.\nUnter „Server ändern“ kannst du es neu prüfen.");
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            return !server.owns(request.getUrl().toString());
        }

        @Override
        public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
            endCall();
            recreate();
            return true;
        }
    }

    private boolean pinned(SslError error) {
        try {
            X509Certificate certificate = error.getCertificate().getX509Certificate();
            return certificate != null && server.pin.equals(Server.fingerprint(certificate));
        } catch (GeneralSecurityException problem) {
            return false;
        }
    }

    private final class Chrome extends WebChromeClient {
        @Override
        public void onPermissionRequest(PermissionRequest request) {
            boolean mine = server.owns(request.getOrigin().toString().replaceAll("/$", ""));
            List<String> wanted = java.util.Arrays.asList(request.getResources());
            if (!mine || !wanted.contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE)) {
                request.deny();
                return;
            }
            List<String> missing = new ArrayList<>();
            need(missing, Manifest.permission.RECORD_AUDIO);
            if (Build.VERSION.SDK_INT >= 31) need(missing, Manifest.permission.BLUETOOTH_CONNECT);
            if (Build.VERSION.SDK_INT >= 33) need(missing, Manifest.permission.POST_NOTIFICATIONS);
            if (missing.isEmpty()) {
                grantMic(request);
                return;
            }
            if (waiting != null) waiting.deny();
            waiting = request;
            requestPermissions(missing.toArray(new String[0]), ASK_MIC);
        }

        @Override
        public void onShowCustomView(View view, CustomViewCallback callback) {
            if (fullscreen != null) {
                callback.onCustomViewHidden();
                return;
            }
            fullscreen = view;
            leaveFullscreen = callback;
            view.setBackgroundColor(Color.BLACK);
            ((ViewGroup) getWindow().getDecorView()).addView(view, new FrameLayout.LayoutParams(-1, -1));
            bars(false);
        }

        @Override
        public void onHideCustomView() {
            if (fullscreen == null) return;
            ((ViewGroup) getWindow().getDecorView()).removeView(fullscreen);
            fullscreen = null;
            leaveFullscreen = null;
            bars(true);
        }
    }

    private void need(List<String> missing, String permission) {
        if (checkSelfPermission(permission) != PackageManager.PERMISSION_GRANTED) missing.add(permission);
    }

    private void grantMic(PermissionRequest request) {
        request.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
        // Joined before the permission was there: the service now may use the microphone type.
        if (inCall) CallService.show(this, muted);
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] permissions, int[] results) {
        if (code != ASK_MIC || waiting == null) return;
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) grantMic(waiting);
        else waiting.deny();
        waiting = null;
    }

    private void bars(boolean visible) {
        if (Build.VERSION.SDK_INT < 30) {
            getWindow().getDecorView().setSystemUiVisibility(visible ? 0 : View.SYSTEM_UI_FLAG_FULLSCREEN
                    | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY);
            return;
        }
        WindowInsetsController controller = getWindow().getInsetsController();
        if (controller == null) return;
        controller.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
        if (visible) controller.show(WindowInsets.Type.systemBars());
        else controller.hide(WindowInsets.Type.systemBars());
    }

    /* ---------- what the page tells ---------- */

    private void hear(String json) {
        try {
            JSONObject message = new JSONObject(json);
            switch (message.getString("type")) {
                case "state":
                    state(message.getBoolean("call"), message.getBoolean("muted"), message.getBoolean("stream"));
                    break;
                case "chat":
                    if (!front) announce(message.getString("name"), message.getString("text"));
                    break;
                case "server":
                    setup();
                    break;
            }
        } catch (JSONException error) {
            Log.w("funk", "bridge", error);
        }
    }

    private void state(boolean call, boolean mute, boolean stream) {
        if (stream) getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        if (!call) {
            endCall();
        } else if (!inCall || muted != mute) {
            inCall = true;
            muted = mute;
            web.keepRunning(true);
            CallService.show(this, mute);
        }
    }

    private void endCall() {
        if (!inCall) return;
        inCall = muted = false;
        if (web != null) web.keepRunning(false);
        CallService.hide(this);
    }

    private void announce(String name, String text) {
        PendingIntent open = PendingIntent.getActivity(this, 0,
                new Intent(this, MainActivity.class), PendingIntent.FLAG_IMMUTABLE);
        // Without the notification permission this is silently dropped.
        getSystemService(NotificationManager.class).notify(2, new Notification.Builder(this, CHAT)
                .setSmallIcon(R.drawable.note)
                .setContentTitle(name)
                .setContentText(text)
                .setStyle(new Notification.BigTextStyle().bigText(text))
                .setContentIntent(open)
                .setAutoCancel(true)
                .build());
    }

    /* ---------- activity ---------- */

    // Back closes what is open on the page; otherwise the app goes behind and the call goes on.
    private void back() {
        if (fullscreen != null) {
            leaveFullscreen.onCustomViewHidden();
            if (web != null) web.evaluateJavascript("document.fullscreenElement && document.exitFullscreen()", null);
            return;
        }
        if (web == null) {
            if (server != null) open();     // leaving "change server" without changing
            else moveTaskToBack(true);
            return;
        }
        web.evaluateJavascript("(() => {"
                + "const $ = id => document.getElementById(id);"
                + "const open = ['settings','board','picker','menu','person'].some(id => $(id)?.hidden === false)"
                + " || (matchMedia('(max-width: 760px)').matches && $('pane')?.hidden === false);"
                + "if (open) dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape'}));"
                + "return open; })()", open -> {
            if (!"true".equals(open)) moveTaskToBack(true);
        });
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {       // Android 12 and older
        back();
    }

    @Override
    protected void onResume() {
        super.onResume();
        front = true;
        getSystemService(NotificationManager.class).cancel(2);
    }

    @Override
    protected void onPause() {
        front = false;
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        endCall();
        closeWeb();
        super.onDestroy();
    }

    private void closeWeb() {
        if (web == null) return;
        root.removeCallbacks(retry);
        CallService.press = null;
        root.removeView(web);
        web.destroy();
        web = null;
    }

    /* ---------- small helpers ---------- */

    private LinearLayout column() {
        LinearLayout column = new LinearLayout(this);
        column.setOrientation(LinearLayout.VERTICAL);
        column.setGravity(Gravity.CENTER);
        int edge = (int) (32 * getResources().getDisplayMetrics().density);
        column.setPadding(edge, edge, edge, edge);
        return column;
    }

    private TextView text(String words, int size) {
        TextView text = new TextView(this);
        text.setText(words);
        text.setTextSize(size);
        text.setTextColor(0xfff3f0ec);
        text.setGravity(Gravity.CENTER);
        int gap = (int) (8 * getResources().getDisplayMetrics().density);
        text.setPadding(0, gap, 0, gap);
        return text;
    }

    private String asset(String name) {
        try (InputStream in = getAssets().open(name)) {
            return new String(in.readAllBytes(), StandardCharsets.UTF_8);
        } catch (IOException error) {
            throw new IllegalStateException(error);
        }
    }
}
