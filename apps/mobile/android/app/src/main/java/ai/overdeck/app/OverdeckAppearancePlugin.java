package ai.overdeck.app;

import android.app.Activity;
import android.app.UiModeManager;
import android.content.Context;
import android.os.Build;
import android.webkit.WebView;

import androidx.appcompat.app.AppCompatDelegate;
import androidx.core.content.ContextCompat;

import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/** The `OverdeckAppearance` plugin on Android (PAN-5041): stores the phone app's appearance and applies it. */
@CapacitorPlugin(name = "OverdeckAppearance")
public class OverdeckAppearancePlugin extends Plugin {
    static final String PREFS = "overdeck_appearance";
    static final String KEY = "appearance";

    static int nightMode(String appearance) {
        if ("light".equals(appearance)) return AppCompatDelegate.MODE_NIGHT_NO;
        if ("dark".equals(appearance)) return AppCompatDelegate.MODE_NIGHT_YES;
        return AppCompatDelegate.MODE_NIGHT_FOLLOW_SYSTEM;
    }

    static String stored(Context context) {
        return context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY, "system");
    }

    /** Sets the WebView background to the launch screen's color for the current night mode (PAN-7943). */
    static void applyBackground(Activity activity, WebView webView) {
        webView.setBackgroundColor(ContextCompat.getColor(activity, R.color.launch_background));
    }

    /** Android 12 and later keep this for the next start, so the launch screen has the chosen appearance too. */
    private static void applyToLaunchScreen(Context context, String appearance) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return;
        int mode = "light".equals(appearance) ? UiModeManager.MODE_NIGHT_NO
            : "dark".equals(appearance) ? UiModeManager.MODE_NIGHT_YES
            : UiModeManager.MODE_NIGHT_AUTO;
        context.getSystemService(UiModeManager.class).setApplicationNightMode(mode);
    }

    @PluginMethod
    public void set(PluginCall call) {
        String appearance = call.getString("appearance", "system");
        getContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString(KEY, appearance).apply();
        applyToLaunchScreen(getContext(), appearance);
        getActivity().runOnUiThread(() -> {
            AppCompatDelegate.setDefaultNightMode(nightMode(appearance));
            applyBackground(getActivity(), getBridge().getWebView());
            call.resolve();
        });
    }
}
