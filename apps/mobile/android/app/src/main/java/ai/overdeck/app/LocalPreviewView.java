// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/mobile/modules/t3-preview-tunnel/android/src/main/java/expo/modules/t3previewtunnel/T3TunnelWebView.kt @ a86e3007ef
package ai.overdeck.app;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.net.Uri;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;

import androidx.core.content.ContextCompat;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.webkit.ProfileStore;
import androidx.webkit.ProxyConfig;
import androidx.webkit.ProxyController;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;

/**
 * The full-screen native screen of "Open on this device" (PAN-6051 D-12): a top bar (Done, Back,
 * Forward, Reload, the page title and {@code localhost:<port>}) over a WebView whose proxy is the
 * app's SOCKS listener. Capacitor cannot lay a native view out inside the web layout, so the
 * screen is added over the activity's content in the same {@code BridgeActivity}; the Capacitor
 * WebView stays attached and keeps running the byte pump (checkpoint CP-15A).
 *
 * <p>Ported from t3code's {@code T3TunnelWebView.kt} (the per-environment WebView profile, the
 * proxy override set while the screen shows and cleared when it closes, the navigation and
 * load-error reports). Adaptations: a Java view controller instead of an ExpoView; the page loads
 * the stand-in host {@code ovdk.test}, so the override proxies that one host only, with
 * {@code setReverseBypassEnabled(true)} (checkpoint CP-15B: the override is app-wide, and t3code's
 * {@code *} bypass would also send the stand-in direct; the reverse list leaves every other
 * request of the app, the Capacitor WebView's included, untouched); no SOCKS4 fallback (Android's
 * {@code socks://} resolves names locally, and the stand-in does not resolve).
 */
@SuppressLint("SetJavaScriptEnabled")
final class LocalPreviewView extends FrameLayout {
    interface Listener {
        void onNavigation(String url, String title, boolean loading, boolean canGoBack, boolean canGoForward);
        void onLoadError(int code, String description, String url);
        void onClosed();
    }

    /** True when this WebView can show a preview; false names why not. */
    static boolean supported() {
        return WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE)
            && WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE_REVERSE_BYPASS)
            && WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE);
    }

    private final Activity activity;
    private final Listener listener;
    private final LocalPreviewSocksListener socks;
    // Not final: the bar's click handlers, built first, read them when clicked.
    private WebView webView;
    private TextView title;
    private TextView address;
    private TextView error;
    private boolean loading;
    private boolean closed;

    LocalPreviewView(Activity activity, String environmentId, LocalPreviewSocksListener socks, Listener listener) {
        super(activity);
        this.activity = activity;
        this.listener = listener;
        this.socks = socks;
        setBackgroundColor(Color.WHITE);
        setClickable(true);

        LinearLayout column = new LinearLayout(activity);
        column.setOrientation(LinearLayout.VERTICAL);
        addView(column, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));

        LinearLayout bar = new LinearLayout(activity);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setBackgroundColor(Color.rgb(0xF4, 0xF4, 0xF5));
        bar.addView(button("Done", (view) -> close()));
        bar.addView(button("‹", (view) -> {
            if (webView.canGoBack()) webView.goBack();
        }));
        bar.addView(button("›", (view) -> {
            if (webView.canGoForward()) webView.goForward();
        }));
        bar.addView(button("⟳", (view) -> webView.reload()));
        LinearLayout labels = new LinearLayout(activity);
        labels.setOrientation(LinearLayout.VERTICAL);
        title = text(15);
        address = text(12);
        labels.addView(title);
        labels.addView(address);
        bar.addView(labels, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        column.addView(bar, new LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        FrameLayout page = new FrameLayout(activity);
        column.addView(page, new LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, 0, 1f));

        // One profile per machine, so one machine's localhost cookies never reach another's.
        String profile = "overdeck-local-preview-" + environmentId;
        ProfileStore.getInstance().getOrCreateProfile(profile);
        webView = new WebView(activity);
        // The profile must be set before anything else touches this WebView.
        WebViewCompat.setProfile(webView, profile);
        webView.getSettings().setJavaScriptEnabled(true);
        webView.getSettings().setDomStorageEnabled(true);
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageStarted(WebView view, String url, Bitmap favicon) {
                error.setVisibility(GONE);
                report(true);
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                report(false);
            }

            @Override
            public void doUpdateVisitedHistory(WebView view, String url, boolean isReload) {
                report(null);
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError failure) {
                if (!request.isForMainFrame()) return;
                String reason = socks.lastFailure != null ? socks.lastFailure : failure.getDescription().toString();
                error.setText(reason);
                error.setVisibility(VISIBLE);
                listener.onLoadError(failure.getErrorCode(), reason, shownUrl(request.getUrl().toString()));
            }
        });
        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onReceivedTitle(WebView view, String text) {
                report(null);
            }
        });
        page.addView(webView, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));
        error = text(14);
        error.setGravity(Gravity.CENTER);
        error.setBackgroundColor(Color.WHITE);
        error.setVisibility(GONE);
        page.addView(error, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));

        // Keep the bar below the status bar and the page above the navigation bar.
        ViewCompat.setOnApplyWindowInsetsListener(this, (view, insets) -> {
            Insets bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout());
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom);
            return WindowInsetsCompat.CONSUMED;
        });
    }

    /** Sets the proxy override, then loads {@code url} (the stand-in host). */
    void open(String url) {
        ProxyConfig config = new ProxyConfig.Builder()
            .addProxyRule("socks5://127.0.0.1:" + socks.port())
            .addBypassRule(LocalPreviewSocksListener.STAND_IN_HOST)
            .setReverseBypassEnabled(true)
            .build();
        ProxyController.getInstance().setProxyOverride(config, ContextCompat.getMainExecutor(activity), () -> {
            if (!closed) webView.loadUrl(url);
        });
        address.setText(shownUrl(url));
    }

    /** True when the page went back (the system Back gesture's first use). */
    boolean goBack() {
        if (!webView.canGoBack()) return false;
        webView.goBack();
        return true;
    }

    /** Done: clears the override, ends every connection and leaves the screen. */
    void close() {
        if (closed) return;
        closed = true;
        // Cleared even when the override has not applied yet, so it never outlives this screen.
        ProxyController.getInstance().clearProxyOverride(ContextCompat.getMainExecutor(activity), () -> {});
        socks.close();
        ViewGroup parent = (ViewGroup) getParent();
        if (parent != null) parent.removeView(this);
        webView.destroy();
        listener.onClosed();
    }

    private void report(Boolean nowLoading) {
        if (nowLoading != null) loading = nowLoading;
        String url = webView.getUrl() == null ? "" : webView.getUrl();
        String pageTitle = webView.getTitle() == null ? "" : webView.getTitle();
        title.setText(pageTitle);
        address.setText(shownUrl(url));
        listener.onNavigation(shownUrl(url), pageTitle, loading, webView.canGoBack(), webView.canGoForward());
    }

    /** The page's URL as the person knows it: {@code localhost} in place of the stand-in. */
    static String shownUrl(String url) {
        Uri parsed = Uri.parse(url);
        if (!LocalPreviewSocksListener.STAND_IN_HOST.equalsIgnoreCase(parsed.getHost())) return url;
        return url.replaceFirst("(?i)" + java.util.regex.Pattern.quote(LocalPreviewSocksListener.STAND_IN_HOST), "localhost");
    }

    private Button button(String label, View.OnClickListener onClick) {
        Button button = new Button(activity, null, android.R.attr.borderlessButtonStyle);
        button.setText(label);
        button.setAllCaps(false);
        button.setMinWidth(dp(44));
        button.setMinimumWidth(dp(44));
        button.setMinHeight(dp(44));
        button.setMinimumHeight(dp(44));
        button.setContentDescription("Done".equals(label) ? "Done" : "‹".equals(label) ? "Back" : "›".equals(label) ? "Forward" : "Reload");
        button.setOnClickListener(onClick);
        return button;
    }

    private TextView text(int sp) {
        TextView view = new TextView(activity);
        view.setTextSize(TypedValue.COMPLEX_UNIT_SP, sp);
        view.setTextColor(Color.rgb(0x18, 0x18, 0x1B));
        view.setSingleLine(sp != 14);
        view.setPadding(dp(4), 0, dp(4), 0);
        return view;
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }
}
