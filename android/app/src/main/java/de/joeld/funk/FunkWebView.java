package de.joeld.funk;

import android.content.Context;
import android.view.View;
import android.webkit.WebView;

/** While in a call the page is told it stays visible, so it is not slowed down behind other apps. */
final class FunkWebView extends WebView {
    private boolean keep;

    FunkWebView(Context context) {
        super(context);
    }

    void keepRunning(boolean on) {
        if (keep == on) return;
        keep = on;
        super.onWindowVisibilityChanged(on ? View.VISIBLE : getWindowVisibility());
    }

    @Override
    protected void onWindowVisibilityChanged(int visibility) {
        super.onWindowVisibilityChanged(keep ? View.VISIBLE : visibility);
    }
}
