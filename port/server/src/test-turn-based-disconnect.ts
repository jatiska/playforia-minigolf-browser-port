// Regression: turn-based rooms must not stall when the current-turn player
// hard-disconnects, and reconnect catchup must replay the turn pointer.
// Non-current-turn drops must not churn `startturn`.
//
//   1. Current-turn hard disconnect → `startturn` advances to the next slot.
//   2. Reconnect catchup replays `startturn` for the live turn pointer.
//   3. Non-current-turn disconnect leaves `startturn` unchanged.
//
// Usage: node --experimental-strip-types --no-warnings src/test-turn-based-disconnect.ts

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
                console.log(`[${this.name}] timed out waiting for ${label}; queue:`, this.received.slice(0, 12));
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
        try { this.ws.terminate(); } catch { /* */ }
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
    const id = parseInt(idLine.substring(5), 10);
    c.sendData("version", 35);
    await c.waitFor((s) => /^d \d+ status\tlogin$/.test(s), "status login (v)");
    c.sendData("language", "en");
    c.sendData("logintype", "nr");
    await c.waitFor((s) => /^d \d+ status\tlogin$/.test(s), "status login (lt)");
    c.sendData("login");
    await c.waitFor((s) => /^d \d+ basicinfo\t/.test(s), "basicinfo");
    await c.waitFor((s) => /^d \d+ status\tlobbyselect/.test(s), "status lobbyselect");
    return id;
}

async function enterMultiLobby(c: Client): Promise<void> {
    c.sendData("lobbyselect", "select", "x");
    await c.waitFor((s) => /^d \d+ status\tlobby\tx/.test(s), "status lobby x");
    await c.waitFor((s) => /^d \d+ lobby\tusers/.test(s), "lobby users");
    await c.waitFor((s) => /^d \d+ lobby\townjoin/.test(s), "lobby ownjoin");
    await c.waitFor((s) => /^d \d+ lobby\tgamelist\tfull/.test(s), "gamelist full");
}

async function main(): Promise<void> {
    let server: RunningServer | null = null;
    try {
        server = await startServer({ host: HOST, port: PORT, tracksDir: tracksDir(), verbose: false });
        console.log("[server] up");

        const a = new Client("A");
        const b = new Client("B");
        const c = new Client("C");
        await Promise.all([a.open(), b.open(), c.open()]);

        const playerIdA = await login(a);
        await login(b);
        await login(c);
        await enterMultiLobby(a);
        await enterMultiLobby(b);
        await enterMultiLobby(c);

        // 3-player turn-based room.
        a.sendData("lobby", "cmpt", "TurnDisc", "-", 0, 3, 1, 0, 10, 60, 0, 1, 0, 0, 1);
        const addLine = await b.waitFor(
            (s) => /^d \d+ lobby\tgamelist\tadd/.test(s),
            "B sees gamelist add",
        );
        const gameId = parseInt(addLine.split("\t")[3] ?? "0", 10);
        await a.waitFor((s) => /^d \d+ status\tgame/.test(s), "A status game");
        b.sendData("lobby", "jmpt", String(gameId));
        await b.waitFor((s) => /^d \d+ status\tgame/.test(s), "B status game");
        c.sendData("lobby", "jmpt", String(gameId));
        await c.waitFor((s) => /^d \d+ status\tgame/.test(s), "C status game");

        await a.waitFor((s) => /^d \d+ game\tstart$/.test(s), "A game start");
        await a.waitFor((s) => /^d \d+ game\tstarttrack/.test(s), "A starttrack");
        await a.waitFor((s) => /^d \d+ game\tstartturn\t0$/.test(s), "A startturn 0");
        await b.waitFor((s) => /^d \d+ game\tstartturn\t0$/.test(s), "B startturn 0");
        await c.waitFor((s) => /^d \d+ game\tstartturn\t0$/.test(s), "C startturn 0");
        console.log("[OK] turn-based game started at startturn 0");

        // Phase 1: current-turn player (A, slot 0) hard-disconnects.
        a.terminate();
        await new Promise((r) => setTimeout(r, 200));
        await b.waitFor((s) => /^d \d+ game\tendstroke\t0\t/.test(s), "B sees A forfeit endstroke");
        await b.waitFor((s) => /^d \d+ game\tstartturn\t1$/.test(s), "B startturn 1 after A drop");
        await c.waitFor((s) => /^d \d+ game\tstartturn\t1$/.test(s), "C startturn 1 after A drop");
        console.log("[OK] current-turn hard disconnect advanced startturn to slot 1");

        // Phase 2: A reconnects; catchup must replay the live turn pointer.
        const a2 = new Client("A2");
        await a2.open();
        await a2.waitFor((s) => s === "h 1", "h 1 (reconnect)");
        await a2.waitFor((s) => s.startsWith("c crt"), "crt (reconnect)");
        await a2.waitFor((s) => s === "c ctr", "ctr (reconnect)");
        a2.sendCommand("old", String(playerIdA));
        const rc = await a2.waitFor((s) => s.startsWith("c rc"), "rcok/rcf");
        if (rc !== "c rcok") {
            throw new Error(`expected c rcok but got ${rc}`);
        }
        await a2.waitFor((s) => /^d \d+ game\tresetvoteskip$/.test(s), "A catchup resetvoteskip");
        await a2.waitFor((s) => /^d \d+ game\tstarttrack\t/.test(s), "A catchup starttrack");
        const catchupTurn = await a2.waitFor(
            (s) => /^d \d+ game\tstartturn\t1$/.test(s),
            "A catchup startturn 1",
        );
        if (!catchupTurn) {
            throw new Error("reconnect catchup missing startturn replay");
        }
        console.log("[OK] reconnect catchup replays startturn for live pointer");

        // Phase 3: non-current-turn player (C, slot 2) drops — turn must stay at 1.
        b.drain();
        c.terminate();
        await new Promise((r) => setTimeout(r, 200));
        await b.waitFor((s) => /^d \d+ game\tendstroke\t2\t/.test(s), "B sees C forfeit endstroke");
        await b.assertNotReceived(
            (s) => /^d \d+ game\tstartturn\t2$/.test(s),
            "no startturn churn after non-current drop",
            400,
        );
        await b.assertNotReceived(
            (s) => /^d \d+ game\tstartturn\t0$/.test(s),
            "no startturn rewind after non-current drop",
            100,
        );
        console.log("[OK] non-current-turn disconnect did not churn startturn");

        a2.close();
        b.close();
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
