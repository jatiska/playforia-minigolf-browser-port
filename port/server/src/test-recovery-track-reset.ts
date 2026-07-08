// Regression: markTrackStart must clear in-flight desync recovery state.
//
// When a new track starts the world clock re-anchors; stale ballend
// observations and pending snapreq sessions must not resolve against
// meaningless ticks from the prior hole.
//
// Invoke: node --experimental-strip-types --no-warnings src/test-recovery-track-reset.ts

import * as path from "node:path";
import { MultiGame } from "./game.ts";
import { TrackManager } from "./tracks.ts";
import { Player } from "./player.ts";
import type { Connection } from "./connection.ts";
import { GolfServer } from "./server.ts";

function tracksDir(): string {
    const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/(?=[A-Za-z]:)/, ""));
    return path.resolve(here, "..", "tracks");
}

function mockConn(): Connection & { sent: string[] } {
    const sent: string[] = [];
    return {
        sendDataRaw: (body: string) => { sent.push(body); },
        sendData: (...fields: (string | number | boolean)[]) => { sent.push(fields.join("\t")); },
        sent,
    } as unknown as Connection & { sent: string[] };
}

type GameInternals = MultiGame & {
    ballEndObservations: Map<number, unknown[]>;
    pendingRecoveries: Map<number, unknown>;
    markTrackStart(): void;
};

async function main(): Promise<void> {
    const tm = new TrackManager();
    await tm.load(tracksDir());
    if (tm.getRandomTracks(1, 0).length === 0) {
        console.error("FAIL: no tracks loaded from", tracksDir());
        process.exit(1);
    }

    const server = new GolfServer(tm);
    const aConn = mockConn();
    const bConn = mockConn();
    const a = new Player(aConn, 1);
    const b = new Player(bConn, 2);
    server.addPlayer(a);
    server.addPlayer(b);

    const game = new MultiGame(
        a,
        91,
        "TrackReset",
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
    ) as GameInternals;
    if (!game.addPlayerWithPassword(b, "-")) {
        throw new Error("failed to add player B");
    }

    game.isPublic = false;
    game.currentTrack = 0;
    game.playStatus = "ff";
    game.trackStartedAtMs = performance.now();

    // Divergent ballend for slot 1 → snapreq + pending recovery session.
    game.handlePacket(a, ["game", "ballend", "0", "1", "100.0", "200.0", "42"]);
    game.handlePacket(b, ["game", "ballend", "1", "1", "150.0", "200.0", "42"]);

    const sawSnapreq = [...aConn.sent, ...bConn.sent].some((line) => line.includes("snapreq"));
    if (!sawSnapreq) {
        throw new Error("setup failed: expected snapreq before markTrackStart");
    }
    if (game.ballEndObservations.size === 0) {
        throw new Error("setup failed: expected ballEndObservations populated");
    }
    if (game.pendingRecoveries.size === 0) {
        throw new Error("setup failed: expected pendingRecoveries populated");
    }

    game.markTrackStart();

    if (game.ballEndObservations.size !== 0) {
        throw new Error(
            `ballEndObservations.size=${game.ballEndObservations.size} after markTrackStart; want 0`,
        );
    }
    if (game.pendingRecoveries.size !== 0) {
        throw new Error(
            `pendingRecoveries.size=${game.pendingRecoveries.size} after markTrackStart; want 0`,
        );
    }

    console.log("[OK] markTrackStart clears ballEndObservations and pendingRecoveries");
}

main().catch((err) => {
    console.error("FAIL:", err);
    process.exit(1);
});
