// Regression: peakPingMs must track the max over recent RTT samples, not avgPingMs.
//
// `GolfGame.getStrokeLookaheadTicks` reads `connection.peakPingMs`. If the
// rolling max is wrong (e.g. only using EWMA avg), a 5ms-mean / 180ms-spike
// connection gets undersized lookahead and krokkaus desyncs.
//
// Invoke: node --experimental-strip-types --no-warnings src/test-connection-peak-ping.ts

import type { WebSocket } from "ws";
import { Connection } from "./connection.ts";
import { GolfServer } from "./server.ts";
import { TrackManager } from "./tracks.ts";

type ConnInternals = Connection & {
    pingSentMs: number[];
    recentPings: number[];
    recordPong(): void;
};

function mockWs(): WebSocket {
    return {
        on: () => { /* */ },
        readyState: 1,
        send: () => { /* */ },
        close: () => { /* */ },
    } as unknown as WebSocket;
}

function recordSample(conn: ConnInternals, rttMs: number): void {
    conn.pingSentMs.push(Date.now() - rttMs);
    conn.recordPong();
}

async function main(): Promise<void> {
    const tm = new TrackManager();
    const server = new GolfServer(tm);
    const conn = new Connection(mockWs(), server, false, "127.0.0.1", "") as ConnInternals;

    // Before any pong, peak falls back to the initial EWMA default (60ms).
    if (conn.peakPingMs !== 60) {
        throw new Error(`expected peakPingMs=60 before samples; got ${conn.peakPingMs}`);
    }
    console.log("[OK] peakPingMs falls back to avgPingMs before samples");

    recordSample(conn, 20);
    recordSample(conn, 30);
    if (conn.peakPingMs !== 30) {
        throw new Error(`expected peak 30 after [20,30]; got ${conn.peakPingMs}`);
    }
    console.log("[OK] peakPingMs is max over recent samples");

    // Spike must dominate even when avg stays low.
    recordSample(conn, 180);
    if (conn.peakPingMs !== 180) {
        throw new Error(`expected peak 180 after spike; got ${conn.peakPingMs}`);
    }
    if (conn.avgPingMs < 60) {
        throw new Error(`avgPingMs should stay above initial after low samples; got ${conn.avgPingMs}`);
    }
    console.log("[OK] peakPingMs tracks spike above EWMA avg");

    // Window is bounded: push 10 samples and verify oldest drops off.
    for (let i = 0; i < 10; i++) {
        recordSample(conn, 40 + i);
    }
    if (conn.recentPings.length !== 8) {
        throw new Error(`expected 8-sample window; got length ${conn.recentPings.length}`);
    }
    const windowMax = Math.max(...conn.recentPings);
    if (conn.peakPingMs !== windowMax) {
        throw new Error(`expected peak=${windowMax} from window; got ${conn.peakPingMs}`);
    }
    console.log("[OK] recent ping window capped at 8 samples");

    conn.close("test-done");
    console.log("\nALL CHECKS PASSED");
}

main().catch((err) => {
    console.error("FAIL:", err);
    process.exit(1);
});
