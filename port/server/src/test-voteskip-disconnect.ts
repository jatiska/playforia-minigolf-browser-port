// Regression: disconnect-grace players must not block vote-skip quorum.
//
// Pre-fix: voteSkip required every live player with playStatus 'f' to vote,
// so survivors had to wait 250s for a grace-period peer to reconnect before
// the room could advance. Disconnected players should count as implicit skips.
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
    const a = new Player(aConn, 1);
    const b = new Player(bConn, 2);
    server.addPlayer(a);
    server.addPlayer(b);

    const game = new MultiGame(
        a,
        55,
        "VoteSkipDisc",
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

    game.isPublic = false;
    (game as unknown as { currentTrack: number }).currentTrack = 0;
    (game as unknown as { playStatus: string }).playStatus = "ff";
    (game as unknown as { tracks: unknown[] }).tracks = tm.getRandomTracks(2, 0);
    (game as unknown as { trackStartedAtMs: number }).trackStartedAtMs = performance.now();

    // B dropped mid-hole; grace window still holds their seat.
    b.disconnectedAt = Date.now();

    aConn.sent.length = 0;
    bConn.sent.length = 0;
    game.handlePacket(a, ["game", "voteskip"]);

    const allSent = [...aConn.sent, ...bConn.sent];
    const advanced = allSent.some((s) => s.startsWith("game\tstarttrack\t"));
    if (!advanced) {
        throw new Error(
            `single survivor vote-skip should advance track with disconnected peer in grace; got: ${JSON.stringify(allSent)}`,
        );
    }

    console.log("[OK] vote-skip passes without waiting for disconnect-grace peer");
    process.exit(0);
}

main().catch((err) => {
    console.error("FAIL:", err);
    process.exit(1);
});
