package ai.overdeck.app;

import android.content.res.Configuration;
import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;

import androidx.annotation.NonNull;
import androidx.appcompat.app.AppCompatDelegate;
import androidx.core.splashscreen.SplashScreen;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        // App-local plugins register before the bridge starts in super.onCreate.
        registerPlugin(OverdeckKeysPlugin.class);
        registerPlugin(OverdeckPushPlugin.class);
        registerPlugin(OverdeckAppearancePlugin.class);
        registerPlugin(OverdeckLocalPreviewPlugin.class); // PAN-6051 Open on this device
        // PAN-5041: the stored appearance applies before the bridge creates the WebView.
        AppCompatDelegate.setDefaultNightMode(OverdeckAppearancePlugin.nightMode(OverdeckAppearancePlugin.stored(this)));
        LaunchCover cover = new LaunchCover();
        SplashScreen.installSplashScreen(this).setOnExitAnimationListener(cover::hold);
        cover.centerIn(getWindow());
        super.onCreate(savedInstanceState);
        cover.watch(getBridge());
        OverdeckAppearancePlugin.applyBackground(this, getBridge().getWebView());
        releaseNavigationIcons();
    }

    /**
     * PAN-7975: since Android 15 a window that starts with a light background and names no navigation bar
     * color keeps dark navigation icons for good, also after a change to dark. Naming the color, which is
     * transparent there anyway, lets the page choose the icons (src/shell/systemBars.ts).
     */
    @SuppressWarnings("deprecation") // No other call releases the icons.
    private void releaseNavigationIcons() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.VANILLA_ICE_CREAM) getWindow().setNavigationBarColor(Color.TRANSPARENT);
    }

    @Override
    public void onConfigurationChanged(@NonNull Configuration newConfig) {
        super.onConfigurationChanged(newConfig);
        // System appearance changed live (the manifest handles uiMode, so the activity is not recreated).
        if (getBridge() != null) OverdeckAppearancePlugin.applyBackground(this, getBridge().getWebView());
    }
}
