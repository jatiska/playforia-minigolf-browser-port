// Regression: disconnected players count as implicit skip votes.
//
// Without this, survivors on a 3-player room must wait for the 250s grace
// window (or for the disconnected peer to return and vote) before voteskip
// can advance the hole. voteSkip skips disconnectedAt slots when checking
// whether every still-present 'f' player has voted.
//
// Invoke: node --experimental-strip-types --no-warnings src/test-voteskip-disconnect.ts

import * as path from "node:path";
import {
    MultiGame,
    COLLISION_YES,
    SCORING_STROKE,
    SCORING_WEIGHT_END_NONE,
} from "./game.ts";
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
        sendDataRaw: (body: string) => {
            sent.push(body);
        },
        sendData: (...fields: (string | number | boolean)[]) => {
            sent.push(fields.join("\t"));
        },
        sent,
        peakPingMs: 10,
    } as unknown as Connection & { sent: string[] };
}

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
    const cConn = mockConn();
    const a = new Player(aConn, 1);
    const b = new Player(bConn, 2);
    const c = new Player(cConn, 3);
    server.addPlayer(a);
    server.addPlayer(b);
    server.addPlayer(c);

    const game = new MultiGame(
        a,
        77,
        "VoteSkipDisc",
        "-",
        2,
        0,
        0,
        10,
        60,
        0,
        COLLISION_YES,
        SCORING_STROKE,
        SCORING_WEIGHT_END_NONE,
        3,
        tm,
        false,
    );
    if (!game.addPlayerWithPassword(b, "-") || !game.addPlayerWithPassword(c, "-")) {
        throw new Error("failed to add players B/C");
    }

    a.game = game;
    b.game = game;
    c.game = game;

    game.isPublic = false;
    (game as unknown as { trackStartedAtMs: number }).trackStartedAtMs = performance.now();
    (game as unknown as { playStatus: string }).playStatus = "fff";
    (game as unknown as { currentTrack: number }).currentTrack = 0;

    // Player C disconnects mid-hole.
    (c as unknown as { disconnectedAt: number }).disconnectedAt = performance.now();

    const allSent = (): string[] => [...aConn.sent, ...bConn.sent, ...cConn.sent];

    aConn.sent.length = 0;
    bConn.sent.length = 0;
    cConn.sent.length = 0;

    game.handlePacket(a, ["game", "voteskip"]);
    if (allSent().some((line) => line.startsWith("game\tresetvoteskip"))) {
        throw new Error("single vote should not advance track yet");
    }

    aConn.sent.length = 0;
    bConn.sent.length = 0;
    game.handlePacket(b, ["game", "voteskip"]);

    const broadcast = allSent();
    if (!broadcast.some((line) => line === "game\tresetvoteskip")) {
        throw new Error("both connected voters should advance track without disconnected peer voting");
    }
    if (!broadcast.some((line) => line.startsWith("game\tstarttrack\t"))) {
        throw new Error("expected starttrack after voteskip passed with disconnected implicit skip");
    }

    console.log("[OK] voteskip passes when disconnected player is implicit-skipped");

    // Control: if all players are connected, two votes are not enough on a 3-seat room.
    const a2Conn = mockConn();
    const b2Conn = mockConn();
    const c2Conn = mockConn();
    const a2 = new Player(a2Conn, 4);
    const b2 = new Player(b2Conn, 5);
    const c2 = new Player(c2Conn, 6);
    server.addPlayer(a2);
    server.addPlayer(b2);
    server.addPlayer(c2);

    const game2 = new MultiGame(
        a2,
        78,
        "VoteSkipCtrl",
        "-",
        2,
        0,
        0,
        10,
        60,
        0,
        COLLISION_YES,
        SCORING_STROKE,
        SCORING_WEIGHT_END_NONE,
        3,
        tm,
        false,
    );
    game2.addPlayerWithPassword(b2, "-");
    game2.addPlayerWithPassword(c2, "-");
    a2.game = game2;
    b2.game = game2;
    c2.game = game2;
    game2.isPublic = false;
    (game2 as unknown as { trackStartedAtMs: number }).trackStartedAtMs = performance.now();
    (game2 as unknown as { playStatus: string }).playStatus = "fff";
    (game2 as unknown as { currentTrack: number }).currentTrack = 0;

    a2Conn.sent.length = 0;
    b2Conn.sent.length = 0;
    c2Conn.sent.length = 0;
    game2.handlePacket(a2, ["game", "voteskip"]);
    game2.handlePacket(b2, ["game", "voteskip"]);

    if ([...a2Conn.sent, ...b2Conn.sent].some((line) => line === "game\tresetvoteskip")) {
        throw new Error("two votes should not pass when third player is still connected on 'f'");
    }

    console.log("[OK] voteskip blocked when all three players are connected");
    process.exit(0);
}

main().catch((err) => {
    console.error("FAIL:", err);
    process.exit(1);
});
