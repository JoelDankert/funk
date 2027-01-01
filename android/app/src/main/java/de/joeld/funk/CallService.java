package de.joeld.funk;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;

import java.util.function.Consumer;

/** Keeps the process, microphone and network alive while in a call, also with the screen off. */
public class CallService extends Service {
    private static final String CHANNEL = "call";
    private static final int NOTE = 1;

    /** Presses a button of the page; set by the activity that shows it. */
    static Consumer<String> press;

    private PowerManager.WakeLock awake;
    private WifiManager.WifiLock wifi;

    static void show(Context context, boolean muted) {
        context.startForegroundService(new Intent(context, CallService.class).putExtra("muted", muted));
    }

    static void hide(Context context) {
        context.stopService(new Intent(context, CallService.class));
    }

    @Override
    public void onCreate() {
        super.onCreate();
        getSystemService(NotificationManager.class).createNotificationChannel(
                new NotificationChannel(CHANNEL, "Anruf", NotificationManager.IMPORTANCE_LOW));
        awake = getSystemService(PowerManager.class).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "funk:call");
        awake.acquire();
        wifi = getApplicationContext().getSystemService(WifiManager.class)
                .createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "funk:call");
        wifi.acquire();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String button = intent == null ? null : intent.getStringExtra("press");
        if (button != null) {
            if (press != null) press.accept(button);
            return START_NOT_STICKY;
        }
        boolean muted = intent != null && intent.getBooleanExtra("muted", false);
        PendingIntent open = PendingIntent.getActivity(this, 0,
                new Intent(this, MainActivity.class), PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder note = new Notification.Builder(this, CHANNEL)
                .setSmallIcon(R.drawable.note)
                .setContentTitle("Funk")
                .setContentText(muted ? "Im Anruf, stumm" : "Im Anruf")
                .setCategory(Notification.CATEGORY_CALL)
                .setOngoing(true)
                .setContentIntent(open)
                .addAction(action(muted ? "Mikrofon an" : "Stumm", "mute", 1))
                .addAction(action("Auflegen", "call", 2));
        if (Build.VERSION.SDK_INT >= 31) note.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE);
        try {
            int type = ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK;
            // Android refuses the microphone type without the permission, listening still works then.
            if (Build.VERSION.SDK_INT >= 30 && checkSelfPermission(android.Manifest.permission.RECORD_AUDIO)
                    == android.content.pm.PackageManager.PERMISSION_GRANTED)
                type |= ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE;
            startForeground(NOTE, note.build(), type);
        } catch (RuntimeException error) {
            android.util.Log.w("funk", "no foreground service", error);
            stopSelf();
        }
        return START_NOT_STICKY;
    }

    private Notification.Action action(String title, String button, int request) {
        PendingIntent intent = PendingIntent.getService(this, request,
                new Intent(this, CallService.class).putExtra("press", button),
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        return new Notification.Action.Builder(null, title, intent).build();
    }

    @Override
    public void onTaskRemoved(Intent root) {
        stopSelf();
    }

    @Override
    public void onDestroy() {
        if (awake.isHeld()) awake.release();
        if (wifi.isHeld()) wifi.release();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
