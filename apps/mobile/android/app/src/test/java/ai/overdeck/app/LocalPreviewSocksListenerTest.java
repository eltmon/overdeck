package ai.overdeck.app;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.DataInputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;

/** PAN-6051 WI-19: the Open on this device SOCKS listener's handshakes, refusals and host swap. */
public class LocalPreviewSocksListenerTest {
    private static byte[] socks5Connect(int type, byte[] address, int port) {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        out.write(2);
        out.write(0);
        out.write(1);
        out.write(5);
        out.write(1);
        out.write(0);
        out.write(type);
        if (type == 3) out.write(address.length);
        out.write(address, 0, address.length);
        out.write(port >> 8);
        out.write(port & 0xff);
        return out.toByteArray();
    }

    private static LocalPreviewSocksListener.Request readSocks5(byte[] request) throws Exception {
        return LocalPreviewSocksListener.readSocks5(new DataInputStream(new ByteArrayInputStream(request)), new ByteArrayOutputStream());
    }

    @Test
    public void acceptsTheStandInHostOverSocks5() throws Exception {
        LocalPreviewSocksListener.Request request = readSocks5(socks5Connect(3, "ovdk.test".getBytes(StandardCharsets.US_ASCII), 5173));
        assertNull(request.refusal);
        assertEquals("ovdk.test", request.host);
        assertEquals(5173, request.port);
        assertArrayEquals(new byte[] { 5, 0, 0, 1, 0, 0, 0, 0, 0, 0 }, request.reply(true));
        assertArrayEquals(new byte[] { 5, 1, 0, 1, 0, 0, 0, 0, 0, 0 }, request.reply(false));
    }

    @Test
    public void refusesEveryOtherDestination() throws Exception {
        byte[] notAllowed = LocalPreviewSocksListener.socks5Reply(2);
        assertArrayEquals(notAllowed, readSocks5(socks5Connect(3, "example.com".getBytes(StandardCharsets.US_ASCII), 443)).refusal);
        assertArrayEquals(notAllowed, readSocks5(socks5Connect(3, "localhost".getBytes(StandardCharsets.US_ASCII), 5173)).refusal);
        assertArrayEquals(notAllowed, readSocks5(socks5Connect(1, new byte[] { 127, 0, 0, 1 }, 5173)).refusal);
        assertArrayEquals(notAllowed, readSocks5(socks5Connect(4, new byte[16], 5173)).refusal);
    }

    @Test
    public void acceptsTheStandInOverSocks4aAndRefusesAnAddress() throws Exception {
        ByteArrayOutputStream socks4a = new ByteArrayOutputStream();
        socks4a.write(new byte[] { 1, 0x14, 0x35, 0, 0, 0, 1, 'u', 0 });
        socks4a.write("ovdk.test".getBytes(StandardCharsets.US_ASCII));
        socks4a.write(0);
        LocalPreviewSocksListener.Request request = LocalPreviewSocksListener.readSocks4(new DataInputStream(new ByteArrayInputStream(socks4a.toByteArray())));
        assertEquals(5173, request.port);
        assertArrayEquals(new byte[] { 0, 0x5a, 0, 0, 0, 0, 0, 0 }, request.reply(true));
        byte[] socks4 = new byte[] { 1, 0x14, 0x35, 127, 0, 0, 1, 0 };
        assertNotNull(LocalPreviewSocksListener.readSocks4(new DataInputStream(new ByteArrayInputStream(socks4))).refusal);
    }

    @Test
    public void swapsTheHostWithinAChunkAndKeepsItsLength() {
        LocalPreviewSocksListener.HostSwap swap = new LocalPreviewSocksListener.HostSwap("ovdk.test", "localhost");
        byte[] head = "GET / HTTP/1.1\r\nHost: ovdk.test:5173\r\nReferer: http://ovdk.test:5173/a\r\n\r\n".getBytes(StandardCharsets.US_ASCII);
        int length = head.length;
        swap.apply(head, length);
        assertEquals("GET / HTTP/1.1\r\nHost: localhost:5173\r\nReferer: http://localhost:5173/a\r\n\r\n", new String(head, StandardCharsets.US_ASCII));
        byte[] partial = "Host: ovdk.te".getBytes(StandardCharsets.US_ASCII);
        swap.apply(partial, partial.length);
        assertEquals("Host: ovdk.te", new String(partial, StandardCharsets.US_ASCII));
    }

    @Test
    public void relaysAConnectionThroughTheBridgeWithTheHostSwapped() throws Exception {
        BlockingQueue<String> connects = new LinkedBlockingQueue<>();
        BlockingQueue<String> data = new LinkedBlockingQueue<>();
        LocalPreviewSocksListener listener = new LocalPreviewSocksListener(new LocalPreviewSocksListener.Bridge() {
            @Override
            public void onConnect(String connectionId, String host, int port) {
                connects.add(connectionId + " " + host + ":" + port);
            }

            @Override
            public void onData(String connectionId, byte[] bytes, int length) {
                data.add(new String(bytes, 0, length, StandardCharsets.US_ASCII));
            }

            @Override
            public void onEnd(String connectionId) {
                data.add("<end>");
            }
        });
        try (Socket client = new Socket(InetAddress.getByName("127.0.0.1"), listener.port())) {
            OutputStream out = client.getOutputStream();
            InputStream in = client.getInputStream();
            out.write(new byte[] { 5, 1, 0 });
            byte[] method = new byte[2];
            new DataInputStream(in).readFully(method);
            assertArrayEquals(new byte[] { 5, 0 }, method);
            byte[] request = socks5Connect(3, "ovdk.test".getBytes(StandardCharsets.US_ASCII), 5173);
            out.write(request, 3, request.length - 3);
            String connect = connects.poll(5, TimeUnit.SECONDS);
            assertNotNull(connect);
            String connectionId = connect.split(" ")[0];
            assertEquals("ovdk.test:5173", connect.split(" ")[1]);
            listener.connectResult(connectionId, true, null);
            byte[] reply = new byte[10];
            new DataInputStream(in).readFully(reply);
            assertEquals(0, reply[1]);
            out.write("GET / HTTP/1.1\r\nHost: ovdk.test:5173\r\n\r\n".getBytes(StandardCharsets.US_ASCII));
            assertEquals("GET / HTTP/1.1\r\nHost: localhost:5173\r\n\r\n", data.poll(5, TimeUnit.SECONDS));
            listener.write(connectionId, "HTTP/1.1 302 Found\r\nLocation: http://localhost:5173/login\r\n\r\n".getBytes(StandardCharsets.US_ASCII)).get(5, TimeUnit.SECONDS);
            byte[] response = new byte[61];
            new DataInputStream(in).readFully(response);
            assertEquals("HTTP/1.1 302 Found\r\nLocation: http://ovdk.test:5173/login\r\n\r\n", new String(response, StandardCharsets.US_ASCII));
            listener.end(connectionId);
            assertTrue(in.read() == -1);
        } finally {
            listener.close();
        }
    }
}
