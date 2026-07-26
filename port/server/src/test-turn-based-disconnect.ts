// Regression: turn-based rooms must advance the turn pointer when the
// current-turn player hard-disconnects, but must NOT churn the pointer when
// a non-current-turn player drops. Reconnect catchup must replay `startturn`.
//
// Pre-fix: peers blocked waiting for a shot from a grace-period player who
// held the turn; reconnecting clients missed the turn pointer and could not
// shoot even after `c rcok`.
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

async function enterMultiLobby(c: Client): Promise<void> {
    c.sendData("lobbyselect", "select", "x");
    await c.waitFor((s) => /^d \d+ status\tlobby\tx/.test(s), "status lobby x");
    await c.waitFor((s) => /^d \d+ lobby\tgamelist\tfull/.test(s), "gamelist full");
}

async function reconnectViaOld(name: string, playerId: number): Promise<Client> {
    const c = new Client(name);
    await c.open();
    await c.waitFor((s) => s === "h 1", "h 1");
    await c.waitFor((s) => s.startsWith("c crt"), "c crt");
    await c.waitFor((s) => s === "c ctr", "c ctr");
    c.sendCommand("old", String(playerId));
    await c.waitFor((s) => s === "c rcok", "c rcok");
    return c;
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

        const bPlayerId = await login(b);
        await login(a);
        await login(c);
        await enterMultiLobby(a);
        await enterMultiLobby(b);
        await enterMultiLobby(c);

        // 3-player turn-based room.
        a.sendData("lobby", "cmpt", "TurnDisc", "-", 0, 3, 1, 0, 10, 60, 0, 1, 0, 0, 1);
        const addLine = await b.waitFor((s) => /^d \d+ lobby\tgamelist\tadd/.test(s), "B gamelist add");
        const gameId = parseInt(addLine.split("\t")[3] ?? "0", 10);
        b.sendData("lobby", "jmpt", String(gameId));
        c.sendData("lobby", "jmpt", String(gameId));
        await a.waitFor((s) => /^d \d+ game\tstart$/.test(s), "A game start");
        await a.waitFor((s) => /^d \d+ game\tstartturn\t0$/.test(s), "A startturn 0");

        const ball = (200 * 1500 + 200 * 4 + 0).toString(36).padStart(4, "0");
        const mouseA = (300 * 1500 + 250 * 4 + 0).toString(36).padStart(4, "0");

        // A shoots → turn advances to slot 1 (B).
        a.sendData("game", "beginstroke", ball, mouseA);
        await b.waitFor((s) => /^d \d+ game\tbeginstroke\t0\t/.test(s), "B sees A stroke");
        a.sendData("game", "endstroke", 0, "fff");
        await a.waitFor((s) => /^d \d+ game\tstartturn\t1$/.test(s), "A startturn 1");
        await b.waitFor((s) => /^d \d+ game\tstartturn\t1$/.test(s), "B startturn 1");
        await c.waitFor((s) => /^d \d+ game\tstartturn\t1$/.test(s), "C startturn 1");
        console.log("[OK] turn is slot 1 (B)");

        // B (current turn) hard-disconnects → turn must jump to slot 2 (C).
        b.hardDisconnect();
        await new Promise((r) => setTimeout(r, 150));
        await a.waitFor((s) => /^d \d+ game\tendstroke\t1\t/.test(s), "A sees B forfeit");
        await a.waitFor((s) => /^d \d+ game\tstartturn\t2$/.test(s), "A startturn 2 after B drop");
        await c.waitFor((s) => /^d \d+ game\tstartturn\t2$/.test(s), "C startturn 2 after B drop");
        console.log("[OK] current-turn disconnect advanced to slot 2");

        // A (not current turn) hard-disconnects → turn must stay at slot 2.
        a.hardDisconnect();
        await new Promise((r) => setTimeout(r, 150));
        await c.waitFor((s) => /^d \d+ game\tendstroke\t0\t/.test(s), "C sees A forfeit");
        c.drain();
        await c.assertNotReceived(
            (s) => /^d \d+ game\tstartturn\t/.test(s),
            "no spurious startturn after non-current drop",
            400,
        );
        console.log("[OK] non-current-turn disconnect did not churn turn pointer");

        // C (current turn) can still shoot.
        const mouseC = (250 * 1500 + 100 * 4 + 0).toString(36).padStart(4, "0");
        c.sendData("game", "beginstroke", ball, mouseC);
        await c.waitFor((s) => /^d \d+ game\tbeginstroke\t2\t/.test(s), "C sees own stroke");
        console.log("[OK] current-turn player can shoot after peer drop");

        // B reconnects → catchup must replay startturn 2.
        const b2 = await reconnectViaOld("B-recon", bPlayerId);
        await b2.waitFor((s) => /^d \d+ game\tstartturn\t2$/.test(s), "B catchup startturn 2");
        console.log("[OK] reconnect catchup replays startturn");

        a.close();
        b.close();
        c.close();
        b2.close();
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
