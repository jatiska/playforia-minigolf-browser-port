// Regression: voteSkip must treat disconnect-grace players as implicit skips.
//
// Pre-fix: survivors had to wait for a disconnected peer to vote (or for the
// 250s grace to expire) before skip could advance the room.
//
// Invoke: node --experimental-strip-types --no-warnings src/test-voteskip-disconnect.ts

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
        sendDataRaw: (body: string) => {
            sent.push(body);
        },
        sendData: (...fields: (string | number | boolean)[]) => {
            sent.push(fields.join("\t"));
        },
        sent,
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
        50,
        "VoteSkipDisc",
        "-",
        3,
        0,
        0,
        10,
        60,
        0,
        1,
        0,
        0,
        3,
        tm,
        false,
    );
    if (!game.addPlayerWithPassword(b, "-") || !game.addPlayerWithPassword(c, "-")) {
        throw new Error("failed to add players");
    }

    game.isPublic = false;
    (game as unknown as { currentTrack: number }).currentTrack = 0;
    (game as unknown as { playStatus: string }).playStatus = "fff";
    (game as unknown as { playersNumber: number[] }).playersNumber = [0, 1, 2];
    (game as unknown as { numberIndex: number }).numberIndex = 3;
    (game as unknown as { trackStartedAtMs: number }).trackStartedAtMs = performance.now();
    (game as unknown as { tracks: unknown[] }).tracks = tm.getRandomTracks(2, 0);

    // C dropped mid-hole but is still in grace.
    c.disconnectedAt = Date.now();

    const survivorSent = (): string[] => [...aConn.sent, ...bConn.sent];

    // Single survivor vote must not advance while B is still playing.
    a.hasSkipped = true;
    aConn.sent.length = 0;
    bConn.sent.length = 0;
    cConn.sent.length = 0;
    game.handlePacket(a, ["game", "voteskip"]);
    if (survivorSent().some((s) => s.startsWith("game\tstarttrack\t"))) {
        throw new Error("voteSkip must not advance with only one survivor vote");
    }
    console.log("[OK] lone voteskip blocked while connected peer has not voted");

    // Both survivors vote; disconnected C counts as implicit skip.
    b.hasSkipped = true;
    aConn.sent.length = 0;
    bConn.sent.length = 0;
    cConn.sent.length = 0;
    game.handlePacket(b, ["game", "voteskip"]);
    const starttracks = survivorSent().filter((s) => s.startsWith("game\tstarttrack\t"));
    if (starttracks.length === 0) {
        throw new Error("voteSkip should advance once both survivors vote with peer in grace");
    }
    const cEnd = survivorSent().find((s) => s.startsWith("game\tendstroke\t2\t"));
    if (!cEnd) {
        throw new Error("voteSkip must cap disconnected slot 2 at maxStrokes");
    }
    console.log("[OK] voteskip advances with disconnected peer treated as implicit skip");
    process.exit(0);
}

main().catch((err) => {
    console.error("FAIL:", err);
    process.exit(1);
});
