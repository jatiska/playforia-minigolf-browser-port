// Regression: disconnected players count as implicit skip voters.
//
// Survivors must not wait 250s for a disconnect-grace peer to vote before
// voteSkip can advance the room. `voteSkip` skips `disconnectedAt != null`
// players when checking whether every active 'f' slot has voted.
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
        88,
        "VoteSkipDisconnect",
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
        throw new Error("failed to add players B/C");
    }

    game.isPublic = false;
    (game as unknown as { currentTrack: number }).currentTrack = 0;
    (game as unknown as { playStatus: string }).playStatus = "fff";
    (game as unknown as { playersNumber: number[] }).playersNumber = [0, 1, 2];
    (game as unknown as { numberIndex: number }).numberIndex = 3;
    (game as unknown as { trackStartedAtMs: number }).trackStartedAtMs = performance.now();
    (game as unknown as { tracks: unknown[] }).tracks = tm.getRandomTracks(2, 0);

    // C is in disconnect-grace on slot 2; A and B are active.
    c.disconnectedAt = Date.now();

    aConn.sent.length = 0;
    bConn.sent.length = 0;
    cConn.sent.length = 0;

    game.handlePacket(a, ["game", "voteskip"]);
    const afterA = [...aConn.sent, ...bConn.sent, ...cConn.sent];
    if (afterA.some((s) => s.startsWith("game\tresetvoteskip"))) {
        throw new Error("one survivor vote must not advance while peer still active");
    }

    game.handlePacket(b, ["game", "voteskip"]);
    const afterBoth = [...aConn.sent, ...bConn.sent, ...cConn.sent];
    if (!afterBoth.some((s) => s.startsWith("game\tresetvoteskip"))) {
        throw new Error("two survivor votes must advance without waiting for disconnected peer");
    }
    if (!afterBoth.some((s) => s.startsWith("game\tstarttrack\t"))) {
        throw new Error("voteSkip pass must broadcast starttrack for next hole");
    }

    console.log("[OK] voteSkip passes when disconnected peer is in grace (implicit skip)");
    process.exit(0);
}

main().catch((err) => {
    console.error("FAIL:", err);
    process.exit(1);
});
