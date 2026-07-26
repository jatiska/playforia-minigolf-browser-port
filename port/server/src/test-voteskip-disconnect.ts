// Regression: disconnected grace-period players count as implicit-skipped in
// voteSkip so survivors can advance without waiting 250s for grace to expire.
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

function mockConn(): Connection {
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
    (game as unknown as { trackStartedAtMs: number }).trackStartedAtMs = performance.now();
    (game as unknown as { tracks: unknown[] }).tracks = tm.getRandomTracks(2, 0);

    // B is in disconnect grace — only A needs to vote.
    b.disconnectedAt = Date.now();
    a.hasSkipped = false;
    b.hasSkipped = false;

    (aConn as Connection & { sent: string[] }).sent.length = 0;
    (bConn as Connection & { sent: string[] }).sent.length = 0;
    game.handlePacket(a, ["game", "voteskip"]);

    const allSent = (): string[] => [
        ...(aConn as Connection & { sent: string[] }).sent,
        ...(bConn as Connection & { sent: string[] }).sent,
    ];

    const startTracks = allSent().filter((s) => s.startsWith("game\tstarttrack\t"));
    if (startTracks.length === 0) {
        throw new Error(
            `voteSkip with disconnected peer must advance track (starttrack); got: ${JSON.stringify(allSent())}`,
        );
    }

    const endstrokes = allSent().filter((s) => s.startsWith("game\tendstroke\t"));
    const bEnd = endstrokes.find((s) => s.startsWith("game\tendstroke\t1\t"));
    if (!bEnd) {
        throw new Error(`voteSkip must cap disconnected B's slot; endstrokes=${JSON.stringify(endstrokes)}`);
    }

    console.log("[OK] voteSkip passes with disconnected peer implicit-skipped");
    process.exit(0);
}

main().catch((err) => {
    console.error("FAIL:", err);
    process.exit(1);
});
