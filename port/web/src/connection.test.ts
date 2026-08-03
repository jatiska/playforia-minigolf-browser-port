// Regression: web Connection reconnect handshake must not poison seq counters.
//
// Fixes from PR #70:
//   - sendData() is a no-op while reconnecting (server expects seq 0 until rcok)
//   - outSeq resets to 0 when the reconnect socket opens
//   - `c ctr` during reconnect drives `c old <savedId>`
//   - inbound seq mismatch drops the socket without userClosed (grace reconnect)
//   - clean server closes (idle timeout) still schedule reconnect when savedId exists
//
// Usage: node --test --experimental-strip-types src/connection.test.ts

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { buildData } from "@minigolf/shared";

type WsListener = (ev: Event) => void;

if (typeof globalThis.CloseEvent === "undefined") {
    globalThis.CloseEvent = class extends Event {
        readonly code: number;
        readonly reason: string;
        readonly wasClean: boolean;
        constructor(type: string, init: { code?: number; reason?: string; wasClean?: boolean } = {}) {
            super(type);
            this.code = init.code ?? 0;
            this.reason = init.reason ?? "";
            this.wasClean = init.wasClean ?? false;
        }
    } as unknown as typeof CloseEvent;
}

if (typeof globalThis.MessageEvent === "undefined") {
    globalThis.MessageEvent = class extends Event {
        readonly data: string;
        constructor(type: string, init: { data?: string } = {}) {
            super(type);
            this.data = init.data ?? "";
        }
    } as unknown as typeof MessageEvent;
}

class MockWebSocket extends EventTarget {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;

    readyState = MockWebSocket.CONNECTING;
    readonly sent: string[] = [];
    private listeners: Record<string, WsListener[]> = {};

    readonly url: string;

    constructor(url: string) {
        super();
        this.url = url;
        setTimeout(() => this.emitOpen(), 0);
    }

    addEventListener(type: string, listener: WsListener): void {
        if (!this.listeners[type]) this.listeners[type] = [];
        this.listeners[type].push(listener);
    }

    removeEventListener(type: string, listener: WsListener): void {
        const arr = this.listeners[type];
        if (!arr) return;
        const idx = arr.indexOf(listener);
        if (idx >= 0) arr.splice(idx, 1);
    }

    send(line: string): void {
        if (this.readyState !== MockWebSocket.OPEN) return;
        this.sent.push(line);
    }

    close(): void {
        if (this.readyState === MockWebSocket.CLOSED) return;
        this.readyState = MockWebSocket.CLOSED;
        const ev = new CloseEvent("close", { code: 1000, reason: "", wasClean: true });
        for (const fn of this.listeners.close ?? []) fn(ev);
    }

    receive(line: string): void {
        const ev = new MessageEvent("message", { data: line });
        for (const fn of this.listeners.message ?? []) fn(ev);
    }

    private emitOpen(): void {
        this.readyState = MockWebSocket.OPEN;
        const ev = new Event("open");
        for (const fn of this.listeners.open ?? []) fn(ev);
    }
}

let wsInstances: MockWebSocket[] = [];
let timeoutQueue: Array<() => void> = [];

function drainWindowTimeouts(): void {
    while (timeoutQueue.length > 0) {
        const fn = timeoutQueue.shift();
        fn?.();
    }
}

async function flushAsync(): Promise<void> {
    await new Promise<void>((r) => setTimeout(r, 0));
    drainWindowTimeouts();
    await new Promise<void>((r) => setTimeout(r, 0));
}

function installBrowserMocks(): void {
    wsInstances = [];
    timeoutQueue = [];

    globalThis.WebSocket = class extends MockWebSocket {
        constructor(url: string) {
            super(url);
            wsInstances.push(this);
        }
    } as unknown as typeof WebSocket;

    globalThis.document = {
        visibilityState: "visible",
        addEventListener: () => {},
        removeEventListener: () => {},
    } as unknown as Document;

    let timerId = 1;
    globalThis.window = {
        setTimeout: (fn: () => void, _ms?: number) => {
            timeoutQueue.push(fn);
            return timerId++;
        },
        clearTimeout: () => {},
        setInterval: () => 0,
        clearInterval: () => {},
    } as unknown as Window & typeof globalThis;
}

async function loadConnection(): Promise<typeof import("./connection.ts").Connection> {
    installBrowserMocks();
    const mod = await import("./connection.ts");
    return mod.Connection;
}

function loginHandshake(ws: MockWebSocket): void {
    ws.receive("h 1");
    ws.receive("c crt 250");
    ws.receive("c ctr");
    ws.receive("c id 42");
}

beforeEach(() => {
    installBrowserMocks();
});

afterEach(() => {
    wsInstances = [];
    timeoutQueue = [];
});

test("sendData is suppressed while reconnecting", async () => {
    const Connection = await loadConnection();
    const conn = new Connection("ws://test/ws");
    await flushAsync();
    const ws = wsInstances[0];
    loginHandshake(ws);

    ws.close();
    await flushAsync();
    const reconnectWs = wsInstances[1];
    assert.ok(reconnectWs, "reconnect socket should open");
    reconnectWs.receive("c ctr");

    conn.sendData("game", "cursor", 1, 2);
    assert.equal(reconnectWs.sent.length, 1);
    assert.equal(reconnectWs.sent[0], "c old 42");

    reconnectWs.receive("c rcok");
    conn.sendData("lobbyselect", "select", "x");
    assert.ok(
        reconnectWs.sent.some((s) => s.startsWith("d 0 ")),
        "sendData after rcok should emit seq 0",
    );
});

test("outSeq resets to 0 when reconnect socket opens", async () => {
    const Connection = await loadConnection();
    const conn = new Connection("ws://test/ws");
    await flushAsync();
    const ws = wsInstances[0];
    loginHandshake(ws);

    conn.sendData("version", 35);
    conn.sendData("language", "en");
    assert.equal(ws.sent.filter((s) => s.startsWith("d ")).length, 2);

    ws.close();
    await flushAsync();
    const reconnectWs = wsInstances[1];
    reconnectWs.receive("c ctr");
    reconnectWs.receive("c rcok");

    conn.sendData("login");
    const dataLine = reconnectWs.sent.find((s) => s.startsWith("d "));
    assert.ok(dataLine?.startsWith("d 0 "), `expected seq 0 after reconnect open, got ${dataLine}`);
});

test("c ctr during reconnect sends c old with savedId", async () => {
    const Connection = await loadConnection();
    const conn = new Connection("ws://test/ws");
    await flushAsync();
    const ws = wsInstances[0];
    loginHandshake(ws);

    ws.close();
    await flushAsync();
    const reconnectWs = wsInstances[1];
    reconnectWs.receive("c ctr");

    assert.ok(reconnectWs.sent.includes("c old 42"));
    void conn;
});

test("inbound seq mismatch drops socket without blocking reconnect", async () => {
    const Connection = await loadConnection();
    const conn = new Connection("ws://test/ws");
    await flushAsync();
    const ws = wsInstances[0];
    loginHandshake(ws);

    ws.receive(buildData(99, "status", "lobbyselect"));
    assert.equal(ws.readyState, MockWebSocket.CLOSED);

    await flushAsync();
    const reconnectWs = wsInstances[1];
    assert.ok(reconnectWs, "seq mismatch should schedule reconnect");
    reconnectWs.receive("c ctr");
    assert.equal(reconnectWs.sent[0], "c old 42");
    void conn;
});

test("clean close with savedId still schedules reconnect", async () => {
    const Connection = await loadConnection();
    const conn = new Connection("ws://test/ws");
    await flushAsync();
    const ws = wsInstances[0];
    loginHandshake(ws);

    let reconnecting = false;
    conn.addEventListener("reconnecting", () => {
        reconnecting = true;
    });

    ws.close();
    await flushAsync();
    assert.ok(reconnecting, "clean close after login should enter reconnect");
    assert.ok(wsInstances[1], "fresh socket should be created");
    void conn;
});

test("rcok resets inSeq and emits reconnected", async () => {
    const Connection = await loadConnection();
    const conn = new Connection("ws://test/ws");
    await flushAsync();
    const ws = wsInstances[0];
    loginHandshake(ws);
    ws.receive(buildData(0, "basicinfo", "x"));

    let reconnected = false;
    conn.addEventListener("reconnected", () => {
        reconnected = true;
    });

    ws.close();
    await flushAsync();
    const reconnectWs = wsInstances[1];
    reconnectWs.receive("c ctr");
    reconnectWs.receive("c rcok");

    assert.ok(reconnected);
    assert.equal(conn.isReconnecting, false);

    reconnectWs.receive(buildData(0, "status", "lobbyselect"));
    assert.equal(conn.isReconnecting, false);
});
