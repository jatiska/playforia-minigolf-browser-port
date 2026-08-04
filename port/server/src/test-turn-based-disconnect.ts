// Regression: turn-based rooms must not stall when the current-turn player drops.
//
// MultiGame.handlePlayerDisconnect synthesizes a forfeit on the current hole
// and, when the disconnected player held the turn pointer, advances startturn
// so survivors are not blocked until the 250s grace window expires. Non-current
// disconnects must not churn the turn pointer. Reconnect catchup replays
// startturn so the client resyncs the gate.
//
// Invoke: node --experimental-strip-types --no-warnings src/test-turn-based-disconnect.ts

import * as path from "node:path";
import { WebSocket } from "ws";
import { startServer, type RunningServer } from "./main.ts";

const PORT = 4257;
const HOST = "127.0.0.1";

function tracksDir(): string {
    const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/(?=[A-Za-z]:)/, ""));
    return path.resolve(here, "..", "tracks");
}

class Client {
    name: string;
    ws: WebSocket;
    outSeq = 0;
    received: string[] = [];
    playerId = 0;

    constructor(name: string) {
        this.name = name;
        this.ws = new WebSocket(`ws://${HOST}:${PORT}/ws`);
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
                console.log(`[${this.name}] timed out waiting for ${label}; queue:`, this.received);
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
    terminate(): void {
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
    c.playerId = playerId;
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

async function enterMultiLobby(c: Client): Promise<void> {
    c.sendData("lobbyselect", "select", "x");
    await c.waitFor((s) => /^d \d+ status\tlobby\tx/.test(s), "status lobby x");
    await c.waitFor((s) => /^d \d+ lobby\tgamelist\tfull/.test(s), "gamelist full");
}

async function reconnectViaOld(c: Client, playerId: number): Promise<Client> {
    const r = new Client(c.name + "-re");
    await r.open();
    await r.waitFor((s) => s === "h 1", "h 1");
    await r.waitFor((s) => s.startsWith("c crt"), "c crt");
    await r.waitFor((s) => s === "c ctr", "c ctr");
    r.sendCommand("old", String(playerId));
    await r.waitFor((s) => s === "c rcok", "c rcok");
    r.playerId = playerId;
    return r;
}

async function startThreePlayerTurnGame(a: Client, b: Client, c: Client): Promise<void> {
    a.sendData("lobby", "cmpt", "TurnDisc", "-", 0, 3, 1, 0, 10, 60, 0, 1, 0, 0, 1);
    const addLine = await b.waitFor((s) => /^d \d+ lobby\tgamelist\tadd/.test(s), "B gamelist add");
    const gameId = parseInt(addLine.split("\t")[3] ?? "0", 10);
    await a.waitFor((s) => /^d \d+ status\tgame/.test(s), "A status game");
    b.sendData("lobby", "jmpt", String(gameId));
    await b.waitFor((s) => /^d \d+ status\tgame/.test(s), "B status game");
    c.sendData("lobby", "jmpt", String(gameId));
    await c.waitFor((s) => /^d \d+ status\tgame/.test(s), "C status game");

    await a.waitFor((s) => /^d \d+ game\tstart$/.test(s), "A game start");
    await a.waitFor((s) => /^d \d+ game\tstartturn\t0$/.test(s), "A startturn 0");
    await b.waitFor((s) => /^d \d+ game\tstartturn\t0$/.test(s), "B startturn 0");
    await c.waitFor((s) => /^d \d+ game\tstartturn\t0$/.test(s), "C startturn 0");
}

async function main(): Promise<void> {
    let server: RunningServer | null = null;
    try {
        server = await startServer({ host: HOST, port: PORT, tracksDir: tracksDir(), verbose: false });

        const a = new Client("A");
        const b = new Client("B");
        const c = new Client("C");
        await Promise.all([a.open(), b.open(), c.open()]);
        await login(a);
        await login(b);
        await login(c);
        await enterMultiLobby(a);
        await enterMultiLobby(b);
        await enterMultiLobby(c);

        await startThreePlayerTurnGame(a, b, c);
        console.log("[OK] three-player turn-based game started at turn 0");

        const ball = (200 * 1500 + 200 * 4 + 0).toString(36).padStart(4, "0");
        const mouseA = (300 * 1500 + 250 * 4 + 0).toString(36).padStart(4, "0");
        a.sendData("game", "beginstroke", ball, mouseA);
        await b.waitFor((s) => /^d \d+ game\tbeginstroke\t0\t/.test(s), "B sees A stroke");
        a.sendData("game", "endstroke", 0, "fff");
        await b.waitFor((s) => /^d \d+ game\tstartturn\t1$/.test(s), "B startturn 1 after A");
        console.log("[OK] turn advanced to slot 1");

        // Non-current-turn player (C, slot 2) disconnects — turn must stay on B.
        c.drain();
        a.drain();
        b.drain();
        c.terminate();
        await new Promise((r) => setTimeout(r, 200));
        await a.assertNotReceived(
            (s) => /^d \d+ game\tstartturn\t[^1]$/.test(s),
            "no startturn churn when non-current disconnects",
            400,
        );
        console.log("[OK] non-current disconnect did not advance turn away from slot 1");

        // Current-turn player (B) disconnects — turn must advance past B to A (slot 0).
        b.drain();
        a.drain();
        b.terminate();
        await a.waitFor((s) => /^d \d+ game\tendstroke\t1\t\d+\tp$/.test(s), "A sees B forfeit endstroke");
        await a.waitFor((s) => /^d \d+ game\tstartturn\t0$/.test(s), "A startturn 0 after B drop");
        console.log("[OK] current-turn disconnect advanced turn to slot 0");

        // B reconnects — catchup must replay startturn.
        const bRe = await reconnectViaOld(b, b.playerId);
        await bRe.waitFor((s) => /^d \d+ game\tstartturn\t0$/.test(s), "B catchup startturn");
        console.log("[OK] reconnect catchup replayed startturn");

        a.close();
        bRe.close();
        c.close();
        console.log("\nALL TURN-BASED DISCONNECT PHASES PASSED");
        process.exit(0);
    } catch (err) {
        console.error("FAIL:", err);
        process.exit(1);
    } finally {
        if (server) {
            try { await server.close(); } catch { /* */ }
        }
    }
}

main();
