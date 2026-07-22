// Regression: disconnected players in grace must count as implicit skip votes
// so survivors can advance the hole without waiting 250s for grace to expire.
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
    if (!game.addPlayerWithPassword(b, "-")) {
        throw new Error("failed to add player B");
    }
    if (!game.addPlayerWithPassword(c, "-")) {
        throw new Error("failed to add player C");
    }

    game.isPublic = false;
    (game as unknown as { currentTrack: number }).currentTrack = 0;
    (game as unknown as { playStatus: string }).playStatus = "fff";
    (game as unknown as { trackStartedAtMs: number }).trackStartedAtMs = performance.now();
    (game as unknown as { tracks: unknown[] }).tracks = tm.getRandomTracks(2, 0);

    // Player C is in disconnect-grace — survivors must not wait for their vote.
    c.disconnectedAt = Date.now();

    const sentSince = (conns: (Connection & { sent: string[] })[]): string[] =>
        conns.flatMap((c) => c.sent);

    const aSent = aConn as Connection & { sent: string[] };
    const bSent = bConn as Connection & { sent: string[] };
    const cSent = cConn as Connection & { sent: string[] };

    // Lone survivor vote must not pass while B is still connected.
    aSent.sent.length = 0;
    bSent.sent.length = 0;
    cSent.sent.length = 0;
    game.handlePacket(a, ["game", "voteskip"]);
    const loneVoteAdvance = sentSince([aSent, bSent, cSent]).some((s) => s.startsWith("game\tstarttrack\t"));
    if (loneVoteAdvance) {
        throw new Error("voteSkip must not advance with only one connected survivor vote");
    }
    console.log("[OK] single survivor vote does not advance while peer is connected");

    // Both connected survivors vote — grace-period peer is implicit-skipped.
    a.hasSkipped = true;
    aSent.sent.length = 0;
    bSent.sent.length = 0;
    cSent.sent.length = 0;
    game.handlePacket(b, ["game", "voteskip"]);

    const endstrokes = sentSince([aSent, bSent, cSent]).filter((s) => s.startsWith("game\tendstroke\t"));
    const slot2End = endstrokes.find((s) => s.startsWith("game\tendstroke\t2\t"));
    if (!slot2End) {
        throw new Error(
            `voteSkip with disconnected peer must cap slot 2, got: ${JSON.stringify(endstrokes)}`,
        );
    }
    const advanced = sentSince([aSent, bSent, cSent]).some((s) => s.startsWith("game\tstarttrack\t"));
    if (!advanced) {
        throw new Error("voteSkip should advance to next track once connected survivors voted");
    }
    console.log("[OK] connected survivors advance without grace-period peer voting");

    process.exit(0);
}

main().catch((err) => {
    console.error("FAIL:", err);
    process.exit(1);
});
