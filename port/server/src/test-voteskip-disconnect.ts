// Regression: disconnected players count as implicit skip votes.
//
// Survivors must be able to pass a voteskip without waiting 250s for the
// grace window to expire. If a disconnected peer still counted as "not
// skipped", two live voters could never advance the hole.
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
        77,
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
    (game as unknown as { trackStartedAtMs: number }).trackStartedAtMs = performance.now();
    (game as unknown as { tracks: unknown[] }).tracks = tm.getRandomTracks(2, 0);

    // Slot 2 dropped mid-hole; grace window active.
    c.disconnectedAt = Date.now();
    c.hasSkipped = false;

    a.hasSkipped = true;
    b.hasSkipped = false;
    aConn.sent.length = 0;
    bConn.sent.length = 0;
    cConn.sent.length = 0;

    // Only B needs to vote: A already voted and C is offline (implicit skip).
    game.handlePacket(b, ["game", "voteskip"]);

    const allSent = [...aConn.sent, ...bConn.sent, ...cConn.sent];
    const resetSkip = allSent.some((s) => s.startsWith("game\tresetvoteskip"));
    const startTrack = allSent.some((s) => s.startsWith("game\tstarttrack\t"));
    if (!resetSkip || !startTrack) {
        throw new Error(
            `voteskip with disconnected peer must advance track; got: ${JSON.stringify(allSent)}`,
        );
    }

    const ps = (game as unknown as { playStatus: string }).playStatus;
    if (!ps.startsWith("fff")) {
        throw new Error(`expected fresh playStatus after track advance, got "${ps}"`);
    }

    console.log("[OK] voteskip passes when one peer is in disconnect grace");
    process.exit(0);
}

main().catch((err) => {
    console.error("FAIL:", err);
    process.exit(1);
});
