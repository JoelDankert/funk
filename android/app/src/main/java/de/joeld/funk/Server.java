package de.joeld.funk;

import android.content.Context;
import android.content.SharedPreferences;
import android.net.Uri;

import java.io.IOException;
import java.io.InputStream;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.security.cert.Certificate;
import java.security.cert.X509Certificate;

import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLContext;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509TrustManager;

/** The one server this app talks to: its address and the fingerprint of its certificate. */
final class Server {
    final String origin;        // https://host or https://host:port, as the browser writes it
    final String pin;           // SHA-256 of the certificate, upper case hex

    private Server(String origin, String pin) {
        this.origin = origin;
        this.pin = pin;
    }

    static Server load(Context context) {
        SharedPreferences store = store(context);
        String origin = store.getString("origin", null);
        String pin = store.getString("pin", null);
        return origin == null || pin == null ? null : new Server(origin, pin);
    }

    static void save(Context context, String origin, String pin) {
        store(context).edit().putString("origin", origin).putString("pin", pin).apply();
    }

    static SharedPreferences store(Context context) {
        return context.getSharedPreferences("server", Context.MODE_PRIVATE);
    }

    /** Accepts "10.8.0.1", "10.8.0.1:8443" or a whole address; null when it is none of these. */
    static String originOf(String typed) {
        String text = typed.trim();
        if (text.isEmpty() || text.contains(" ")) return null;
        Uri uri = Uri.parse(text.contains("://") ? text : "https://" + text);
        String host = uri.getHost();
        if (host == null || host.isEmpty()) return null;
        int port = uri.getPort();
        return "https://" + host.toLowerCase() + (port == -1 || port == 443 ? "" : ":" + port);
    }

    boolean owns(String url) {
        return url != null && (url.equals(origin) || url.startsWith(origin + "/"));
    }

    static String fingerprint(Certificate certificate) throws GeneralSecurityException {
        StringBuilder hex = new StringBuilder();
        for (byte b : MessageDigest.getInstance("SHA-256").digest(certificate.getEncoded()))
            hex.append(String.format("%02X", b));
        return hex.toString();
    }

    /**
     * Fetches the start page once and returns the certificate fingerprint. Any certificate is
     * accepted here because nothing is sent; the user confirms the fingerprint before it counts.
     */
    static String probe(String origin) throws IOException, GeneralSecurityException {
        SSLContext tls = SSLContext.getInstance("TLS");
        tls.init(null, new TrustManager[]{new X509TrustManager() {
            @Override public void checkClientTrusted(X509Certificate[] chain, String type) {}
            @Override public void checkServerTrusted(X509Certificate[] chain, String type) {}
            @Override public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[0]; }
        }}, null);
        HttpsURLConnection link = (HttpsURLConnection) new URL(origin + "/").openConnection();
        link.setSSLSocketFactory(tls.getSocketFactory());
        link.setHostnameVerifier((host, session) -> true);
        link.setConnectTimeout(8000);
        link.setReadTimeout(8000);
        try (InputStream in = link.getInputStream()) {
            String pin = fingerprint(link.getServerCertificates()[0]);
            String page = new String(in.readNBytes(4096), StandardCharsets.UTF_8);
            if (!page.contains("<title>Funk</title>")) throw new IOException("not Funk");
            return pin;
        } finally {
            link.disconnect();
        }
    }
}
