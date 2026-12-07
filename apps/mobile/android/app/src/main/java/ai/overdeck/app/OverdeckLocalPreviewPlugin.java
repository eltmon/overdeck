// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/mobile/modules/t3-preview-tunnel/android/src/main/java/expo/modules/t3previewtunnel/T3PreviewTunnelModule.kt @ a86e3007ef
package ai.overdeck.app;

import android.util.Base64;
import android.view.ViewGroup;

import androidx.activity.OnBackPressedCallback;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.IOException;

/**
 * The {@code OverdeckLocalPreview} plugin on Android (PAN-6051 D-12): "Open on this device".
 *
 * <p>{@code open} starts a {@link LocalPreviewSocksListener} and shows a {@link LocalPreviewView}
 * over the app. The listener reports each CONNECT as a {@code connect} event; JavaScript's byte
 * pump answers with {@code connectResult}, sends the machine's bytes with {@code write} (resolved
 * once they are written to the page's socket, which gives the pump its backpressure) and closes
 * with {@code end}. The page's bytes go to JavaScript as {@code data} events, and its close as
 * {@code end}. {@code closed} tells the pump the screen is gone.
 *
 * <p>Structure from t3code's {@code T3PreviewTunnelModule.kt}; the module's Expo view becomes a
 * full-screen view over the activity, and its OkHttp tunnel becomes the JavaScript pump.
 */
@CapacitorPlugin(name = "OverdeckLocalPreview")
public class OverdeckLocalPreviewPlugin extends Plugin {
    private LocalPreviewView screen;
    private LocalPreviewSocksListener socks;
    private OnBackPressedCallback back;

    @PluginMethod
    public void support(PluginCall call) {
        JSObject result = new JSObject();
        boolean supported = LocalPreviewView.supported();
        result.put("supported", supported);
        if (!supported) result.put("reason", "webview-features");
        call.resolve(result);
    }

    @PluginMethod
    public void open(PluginCall call) {
        String environmentId = call.getString("environmentId");
        String url = call.getString("url");
        if (environmentId == null || environmentId.isEmpty() || url == null || url.isEmpty()) {
            call.reject("open needs environmentId and url");
            return;
        }
        if (!LocalPreviewView.supported()) {
            call.reject("Update Android System WebView to open dev servers on this device.", "webview-features");
            return;
        }
        getActivity().runOnUiThread(() -> {
            closeScreen();
            try {
                socks = new LocalPreviewSocksListener(new LocalPreviewSocksListener.Bridge() {
                    @Override
                    public void onConnect(String connectionId, String host, int port) {
                        JSObject event = new JSObject();
                        event.put("connectionId", connectionId);
                        event.put("host", host);
                        event.put("port", port);
                        notifyListeners("connect", event);
                    }

                    @Override
                    public void onData(String connectionId, byte[] bytes, int length) {
                        JSObject event = new JSObject();
                        event.put("connectionId", connectionId);
                        event.put("base64", Base64.encodeToString(bytes, 0, length, Base64.NO_WRAP));
                        notifyListeners("data", event);
                    }

                    @Override
                    public void onEnd(String connectionId) {
                        JSObject event = new JSObject();
                        event.put("connectionId", connectionId);
                        notifyListeners("end", event);
                    }
                });
            } catch (IOException e) {
                call.reject("The preview could not start: " + e.getMessage());
                return;
            }
            LocalPreviewView view = new LocalPreviewView(getActivity(), environmentId, socks, new LocalPreviewView.Listener() {
                @Override
                public void onNavigation(String shown, String title, boolean loading, boolean canGoBack, boolean canGoForward) {
                    JSObject event = new JSObject();
                    event.put("url", shown);
                    event.put("title", title);
                    event.put("loading", loading);
                    event.put("canGoBack", canGoBack);
                    event.put("canGoForward", canGoForward);
                    notifyListeners("navigation", event);
                }

                @Override
                public void onLoadError(int code, String description, String shown) {
                    JSObject event = new JSObject();
                    event.put("code", code);
                    event.put("description", description);
                    event.put("url", shown);
                    notifyListeners("loadError", event);
                }

                @Override
                public void onClosed() {
                    screen = null;
                    socks = null;
                    if (back != null) {
                        back.remove();
                        back = null;
                    }
                    notifyListeners("closed", new JSObject());
                }
            });
            screen = view;
            ViewGroup root = getActivity().findViewById(android.R.id.content);
            root.addView(view, new ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
            view.requestApplyInsets();
            // The system Back gesture goes back in the page first, then closes the screen.
            back = new OnBackPressedCallback(true) {
                @Override
                public void handleOnBackPressed() {
                    LocalPreviewView current = screen;
                    if (current != null && !current.goBack()) current.close();
                }
            };
            getActivity().getOnBackPressedDispatcher().addCallback(getActivity(), back);
            view.open(url);
            call.resolve();
        });
    }

    @PluginMethod
    public void connectResult(PluginCall call) {
        LocalPreviewSocksListener listener = socks;
        String connectionId = call.getString("connectionId");
        if (listener != null && connectionId != null) {
            listener.connectResult(connectionId, Boolean.TRUE.equals(call.getBoolean("ok", false)), call.getString("message"));
        }
        call.resolve();
    }

    @PluginMethod
    public void write(PluginCall call) {
        LocalPreviewSocksListener listener = socks;
        String connectionId = call.getString("connectionId");
        String base64 = call.getString("base64", "");
        if (listener == null || connectionId == null) {
            call.reject("closed");
            return;
        }
        byte[] bytes = Base64.decode(base64, Base64.NO_WRAP);
        listener.write(connectionId, bytes).whenComplete((ignored, error) -> {
            if (error != null) call.reject("closed");
            else call.resolve();
        });
    }

    @PluginMethod
    public void end(PluginCall call) {
        LocalPreviewSocksListener listener = socks;
        String connectionId = call.getString("connectionId");
        if (listener != null && connectionId != null) listener.end(connectionId);
        call.resolve();
    }

    @Override
    protected void handleOnDestroy() {
        getActivity().runOnUiThread(this::closeScreen);
    }

    private void closeScreen() {
        if (screen != null) screen.close();
    }
}
