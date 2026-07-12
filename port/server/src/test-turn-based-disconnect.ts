// Regression: turn-based mid-game hard disconnect must advance the turn and
// reconnect catchup must replay `startturn`.
//
// Pre-fix: `handlePlayerDisconnect` synthesized a forfeit but MultiGame did
// not call `advanceTurn`, so peers waited on a disconnected player's slot
// until grace expired. Reconnect catchup also omitted `startturn`, leaving
// the client with a stale turn pointer.
//
// Invoke: node --experimental-strip-types --no-warnings src/test-turn-based-disconnect.ts

import * as path from "node:path";
import { WebSocket } from "ws";
import { startServer, type RunningServer } from "./main.ts";

const HOST = "127.0.0.1";
const BALL = (200 * 1500 + 200 * 4 + 0).toString(36).padStart(4, "0");
const MOUSE = (300 * 1500 + 250 * 4 + 0).toString(36).padStart(4, "0");

function tracksDir(): string {
    const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/(?=[A-Za-z]:)/, ""));
    return path.resolve(here, "..", "tracks");
}

class Client {
    name: string;
    ws: WebSocket;
    outSeq = 0;
    received: string[] = [];
    port: number;

    constructor(name: string, port: number) {
        this.name = name;
        this.port = port;
        this.ws = new WebSocket(`ws://${HOST}:${port}/ws`);
        this.ws.on("message", (m) => this.received.push(m.toString()));
    }

    async open(): Promise<void> {
        await new Promise<void>((r) => this.ws.once("open", () => r()));
    }

    send(line: string): void {
        this.ws.send(line);
    }

    sendData(...fields: (string | number)[]): void {
        this.send(`d ${this.outSeq++} ${fields.join("\t")}`);
    }

    sendCommand(verb: string, ...args: string[]): void {
        this.send(`c ${[verb, ...args].join(" ")}`);
    }

    async waitFor(predicate: (s: string) => boolean, label: string, timeoutMs = 5000): Promise<string> {
        return new Promise((resolve, reject) => {
            const t = setTimeout(() => {
                reject(new Error(`[${this.name}] timeout: ${label}`));
            }, timeoutMs);
            const tick = (): void => {
                const idx = this.received.findIndex(predicate);
                if (idx >= 0) {
                    clearTimeout(t);
                    const [s] = this.received.splice(idx, 1);
                    resolve(s);
                    return;
                }
                setTimeout(tick, 20);
            };
            tick();
        });
    }

    async assertNotReceived(predicate: (s: string) => boolean, label: string, windowMs: number): Promise<void> {
        await new Promise<void>((r) => setTimeout(r, windowMs));
        const idx = this.received.findIndex(predicate);
        if (idx >= 0) {
            throw new Error(`[${this.name}] received unexpected (${label}): ${this.received[idx]}`);
        }
    }

    drain(): void {
        this.received = [];
    }

    hardDisconnect(): void {
        this.ws.terminate();
    }

    close(): void {
        try { this.ws.close(); } catch { /* */ }
    }
}

async function login(c: Client): Promise<number> {
    await c.waitFor((s) => s === "h 1", "h 1");
    await c.waitFor((s) => s.startsWith("c crt"), "c crt");
    await c.waitFor((s) => s === "c ctr", "c ctr");
    c.sendCommand("new");
    const idLine = await c.waitFor((s) => s.startsWith("c id "), "c id");
    const playerId = parseInt(idLine.substring(5), 10);
    c.sendData("version", 35);
    await c.waitFor((s) => /^d \d+ status\tlogin$/.test(s), "status login (v)");
    c.sendData("language", "en");
    c.sendData("logintype", "nr");
    await c.waitFor((s) => /^d \d+ status\tlogin$/.test(s), "status login (lt)");
    c.sendData("login");
    await c.waitFor((s) => /^d \d+ basicinfo\t/.test(s), "basicinfo");
    await c.waitFor((s) => /^d \d+ status\tlobbyselect/.test(s), "status lobbyselect");
    return playerId;
}

async function enterMulti(c: Client): Promise<void> {
    c.sendData("lobbyselect", "select", "x");
    await c.waitFor((s) => /^d \d+ status\tlobby\tx/.test(s), "status lobby x");
    await c.waitFor((s) => /^d \d+ lobby\tgamelist\tfull/.test(s), "gamelist full");
}

async function startThreePlayerTurnGame(a: Client, b: Client, c: Client): Promise<void> {
    a.sendData("lobby", "cmpt", "TurnDisc", "-", 0, 3, 2, 3, 3, 60, 0, 1, 0, 0, 1);
    const addLine = await b.waitFor((s) => /^d \d+ lobby\tgamelist\tadd/.test(s), "B gamelist add");
    const gameId = parseInt(addLine.split("\t")[3] ?? "0", 10);
    b.sendData("lobby", "jmpt", String(gameId));
    await b.waitFor((s) => /^d \d+ status\tgame/.test(s), "B status game");
    c.sendData("lobby", "jmpt", String(gameId));
    await c.waitFor((s) => /^d \d+ status\tgame/.test(s), "C status game");
    await a.waitFor((s) => /^d \d+ game\tstart$/.test(s), "A game start");
    await b.waitFor((s) => /^d \d+ game\tstart$/.test(s), "B game start");
    await c.waitFor((s) => /^d \d+ game\tstart$/.test(s), "C game start");
    await a.waitFor((s) => /^d \d+ game\tstarttrack/.test(s), "A starttrack");
    await a.waitFor((s) => /^d \d+ game\tstartturn\t0$/.test(s), "A startturn 0");
    await b.waitFor((s) => /^d \d+ game\tstartturn\t0$/.test(s), "B startturn 0");
    await c.waitFor((s) => /^d \d+ game\tstartturn\t0$/.test(s), "C startturn 0");
}

async function reconnectViaOld(name: string, port: number, playerId: number): Promise<Client> {
    const c = new Client(name, port);
    await c.open();
    await c.waitFor((s) => s === "h 1", "h 1");
    await c.waitFor((s) => s.startsWith("c crt"), "c crt");
    await c.waitFor((s) => s === "c ctr", "c ctr");
    c.sendCommand("old", String(playerId));
    await c.waitFor((s) => s === "c rcok", "c rcok");
    return c;
}

/** Current-turn hard disconnect advances turn to the next eligible slot. */
async function testCurrentTurnDisconnect(port: number): Promise<void> {
    let server: RunningServer | null = null;
    try {
        server = await startServer({ host: HOST, port, tracksDir: tracksDir(), verbose: false });
        console.log("\n[scenario 1] current-turn hard disconnect advances turn");

        const a = new Client("A", port);
        const b = new Client("B", port);
        const c = new Client("C", port);
        await Promise.all([a.open(), b.open(), c.open()]);
        await login(a);
        await login(b);
        await login(c);
        await enterMulti(a);
        await enterMulti(b);
        await enterMulti(c);
        await startThreePlayerTurnGame(a, b, c);

        a.hardDisconnect();
        await new Promise((r) => setTimeout(r, 150));
        await b.waitFor(
            (s) => /^d \d+ game\tendstroke\t0\t\d+\tp$/.test(s),
            "B sees A's disconnect forfeit",
        );
        await b.waitFor((s) => /^d \d+ game\tstartturn\t1$/.test(s), "B startturn 1 after A drop");
        await c.waitFor((s) => /^d \d+ game\tstartturn\t1$/.test(s), "C startturn 1 after A drop");

        c.drain();
        c.sendData("game", "beginstroke", BALL, MOUSE);
        await c.assertNotReceived(
            (s) => /^d \d+ game\tbeginstroke\t2\t/.test(s),
            "C out-of-turn stroke rejected",
            300,
        );

        b.sendData("game", "beginstroke", BALL, MOUSE);
        await b.waitFor((s) => /^d \d+ game\tbeginstroke\t1\t/.test(s), "B sees own stroke");

        b.close();
        c.close();
        console.log("[OK] scenario 1 passed");
    } finally {
        if (server) {
            try { await server.close(); } catch { /* */ }
        }
    }
}

/** Reconnect catchup replays `startturn` so the client turn pointer resyncs. */
async function testReconnectStartturnCatchup(port: number): Promise<void> {
    let server: RunningServer | null = null;
    try {
        server = await startServer({ host: HOST, port, tracksDir: tracksDir(), verbose: false });
        console.log("\n[scenario 2] reconnect catchup includes startturn");

        const a = new Client("A", port);
        const b = new Client("B", port);
        const c = new Client("C", port);
        await Promise.all([a.open(), b.open(), c.open()]);
        const aPlayerId = await login(a);
        await login(b);
        await login(c);
        await enterMulti(a);
        await enterMulti(b);
        await enterMulti(c);
        await startThreePlayerTurnGame(a, b, c);

        a.hardDisconnect();
        await new Promise((r) => setTimeout(r, 150));
        await b.waitFor((s) => /^d \d+ game\tstartturn\t1$/.test(s), "B startturn 1");

        const a2 = await reconnectViaOld("A-recon", port, aPlayerId);
        await a2.waitFor((s) => /^d \d+ game\tresetvoteskip$/.test(s), "A catchup resetvoteskip");
        await a2.waitFor((s) => /^d \d+ game\tstarttrack/.test(s), "A catchup starttrack");
        await a2.waitFor((s) => /^d \d+ game\tstartturn\t1$/.test(s), "A catchup startturn 1");
        await a2.waitFor(
            (s) => /^d \d+ game\tendstroke\t0\t\d+\tp$/.test(s),
            "A catchup replays own disconnect forfeit",
        );

        a2.close();
        b.close();
        c.close();
        console.log("[OK] scenario 2 passed");
    } finally {
        if (server) {
            try { await server.close(); } catch { /* */ }
        }
    }
}

/** Non-current-turn disconnect must not broadcast a new startturn. */
async function testNonCurrentTurnDisconnect(port: number): Promise<void> {
    let server: RunningServer | null = null;
    try {
        server = await startServer({ host: HOST, port, tracksDir: tracksDir(), verbose: false });
        console.log("\n[scenario 3] non-current-turn disconnect preserves turn");

        const a = new Client("A", port);
        const b = new Client("B", port);
        const c = new Client("C", port);
        await Promise.all([a.open(), b.open(), c.open()]);
        await login(a);
        await login(b);
        await login(c);
        await enterMulti(a);
        await enterMulti(b);
        await enterMulti(c);
        await startThreePlayerTurnGame(a, b, c);

        a.sendData("game", "beginstroke", BALL, MOUSE);
        await a.waitFor((s) => /^d \d+ game\tbeginstroke\t0\t/.test(s), "A sees own stroke");
        a.sendData("game", "endstroke", 0, "fff");
        await b.waitFor((s) => /^d \d+ game\tstartturn\t1$/.test(s), "B startturn 1 after A stroke");

        b.drain();
        c.hardDisconnect();
        await new Promise((r) => setTimeout(r, 150));
        await b.waitFor(
            (s) => /^d \d+ game\tendstroke\t2\t\d+\tp$/.test(s),
            "B sees C's disconnect forfeit",
        );
        await b.assertNotReceived(
            (s) => /^d \d+ game\tstartturn\t/.test(s),
            "no startturn churn when non-current player drops",
            300,
        );

        b.sendData("game", "beginstroke", BALL, MOUSE);
        await b.waitFor((s) => /^d \d+ game\tbeginstroke\t1\t/.test(s), "B still holds turn after C drop");

        a.close();
        b.close();
        console.log("[OK] scenario 3 passed");
    } finally {
        if (server) {
            try { await server.close(); } catch { /* */ }
        }
    }
}

async function main(): Promise<void> {
    try {
        await testCurrentTurnDisconnect(4257);
        await testReconnectStartturnCatchup(4258);
        await testNonCurrentTurnDisconnect(4259);
        console.log("\nALL TURN-BASED DISCONNECT PHASES PASSED");
        process.exit(0);
    } catch (err) {
        console.error("FAIL:", err);
        process.exit(1);
    }
}

main();
