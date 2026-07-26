// Regression: Connection must suppress outbound DATA during reconnect handshake,
// reset seq counters on fresh sockets, auto-drive `c old`, and treat inbound seq
// mismatch as recoverable (not a terminal user close).
//
// Usage: node --test --experimental-strip-types src/connection.test.ts

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Connection } from "./connection.ts";
import { buildData } from "@minigolf/shared";

const WS_CONNECTING = 0;
const WS_OPEN = 1;
const WS_CLOSED = 3;

type TimerFn = () => void;

class MockWebSocket extends EventTarget {
    static CONNECTING = WS_CONNECTING;
    static OPEN = WS_OPEN;
    static CLOSED = WS_CLOSED;
    static instances: MockWebSocket[] = [];

    url: string;
    readyState = WS_CONNECTING;
    sent: string[] = [];

    constructor(url: string) {
        super();
        this.url = url;
        MockWebSocket.instances.push(this);
    }

    send(data: string): void {
        if (this.readyState !== WS_OPEN) return;
        this.sent.push(data);
    }

    close(): void {
        this.readyState = WS_CLOSED;
        this.dispatchEvent(new Event("close"));
    }

    simulateOpen(): void {
        this.readyState = WS_OPEN;
        this.dispatchEvent(new Event("open"));
    }

    simulateMessage(line: string): void {
        const ev = new Event("message") as MessageEvent;
        Object.defineProperty(ev, "data", { value: line });
        this.dispatchEvent(ev);
    }

    simulateClose(code = 1000, wasClean = true): void {
        this.readyState = WS_CLOSED;
        const ev = new Event("close") as CloseEvent;
        Object.defineProperty(ev, "code", { value: code });
        Object.defineProperty(ev, "wasClean", { value: wasClean });
        this.dispatchEvent(ev);
    }
}

function latestWs(): MockWebSocket {
    const ws = MockWebSocket.instances[MockWebSocket.instances.length - 1];
    assert.ok(ws, "expected a mock WebSocket instance");
    return ws;
}

let pendingTimeout: TimerFn | null = null;
const saved = {
    WebSocket: globalThis.WebSocket,
    document: globalThis.document,
    window: globalThis.window,
};

beforeEach(() => {
    MockWebSocket.instances = [];
    pendingTimeout = null;
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    globalThis.document = {
        addEventListener: () => {},
        removeEventListener: () => {},
    } as Document;
    globalThis.window = {
        setInterval: () => 1,
        clearInterval: () => {},
        setTimeout: (cb: TimerFn) => {
            pendingTimeout = cb;
            return 1;
        },
        clearTimeout: () => {
            pendingTimeout = null;
        },
    } as unknown as Window & typeof globalThis;
});

afterEach(() => {
    globalThis.WebSocket = saved.WebSocket;
    globalThis.document = saved.document;
    globalThis.window = saved.window;
});

function flushReconnectTimer(): void {
    const cb = pendingTimeout;
    pendingTimeout = null;
    cb?.();
}

async function openWithId(conn: Connection, id = "42"): Promise<MockWebSocket> {
    const ws = latestWs();
    const opened = new Promise<void>((resolve) => conn.addEventListener("open", () => resolve(), { once: true }));
    ws.simulateOpen();
    await opened;
    ws.simulateMessage(`c id ${id}`);
    return ws;
}

test("sendData is suppressed while reconnecting", async () => {
    const conn = new Connection("ws://test/ws");
    const ws0 = await openWithId(conn);
    ws0.simulateClose(1000, true);
    flushReconnectTimer();
    const ws1 = latestWs();
    ws1.simulateOpen();

    assert.equal(conn.isReconnecting, true);
    conn.sendData("game", "cursor", 1, 2);
    assert.equal(ws1.sent.length, 0, "outbound DATA must wait for c rcok");
});

test("reconnect open zeroes outSeq before rcok", async () => {
    const conn = new Connection("ws://test/ws");
    const ws0 = await openWithId(conn);
    conn.sendData("lobby", "ping");
    assert.ok(ws0.sent.some((l) => l.startsWith("d 0 ")));

    ws0.simulateClose(1000, true);
    flushReconnectTimer();
    const ws1 = latestWs();
    ws1.simulateOpen();

    // Slip through the reconnecting guard by calling send directly — outSeq
    // must still be 0 on the fresh socket.
    conn.send(buildData(0, "game", "cursor", 9, 9));
    assert.ok(ws1.sent.some((l) => l.startsWith("d 0 game\tcursor\t9\t9")));
});

test("ctr during reconnect auto-sends c old and rcok resets seq counters", async () => {
    const conn = new Connection("ws://test/ws");
    const ws0 = await openWithId(conn, "77");
    conn.sendData("version", 35);
    assert.ok(ws0.sent.some((l) => l.startsWith("d 0 version")));

    ws0.simulateClose(1000, true);
    flushReconnectTimer();
    const ws1 = latestWs();
    ws1.simulateOpen();
    ws1.simulateMessage("c ctr");
    assert.ok(ws1.sent.includes("c old 77"), "reconnect handshake must drive c old");

    const reconnected = new Promise<void>((resolve) =>
        conn.addEventListener("reconnected", () => resolve(), { once: true }),
    );
    ws1.simulateMessage("c rcok");
    await reconnected;

    assert.equal(conn.isReconnecting, false);
    ws1.sent.length = 0;
    conn.sendData("version", 35);
    assert.ok(ws1.sent.some((l) => l.startsWith("d 0 version")));
});

test("inbound seq mismatch schedules reconnect instead of terminal close", async () => {
    const conn = new Connection("ws://test/ws");
    const ws0 = await openWithId(conn);
    conn.sendData("version", 35);

    const reconnecting = new Promise<void>((resolve) =>
        conn.addEventListener("reconnecting", () => resolve(), { once: true }),
    );
    ws0.simulateMessage("d 9 status\tlogin");
    await reconnecting;

    assert.equal(conn.isReconnecting, true);
    let closed = false;
    conn.addEventListener("close", () => {
        closed = true;
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(closed, false, "seq mismatch must not surface terminal close before reconnect exhausts");
});
