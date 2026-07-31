// Regression: web Connection reconnect handshake and seq safety.
//
// Server-side stale-outSeq failure mode is documented in
// port/server/src/test-reconnect-stale-outseq.ts; these tests lock the
// client fixes: sendData guard during reconnect, outSeq reset on socket
// open, c old on ctr, seq reset on rcok, seq-mismatch recovery, and
// auto-reconnect on clean server closes (idle timeout / seq kill).
//
// Usage: node --test --experimental-strip-types src/connection.test.ts

import { test, before, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { buildCommand, buildData } from "@minigolf/shared";

class MockCloseEvent extends Event {
    readonly code: number;
    readonly reason: string;
    readonly wasClean: boolean;

    constructor(code: number, reason = "", wasClean = false) {
        super("close");
        this.code = code;
        this.reason = reason;
        this.wasClean = wasClean;
    }
}

class MockWebSocket extends EventTarget {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;

    readyState = MockWebSocket.CONNECTING;
    readonly sent: string[] = [];

    readonly url: string;

    constructor(url: string) {
        super();
        this.url = url;
        sockets.push(this);
    }

    send(data: string): void {
        if (this.readyState !== MockWebSocket.OPEN) return;
        this.sent.push(data);
    }

    close(): void {
        if (this.readyState === MockWebSocket.CLOSED) return;
        this.readyState = MockWebSocket.CLOSED;
        queueMicrotask(() => {
            this.dispatchEvent(new MockCloseEvent(1000, "", true));
        });
    }

    terminate(): void {
        if (this.readyState === MockWebSocket.CLOSED) return;
        this.readyState = MockWebSocket.CLOSED;
        queueMicrotask(() => {
            this.dispatchEvent(new MockCloseEvent(1006, "", false));
        });
    }

    simulateOpen(): void {
        this.readyState = MockWebSocket.OPEN;
        this.dispatchEvent(new Event("open"));
    }

    simulateMessage(data: string): void {
        this.dispatchEvent(new MessageEvent("message", { data }));
    }
}

const sockets: MockWebSocket[] = [];

function latestSocket(): MockWebSocket {
    const ws = sockets.at(-1);
    assert.ok(ws, "expected a mock WebSocket instance");
    return ws;
}

function waitForEvent<T extends Event>(
    target: EventTarget,
    type: string,
    timeoutMs = 2000,
): Promise<T> {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            target.removeEventListener(type, onEvent);
            reject(new Error(`timeout waiting for ${type}`));
        }, timeoutMs);
        const onEvent = (ev: Event): void => {
            clearTimeout(timer);
            resolve(ev as T);
        };
        target.addEventListener(type, onEvent, { once: true });
    });
}

type ConnectionCtor = typeof import("./connection.ts").Connection;
let Connection: ConnectionCtor;

before(async () => {
    if (typeof CloseEvent === "undefined") {
        (globalThis as { CloseEvent?: typeof CloseEvent }).CloseEvent = class extends Event {
            readonly code: number;
            readonly reason: string;
            readonly wasClean: boolean;

            constructor(type: string, init?: { code?: number; reason?: string; wasClean?: boolean }) {
                super(type);
                this.code = init?.code ?? 0;
                this.reason = init?.reason ?? "";
                this.wasClean = init?.wasClean ?? false;
            }
        } as typeof CloseEvent;
    }
    (globalThis as { WebSocket?: typeof MockWebSocket }).WebSocket =
        MockWebSocket as unknown as typeof WebSocket;
    (globalThis as { document?: Document }).document = {
        addEventListener: () => {},
        removeEventListener: () => {},
        visibilityState: "visible",
    } as unknown as Document;
    (globalThis as { window?: Window }).window = {
        setInterval: (fn: () => void, ms: number) => globalThis.setInterval(fn, ms),
        clearInterval: (id: number) => globalThis.clearInterval(id),
        setTimeout: (fn: () => void, ms: number) => globalThis.setTimeout(fn, ms),
        clearTimeout: (id: number) => globalThis.clearTimeout(id),
    } as unknown as Window;

    const mod = await import("./connection.ts");
    Connection = mod.Connection;
});

beforeEach(() => {
    sockets.length = 0;
});

afterEach(() => {
    for (const ws of sockets) {
        try {
            ws.close();
        } catch {
            /* ignore */
        }
    }
});

test("captures savedId from c id and sends c old on reconnect ctr", async () => {
    const conn = new Connection("ws://127.0.0.1/ws");
    const ws1 = latestSocket();
    ws1.simulateOpen();
    ws1.simulateMessage(buildCommand("id", "42"));

    ws1.close();
    await waitForEvent(conn, "reconnecting");

    await new Promise((r) => setTimeout(r, 3100));
    const ws2 = latestSocket();
    assert.notEqual(ws2, ws1);
    ws2.simulateOpen();
    ws2.simulateMessage("c ctr");

    assert.ok(ws2.sent.includes("c old 42"), `expected c old 42, got ${JSON.stringify(ws2.sent)}`);
    conn.close();
});

test("sendData is suppressed until c rcok finishes reconnect", async () => {
    const conn = new Connection("ws://127.0.0.1/ws");
    const ws1 = latestSocket();
    ws1.simulateOpen();
    ws1.simulateMessage(buildCommand("id", "7"));

    ws1.close();
    await waitForEvent(conn, "reconnecting");
    await new Promise((r) => setTimeout(r, 3100));

    const ws2 = latestSocket();
    ws2.simulateOpen();
    ws2.simulateMessage("c ctr");
    assert.equal(conn.isReconnecting, true);

    conn.sendData("game", "beginstroke", "aaaa", "bbbb");
    assert.equal(
        ws2.sent.some((line) => line.startsWith("d ")),
        false,
        "sendData must not emit DATA during reconnect handshake",
    );

    const reconnected = waitForEvent(conn, "reconnected");
    ws2.simulateMessage("c rcok");
    await reconnected;
    assert.equal(conn.isReconnecting, false);

    conn.sendData("game", "beginstroke", "cccc", "dddd");
    assert.equal(ws2.sent.at(-1), buildData(0, "game", "beginstroke", "cccc", "dddd"));
    conn.close();
});

test("reconnect socket open resets outSeq before rcok", async () => {
    const conn = new Connection("ws://127.0.0.1/ws");
    const ws1 = latestSocket();
    ws1.simulateOpen();
    ws1.simulateMessage(buildCommand("id", "9"));
    conn.sendData("version", 35);
    assert.equal(ws1.sent[0], buildData(0, "version", 35));

    ws1.close();
    await waitForEvent(conn, "reconnecting");
    await new Promise((r) => setTimeout(r, 3100));

    const ws2 = latestSocket();
    ws2.simulateOpen();
    ws2.simulateMessage("c ctr");
    const reconnected = waitForEvent(conn, "reconnected");
    ws2.simulateMessage("c rcok");
    await reconnected;

    conn.sendData("ping", "probe");
    assert.equal(ws2.sent.at(-1), buildData(0, "ping", "probe"));
    conn.close();
});

test("seq mismatch drops socket without userClosed so reconnect can run", async () => {
    const conn = new Connection("ws://127.0.0.1/ws");
    const ws1 = latestSocket();
    ws1.simulateOpen();
    ws1.simulateMessage(buildCommand("id", "55"));

    const errPromise = waitForEvent<CustomEvent<{ message: string }>>(conn, "error");
    const reconnectPromise = waitForEvent(conn, "reconnecting");
    ws1.simulateMessage(buildData(9, "status", "lobby"));
    const errEv = await errPromise;
    assert.match(errEv.detail.message, /seq mismatch/);
    await reconnectPromise;
    assert.equal(conn.isReconnecting, true);
    conn.close();
});

test("clean close still schedules reconnect when savedId is set", async () => {
    const conn = new Connection("ws://127.0.0.1/ws");
    const ws1 = latestSocket();
    ws1.simulateOpen();
    ws1.simulateMessage(buildCommand("id", "12"));

    ws1.close();
    const ev = await waitForEvent<CustomEvent<{ attempt: number }>>(conn, "reconnecting");
    assert.equal(ev.detail.attempt, 1);
    conn.close();
});
