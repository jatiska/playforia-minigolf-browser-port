// Regression: Connection.peakPingMs rolling max + recordPong window.
//
// Lookahead sizing depends on the worst recent RTT sample, not the EWMA mean.
// The rolling window must cap at 8 samples so a single blip can't shrink
// lookahead before jitter settles.
//
// Invoke: node --experimental-strip-types --no-warnings src/test-connection-peak-ping.ts

import { Connection } from "./connection.ts";

type ConnInternals = Connection & { pingSentMs: number[]; recentPings: number[] };

function bareConn(avgPingMs = 60): ConnInternals {
    const c = Object.create(Connection.prototype) as ConnInternals;
    c.avgPingMs = avgPingMs;
    c.pingSentMs = [];
    c.recentPings = [];
    return c;
}

function main(): void {
    // Before any pong: fall back to avgPingMs.
    const fresh = bareConn(42);
    if (fresh.peakPingMs !== 42) {
        throw new Error(`empty recentPings: peakPingMs=${fresh.peakPingMs}; want avg 42`);
    }
    console.log("[OK] peakPingMs falls back to avgPingMs before samples");

    // Peak beats mean when a spike is in the window.
    const jittery = bareConn(3);
    jittery.recentPings = [3, 4, 3, 48, 3];
    if (jittery.peakPingMs !== 48) {
        throw new Error(`peakPingMs=${jittery.peakPingMs}; want max spike 48`);
    }
    console.log("[OK] peakPingMs returns max in rolling window, not EWMA mean");

    // recordPong: RTT sample lands in recentPings.
    const probing = bareConn(60);
    const sentAt = Date.now() - 12;
    probing.pingSentMs.push(sentAt);
    probing.recordPong();
    if (probing.recentPings.length !== 1 || probing.recentPings[0]! < 10 || probing.recentPings[0]! > 20) {
        throw new Error(`recordPong RTT=${probing.recentPings[0]}; expected ~12ms`);
    }
    console.log("[OK] recordPong records RTT sample into recentPings");

    // Rolling window caps at 8 samples.
    const rolling = bareConn(1);
    for (let i = 0; i < 9; i++) {
        rolling.pingSentMs.push(Date.now() - (i + 1));
        rolling.recordPong();
    }
    if (rolling.recentPings.length !== 8) {
        throw new Error(`recentPings.length=${rolling.recentPings.length}; want 8`);
    }
    if (rolling.recentPings[0]! !== 2) {
        throw new Error(`oldest sample=${rolling.recentPings[0]}; want 2 (first of 9 pushed out)`);
    }
    console.log("[OK] recordPong keeps at most 8 recent RTT samples");
}

main();
