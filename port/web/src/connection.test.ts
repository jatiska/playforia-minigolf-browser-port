// Regression: reconnect handshake must not send stale DATA seq numbers.
//
// Pre-fix: the game RAF loop called sendData() while reconnecting, poisoning
// the fresh socket before `c rcok` and tripping server seq-mismatch.
//
// Usage: npm test (in port/web/)

import { test, before, after } from "node:test";
import assert from "node:assert/strict";

type Listener = (ev?: unknown) => void;

class MockWebSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;

    readonly url: string;
    readyState = MockWebSocket.CONNECTING;
    readonly sent: string[] = [];
    private readonly listeners = new Map<string, Listener[]>();

    constructor(url: string) {
        this.url = url;
        queueMicrotask(() => {
            this.readyState = MockWebSocket.OPEN;
            this.emit("open", {});
        });
    }

    addEventListener(type: string, fn: Listener): void {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
    }

    send(data: string): void {
        this.sent.push(data);
    }

    close(): void {
        this.readyState = MockWebSocket.CLOSED;
        this.emit("close", { code: 1006, reason: "", wasClean: false });
    }

    emit(type: string, ev?: unknown): void {
        for (const fn of this.listeners.get(type) ?? []) fn(ev);
    }

    receive(line: string): void {
        this.emit("message", { data: line });
    }
}

const sockets: MockWebSocket[] = [];
const pendingTimeouts: Array<() => void> = [];

function installBrowserMocks(): void {
    (globalThis as { WebSocket?: typeof MockWebSocket }).WebSocket = class extends MockWebSocket {
        constructor(url: string) {
            super(url);
            sockets.push(this);
        }
    } as unknown as typeof MockWebSocket;

    (globalThis as { document?: { addEventListener: () => void; visibilityState: string } }).document = {
        addEventListener: () => {},
        visibilityState: "visible",
    };

    (globalThis as { window?: unknown }).window = {
        setInterval: () => 1,
        clearInterval: () => {},
        setTimeout: (fn: () => void) => {
            pendingTimeouts.push(fn);
            return pendingTimeouts.length;
        },
        clearTimeout: () => {},
    };
}

async function flushAsync(): Promise<void> {
    await new Promise((r) => setImmediate(r));
}

async function runPendingTimeouts(): Promise<void> {
    const fns = pendingTimeouts.splice(0);
    for (const fn of fns) fn();
    await flushAsync();
}

let Connection: typeof import("./connection.ts").Connection;

before(async () => {
    installBrowserMocks();
    ({ Connection } = await import("./connection.ts"));
});

after(() => {
    delete (globalThis as { WebSocket?: unknown }).WebSocket;
    delete (globalThis as { document?: unknown }).document;
    delete (globalThis as { window?: unknown }).window;
});

function latestSocket(): MockWebSocket {
    const ws = sockets.at(-1);
    assert.ok(ws, "expected a mock WebSocket");
    return ws;
}

async function handshake(conn: Connection): Promise<MockWebSocket> {
    await flushAsync();
    const ws = latestSocket();
    ws.receive("h 1");
    ws.receive("c crt 250");
    ws.receive("c ctr");
    conn.sendCommand("new");
    ws.receive("c id 42");
    return ws;
}

test("sendData is suppressed while reconnecting", async () => {
    sockets.length = 0;
    pendingTimeouts.length = 0;
    const conn = new Connection("ws://test/");
    const ws = await handshake(conn);

    ws.close();
    await runPendingTimeouts();
    const ws2 = latestSocket();
    ws2.sent.length = 0;

    conn.sendData("game", "cursor", 1, 2);
    assert.equal(ws2.sent.length, 0, "sendData must be dropped during reconnect");

    ws2.receive("c ctr");
    assert.match(ws2.sent.at(-1) ?? "", /^c old 42$/, "ctr should drive c old with saved id");

    conn.sendData("game", "cursor", 3, 4);
    assert.equal(ws2.sent.filter((l) => l.startsWith("d ")).length, 0, "still blocked before rcok");

    ws2.receive("c rcok");
    conn.sendData("lobbyselect", "select", "x");
    assert.match(ws2.sent.at(-1) ?? "", /^d 0 /, "first post-rcok DATA must be seq 0");
});

test("outSeq resets to 0 when reconnect socket opens", async () => {
    sockets.length = 0;
    pendingTimeouts.length = 0;
    const conn = new Connection("ws://test/");
    const ws = await handshake(conn);

    conn.sendData("version", 35);
    conn.sendData("language", "en");
    assert.match(ws.sent.at(-1) ?? "", /^d 1 /, "baseline outSeq after two sends");

    ws.close();
    await runPendingTimeouts();
    const ws2 = latestSocket();
    ws2.sent.length = 0;

    conn.sendData("game", "cursor", 9, 9);
    assert.equal(ws2.sent.length, 0);

    ws2.receive("c ctr");
    ws2.receive("c rcok");
    conn.sendData("login");
    assert.match(ws2.sent.at(-1) ?? "", /^d 0 login$/, "outSeq counter must reset on reconnect");
});

test("inbound seq mismatch drops socket and schedules reconnect", async () => {
    sockets.length = 0;
    pendingTimeouts.length = 0;
    const conn = new Connection("ws://test/");
    const ws = await handshake(conn);

    let reconnecting = false;
    conn.addEventListener("reconnecting", () => {
        reconnecting = true;
    });

    ws.receive("d 5 status\tlogin");
    await flushAsync();
    assert.equal(reconnecting, true, "abnormal close should schedule reconnect when savedId is set");
});
