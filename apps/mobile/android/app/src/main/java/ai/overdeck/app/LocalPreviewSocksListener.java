// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/mobile/modules/t3-preview-tunnel/android/src/main/java/expo/modules/t3previewtunnel/SocksListener.kt @ a86e3007ef
package ai.overdeck.app;

import java.io.DataInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;

/**
 * A SOCKS listener on 127.0.0.1 for "Open on this device" (PAN-6051 D-12). The preview WebView's
 * proxy points here, and only the stand-in host {@code ovdk.test} is proxied. Each CONNECT goes to
 * JavaScript ({@link Bridge#onConnect}), whose byte pump opens a tunnel to the machine through the
 * secure channel and answers with {@link #connectResult}. After that, the page's bytes go to
 * JavaScript as {@link Bridge#onData} and the machine's bytes arrive through {@link #write}.
 *
 * <p>Ported from t3code's {@code SocksListener.kt} (the accept loop, the 64-connection cap, the
 * SOCKS5 and SOCKS4/4a handshakes, the handshake timeout). Adaptations: Java instead of Kotlin;
 * the tunnel is JavaScript's (t3code opens its own OkHttp WebSocket); only the stand-in host is
 * accepted; and the host swap of t3code's iOS listener ({@code T3HostSwap}) applies here too, so
 * the page names {@code ovdk.test} and the machine's server sees {@code localhost}. The swap runs in
 * both directions for the life of a plain-HTTP connection, within each chunk, as t3code's does; a
 * TLS connection (first byte 0x16) is left alone. Android WebView's {@code socks://} (SOCKS4)
 * resolves names locally, so in practice the stand-in arrives over SOCKS5 or SOCKS4a.
 */
final class LocalPreviewSocksListener {
    static final String STAND_IN_HOST = "ovdk.test";
    static final int MAX_CONNECTIONS = 64;
    static final int CHUNK_BYTES = 64 * 1024;
    private static final int HANDSHAKE_TIMEOUT_MS = 10_000;
    private static final int CONNECT_RESULT_TIMEOUT_S = 20;
    private static final int MAX_SOCKS4_STRING = 255;

    /** What the listener tells JavaScript. Called on listener threads. */
    interface Bridge {
        void onConnect(String connectionId, String host, int port);
        void onData(String connectionId, byte[] bytes, int length);
        void onEnd(String connectionId);
    }

    private final Bridge bridge;
    private final ServerSocket server;
    private final Map<String, Connection> connections = new ConcurrentHashMap<>();
    /** Unique for the app process: the JavaScript pump outlives one screen's listener. */
    private static final AtomicLong NEXT_ID = new AtomicLong(1);
    /** The last refusal JavaScript gave, for the screen's error line. */
    volatile String lastFailure;

    LocalPreviewSocksListener(Bridge bridge) throws IOException {
        this.bridge = bridge;
        this.server = new ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"));
        Thread accept = new Thread(this::acceptLoop, "overdeck-local-preview-accept");
        accept.setDaemon(true);
        accept.start();
    }

    int port() {
        return server.getLocalPort();
    }

    void close() {
        try {
            server.close();
        } catch (IOException ignored) {
        }
        for (Connection connection : connections.values()) connection.close();
        connections.clear();
    }

    /** JavaScript's answer to a connect. */
    void connectResult(String connectionId, boolean ok, String message) {
        Connection connection = connections.get(connectionId);
        if (!ok && message != null) lastFailure = message;
        if (ok) lastFailure = null;
        if (connection != null) connection.answer.complete(ok);
    }

    /** The machine's bytes for the page; completes once they are written to the page's socket. */
    CompletableFuture<Void> write(String connectionId, byte[] bytes) {
        Connection connection = connections.get(connectionId);
        if (connection == null) {
            CompletableFuture<Void> closed = new CompletableFuture<>();
            closed.completeExceptionally(new IOException("closed"));
            return closed;
        }
        return connection.writeToPage(bytes);
    }

    /** The machine closed its side: the page reads what is left, then sees the end. */
    void end(String connectionId) {
        Connection connection = connections.get(connectionId);
        if (connection != null) connection.endToPage();
    }

    private void acceptLoop() {
        while (!server.isClosed()) {
            Socket socket;
            try {
                socket = server.accept();
            } catch (IOException e) {
                break;
            }
            if (connections.size() >= MAX_CONNECTIONS) {
                closeQuietly(socket);
                continue;
            }
            Connection connection = new Connection("c" + NEXT_ID.getAndIncrement(), socket);
            connections.put(connection.id, connection);
            Thread worker = new Thread(connection::serve, "overdeck-local-preview");
            worker.setDaemon(true);
            worker.start();
        }
    }

    private static void closeQuietly(Socket socket) {
        try {
            socket.close();
        } catch (IOException ignored) {
        }
    }

    // ── SOCKS handshakes (pure, for tests) ─────────────────────────────────

    /** A parsed request: the host and port to connect, or the reply that refuses it. */
    static final class Request {
        final String host;
        final int port;
        final boolean socks5;
        final byte[] refusal;

        private Request(String host, int port, boolean socks5, byte[] refusal) {
            this.host = host;
            this.port = port;
            this.socks5 = socks5;
            this.refusal = refusal;
        }

        static Request connect(String host, int port, boolean socks5) {
            return new Request(host, port, socks5, null);
        }

        static Request refuse(byte[] reply) {
            return new Request(null, 0, true, reply);
        }

        byte[] reply(boolean ok) {
            if (socks5) return socks5Reply(ok ? 0 : 1);
            return new byte[] { 0, (byte) (ok ? 0x5a : 0x5b), 0, 0, 0, 0, 0, 0 };
        }
    }

    static byte[] socks5Reply(int code) {
        return new byte[] { 5, (byte) code, 0, 1, 0, 0, 0, 0, 0, 0 };
    }

    static boolean isStandIn(String host) {
        String name = host.toLowerCase(java.util.Locale.ROOT);
        if (name.endsWith(".")) name = name.substring(0, name.length() - 1);
        return STAND_IN_HOST.equals(name);
    }

    /**
     * Reads a SOCKS5 request after its version byte; writes the method choice. Null when the
     * client offered no acceptable method (the reply is already written).
     */
    static Request readSocks5(DataInputStream input, OutputStream output) throws IOException {
        byte[] methods = new byte[input.readUnsignedByte()];
        input.readFully(methods);
        boolean noAuth = false;
        for (byte method : methods) if (method == 0) noAuth = true;
        if (!noAuth) {
            output.write(new byte[] { 5, (byte) 0xff });
            return null;
        }
        output.write(new byte[] { 5, 0 });
        int version = input.readUnsignedByte();
        int command = input.readUnsignedByte();
        input.readUnsignedByte();
        String host;
        int type = input.readUnsignedByte();
        if (type == 1) {
            byte[] address = new byte[4];
            input.readFully(address);
            host = null;
        } else if (type == 4) {
            byte[] address = new byte[16];
            input.readFully(address);
            host = null;
        } else if (type == 3) {
            byte[] name = new byte[input.readUnsignedByte()];
            input.readFully(name);
            host = new String(name, StandardCharsets.US_ASCII);
        } else {
            return Request.refuse(socks5Reply(8));
        }
        int port = input.readUnsignedShort();
        if (version != 5 || command != 1) return Request.refuse(socks5Reply(7));
        // Only the stand-in reaches the machine; an address literal is never proxied here.
        if (host == null || !isStandIn(host)) return Request.refuse(socks5Reply(2));
        return Request.connect(host, port, true);
    }

    /** Reads a SOCKS4 or SOCKS4a request after its version byte. */
    static Request readSocks4(DataInputStream input) throws IOException {
        int command = input.readUnsignedByte();
        int port = input.readUnsignedShort();
        byte[] address = new byte[4];
        input.readFully(address);
        readCString(input);
        // SOCKS4a: 0.0.0.x means a host name follows the user id.
        boolean socks4a = address[0] == 0 && address[1] == 0 && address[2] == 0 && address[3] != 0;
        String host = socks4a ? readCString(input) : null;
        byte[] refused = new byte[] { 0, 0x5b, 0, 0, 0, 0, 0, 0 };
        if (command != 1 || host == null || !isStandIn(host)) return Request.refuse(refused);
        return Request.connect(host, port, false);
    }

    private static String readCString(DataInputStream input) throws IOException {
        StringBuilder text = new StringBuilder();
        while (text.length() <= MAX_SOCKS4_STRING) {
            int next = input.readUnsignedByte();
            if (next == 0) return text.toString();
            text.append((char) next);
        }
        throw new IOException("SOCKS4 string too long");
    }

    // ── Host swap (pure, for tests) ────────────────────────────────────────

    /**
     * Swaps one ASCII string for another of the same length within each chunk, as t3code's
     * {@code T3HostSwap} does. A match split across two chunks is missed; the Host header always
     * arrives whole, and holding bytes back could stall a reply ending in the match's first letters.
     */
    static final class HostSwap {
        private final byte[] from;
        private final byte[] to;

        HostSwap(String from, String to) {
            this.from = from.getBytes(StandardCharsets.US_ASCII);
            this.to = to.getBytes(StandardCharsets.US_ASCII);
            if (this.from.length != this.to.length) throw new IllegalArgumentException("a swap must keep message lengths");
        }

        /** Swaps in place within {@code bytes[0, length)}. */
        void apply(byte[] bytes, int length) {
            int index = 0;
            while (index + from.length <= length) {
                boolean match = true;
                for (int offset = 0; offset < from.length; offset++) {
                    if (bytes[index + offset] != from[offset]) {
                        match = false;
                        break;
                    }
                }
                if (match) {
                    System.arraycopy(to, 0, bytes, index, to.length);
                    index += from.length;
                } else {
                    index++;
                }
            }
        }
    }

    // ── One page connection ─────────────────────────────────────────────────

    private final class Connection {
        final String id;
        final Socket socket;
        final CompletableFuture<Boolean> answer = new CompletableFuture<>();
        /** Writes to the page, one at a time, in order. */
        final ExecutorService writer = Executors.newSingleThreadExecutor((runnable) -> {
            Thread thread = new Thread(runnable, "overdeck-local-preview-write");
            thread.setDaemon(true);
            return thread;
        });
        final HostSwap toServer = new HostSwap(STAND_IN_HOST, "localhost");
        final HostSwap toPage = new HostSwap("localhost", STAND_IN_HOST);
        /** Null until the page's first bytes: true for plain HTTP, false for TLS. */
        volatile Boolean plain;
        volatile boolean closed;

        Connection(String id, Socket socket) {
            this.id = id;
            this.socket = socket;
        }

        void serve() {
            try {
                // A client that stalls mid-handshake is dropped; the tunnel itself has no deadline.
                socket.setSoTimeout(HANDSHAKE_TIMEOUT_MS);
                DataInputStream input = new DataInputStream(socket.getInputStream());
                OutputStream output = socket.getOutputStream();
                int version = input.readUnsignedByte();
                Request request = version == 5 ? readSocks5(input, output) : version == 4 ? readSocks4(input) : null;
                if (request == null) return;
                if (request.refusal != null) {
                    output.write(request.refusal);
                    return;
                }
                bridge.onConnect(id, request.host, request.port);
                boolean ok;
                try {
                    ok = answer.get(CONNECT_RESULT_TIMEOUT_S, TimeUnit.SECONDS);
                } catch (Exception e) {
                    ok = false;
                }
                output.write(request.reply(ok));
                output.flush();
                if (!ok) return;
                socket.setSoTimeout(0);
                pumpFromPage(input);
            } catch (IOException ignored) {
            } finally {
                close();
            }
        }

        private void pumpFromPage(InputStream input) throws IOException {
            byte[] buffer = new byte[CHUNK_BYTES];
            int count;
            while ((count = input.read(buffer)) >= 0) {
                if (count == 0) continue;
                if (plain == null) plain = buffer[0] != 0x16;
                if (plain) toServer.apply(buffer, count);
                bridge.onData(id, buffer, count);
            }
            // The page closed its side; the connection ends (serve's finally closes it).
            bridge.onEnd(id);
        }

        CompletableFuture<Void> writeToPage(byte[] bytes) {
            CompletableFuture<Void> done = new CompletableFuture<>();
            try {
                writer.execute(() -> {
                    try {
                        if (closed) throw new IOException("closed");
                        // The machine answers plain HTTP only after the page spoke first.
                        if (Boolean.TRUE.equals(plain)) toPage.apply(bytes, bytes.length);
                        OutputStream output = socket.getOutputStream();
                        output.write(bytes);
                        output.flush();
                        done.complete(null);
                    } catch (IOException e) {
                        done.completeExceptionally(e);
                        close();
                    }
                });
            } catch (java.util.concurrent.RejectedExecutionException e) {
                done.completeExceptionally(e);
            }
            return done;
        }

        void endToPage() {
            try {
                writer.execute(() -> {
                    try {
                        socket.shutdownOutput();
                    } catch (IOException ignored) {
                    }
                });
            } catch (java.util.concurrent.RejectedExecutionException ignored) {
            }
        }

        void close() {
            if (closed) return;
            closed = true;
            connections.remove(id);
            answer.complete(false);
            closeQuietly(socket);
            writer.shutdown();
        }
    }
}
