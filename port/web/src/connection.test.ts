// Regression: Connection reconnect handshake must not send stale DATA seq.
//
// The game RAF loop keeps calling sendData() while the reconnect socket is
// OPEN but before `c rcok`. A fresh server socket expects inbound DATA seq 0;
// anything else trips seq-mismatch and kills recovery.
//
// Usage: npm test (in port/web)

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

type WsHandler = (ev: { data?: string; code?: number; reason?: string; wasClean?: boolean }) => void;

class MockWebSocket {
    static OPEN = 1;
    static CLOSED = 3;
    readyState = 0;
    private handlers: Record<string, WsHandler[]> = {};

    addEventListener(type: string, handler: WsHandler): void {
        (this.handlers[type] ??= []).push(handler);
    }

    send(_data: string): void {
        // tracked by TrackedMockWebSocket
    }

    close(): void {
        this.readyState = MockWebSocket.CLOSED;
        this.emit("close", { code: 1000, reason: "", wasClean: true });
    }

    emit(type: string, ev: { data?: string; code?: number; reason?: string; wasClean?: boolean } = {}): void {
        for (const h of this.handlers[type] ?? []) h(ev);
    }

    simulateOpen(): void {
        this.readyState = MockWebSocket.OPEN;
        this.emit("open", {});
    }
}

let lastWs: MockWebSocket | null = null;
const sentLines: string[] = [];

class TrackedMockWebSocket extends MockWebSocket {
    override send(data: string): void {
        sentLines.push(data);
    }
}

function installGlobals(): void {
    globalThis.WebSocket = class extends TrackedMockWebSocket {
        constructor(..._args: unknown[]) {
            super();
            lastWs = this;
        }
    } as unknown as typeof WebSocket;
    (globalThis as { document?: Document }).document = {
        addEventListener: () => {},
        removeEventListener: () => {},
    } as Document;
    (globalThis as { window?: Window }).window = {
        setTimeout: (fn: () => void) => {
            fn();
            return 1;
        },
        clearTimeout: () => {},
        setInterval: () => 1,
        clearInterval: () => {},
    } as Window;
}

installGlobals();

const { Connection } = await import("./connection.ts");

beforeEach(() => {
    sentLines.length = 0;
    lastWs = null;
    installGlobals();
});

afterEach(() => {
    // leave globals installed for subsequent tests
});

function feedLine(conn: InstanceType<typeof Connection>, line: string): void {
    lastWs?.emit("message", { data: line });
}

test("sendData is suppressed until c rcok finishes reconnect handshake", () => {
    const conn = new Connection("ws://test/ws");
    lastWs?.simulateOpen();

    feedLine(conn, "c id 42");
    sentLines.length = 0;

    lastWs?.close();
    assert.equal(conn.isReconnecting, true);

    lastWs?.simulateOpen();
    conn.sendData("game", "cursor", 10, 20);
    assert.equal(sentLines.length, 0, "sendData must not fire during reconnect");

    feedLine(conn, "c ctr");
    assert.ok(sentLines.some((l) => l === "c old 42"), "reconnect should send c old on ctr");

    feedLine(conn, "c rcok");
    assert.equal(conn.isReconnecting, false);

    conn.sendData("game", "cursor", 30, 40);
    assert.ok(
        sentLines.some((l) => l.startsWith("d 0 game\tcursor\t30\t40")),
        "first post-rcok DATA must use seq 0",
    );
});

test("outSeq resets when reconnect socket opens", () => {
    const conn = new Connection("ws://test/ws");
    lastWs?.simulateOpen();

    feedLine(conn, "c id 7");
    for (let i = 0; i < 5; i++) {
        conn.sendData("lobbyselect", "select", "x");
    }
    sentLines.length = 0;

    lastWs?.close();
    lastWs?.simulateOpen();

    feedLine(conn, "c ctr");
    feedLine(conn, "c rcok");
    conn.sendData("ping", "test");
    assert.ok(sentLines.some((l) => l.startsWith("d 0 ")), `expected seq 0, got: ${sentLines.join(", ")}`);
});

test("clean server close still schedules reconnect when login completed", () => {
    const conn = new Connection("ws://test/ws");
    lastWs?.simulateOpen();
    feedLine(conn, "c id 99");

    let reconnecting = false;
    conn.addEventListener("reconnecting", () => {
        reconnecting = true;
    });

    lastWs?.emit("close", { code: 1000, reason: "", wasClean: true });
    assert.equal(reconnecting, true, "clean close with savedId must still reconnect");
});

test("inbound seq mismatch schedules reconnect instead of hard logout", () => {
    const conn = new Connection("ws://test/ws");
    lastWs?.simulateOpen();
    feedLine(conn, "c id 11");
    feedLine(conn, "d 0 status\tlobbyselect");

    let errored = false;
    conn.addEventListener("error", () => {
        errored = true;
    });

    feedLine(conn, "d 5 status\tlogin");
    assert.equal(errored, true);
    assert.equal(conn.isReconnecting, true, "seq mismatch must walk reconnect path, not userClosed logout");
});
