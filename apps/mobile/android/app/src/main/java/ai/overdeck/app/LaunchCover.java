package ai.overdeck.app;

import android.os.Build;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;
import android.window.SplashScreenView;

import androidx.core.splashscreen.SplashScreenViewProvider;

import com.getcapacitor.Bridge;
import com.getcapacitor.WebViewListener;

import java.util.Locale;

/**
 * Keeps the system's launch screen over the WebView until index.html has painted the same picture
 * (PAN-7943), so there is no blank frame between them. The cover does not animate and no timer holds
 * it: the page reports its first paint, and a finished or failed load removes the cover too.
 *
 * Capacitor pads the window by the system bars after the first frame. Both pictures stay at the center
 * of the whole window, where the system drew the first one.
 *
 * The page can ask for that center and report its first paint, and nothing else.
 */
final class LaunchCover {
    private SplashScreenViewProvider splash;
    private boolean painted;
    /** The center of the window in CSS px of the WebView, as "x,y". The page reads it on another thread. */
    private volatile String center = "";

    /** The system hands its launch screen over here after the activity's first frame. */
    void hold(SplashScreenViewProvider provider) {
        if (painted) {
            provider.remove();
            return;
        }
        splash = provider;
        center(provider.getView());
    }

    /** Android 12 and later put the launch screen into the window some frames before `hold` runs. */
    void centerIn(Window window) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return;
        ((ViewGroup) window.getDecorView()).setOnHierarchyChangeListener(new ViewGroup.OnHierarchyChangeListener() {
            @Override
            public void onChildViewAdded(View parent, View child) {
                if (child instanceof SplashScreenView) center(child);
            }

            @Override
            public void onChildViewRemoved(View parent, View child) {}
        });
    }

    void watch(Bridge bridge) {
        WebView webView = bridge.getWebView();
        webView.addOnLayoutChangeListener((v, l, t, r, b, ol, ot, or, ob) -> center = centerOfWindowIn(v));
        webView.addJavascriptInterface(new Object() {
            @JavascriptInterface
            public String center() {
                return center;
            }

            @JavascriptInterface
            public void painted() {
                webView.post(LaunchCover.this::release);
            }
        }, "OverdeckLaunch");
        bridge.addWebViewListener(new WebViewListener() {
            @Override
            public void onPageLoaded(WebView view) {
                release();
            }

            @Override
            public void onReceivedError(WebView view) {
                release();
            }
        });
    }

    private static void center(View view) {
        moveToCenter(view);
        view.addOnLayoutChangeListener((v, l, t, r, b, ol, ot, or, ob) -> moveToCenter(v));
    }

    private static void moveToCenter(View view) {
        View window = view.getRootView();
        view.setTranslationX(window.getWidth() / 2f - (view.getLeft() + view.getRight()) / 2f);
        view.setTranslationY(window.getHeight() / 2f - (view.getTop() + view.getBottom()) / 2f);
    }

    private static String centerOfWindowIn(View view) {
        int[] at = new int[2];
        view.getLocationInWindow(at);
        View window = view.getRootView();
        float density = view.getResources().getDisplayMetrics().density;
        return String.format(Locale.US, "%.3f,%.3f", (window.getWidth() / 2f - at[0]) / density, (window.getHeight() / 2f - at[1]) / density);
    }

    private void release() {
        painted = true;
        if (splash != null) splash.remove();
        splash = null;
    }
}
