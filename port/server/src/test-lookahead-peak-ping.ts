// Regression: stroke lookahead must size from peakPingMs, not avgPingMs.
//
// A connection with a low EWMA but a recent jitter spike needs the spike's
// headroom in apply_tick lookahead. Using avgPingMs would undersize lookahead
// and reintroduce krokkaus desync on the unlucky client.
//
// Invoke: node --experimental-strip-types --no-warnings src/test-lookahead-peak-ping.ts

import * as path from "node:path";
import { LOOKAHEAD_SAFETY_MS, MultiGame, PHYSICS_STEP_MS } from "./game.ts";
import { TrackManager } from "./tracks.ts";
import { Player } from "./player.ts";
import type { Connection } from "./connection.ts";
import { GolfServer } from "./server.ts";

function tracksDir(): string {
    const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/(?=[A-Za-z]:)/, ""));
    return path.resolve(here, "..", "tracks");
}

/** Mock connection exposing avgPingMs / peakPingMs without a live WebSocket. */
function connWithPeak(avgPingMs: number, recentPings: number[]): Connection {
    const peak = recentPings.length > 0 ? Math.max(...recentPings) : avgPingMs;
    return {
        sendDataRaw: () => { /* */ },
        sendData: () => { /* */ },
        avgPingMs,
        get peakPingMs() {
            return peak;
        },
    } as unknown as Connection;
}

async function main(): Promise<void> {
    const tm = new TrackManager();
    await tm.load(tracksDir());
    if (tm.getRandomTracks(1, 0).length === 0) {
        console.error("FAIL: no tracks loaded from", tracksDir());
        process.exit(1);
    }

    const server = new GolfServer(tm);
    const lowConn = connWithPeak(2, [2, 2, 2]);
    const spikeConn = connWithPeak(5, [5, 5, 50, 5]);
    const a = new Player(lowConn, 1);
    const b = new Player(spikeConn, 2);
    server.addPlayer(a);
    server.addPlayer(b);

    const game = new MultiGame(
        a,
        90,
        "PeakPing",
        "-",
        2,
        0,
        0,
        10,
        60,
        0,
        1,
        0,
        0,
        2,
        tm,
        false,
    );
    if (!game.addPlayerWithPassword(b, "-")) {
        throw new Error("failed to add player B");
    }

    const lookahead = (game as unknown as { getStrokeLookaheadTicks(): number }).getStrokeLookaheadTicks();
    const peakMs = 50;
    const want = Math.ceil((peakMs + LOOKAHEAD_SAFETY_MS) / PHYSICS_STEP_MS);
    const avgBased = Math.ceil((5 + LOOKAHEAD_SAFETY_MS) / PHYSICS_STEP_MS);

    if (lookahead !== want) {
        throw new Error(
            `lookahead=${lookahead} ticks; want ${want} (peak ${peakMs}ms). ` +
                `avg-based would be ${avgBased} — peakPingMs not used.`,
        );
    }
    if (lookahead <= avgBased) {
        throw new Error(`lookahead=${lookahead} not greater than avg-based ${avgBased}`);
    }

    console.log(`[OK] lookahead=${lookahead}t sized from peakPingMs=${peakMs}ms, not avgPingMs`);
}

main().catch((err) => {
    console.error("FAIL:", err);
    process.exit(1);
});
