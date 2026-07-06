// Regression: snapreq → snap replies → snapapply full recovery cycle.
//
// Covers majority-vote resolution, late-applier exclusion from quorum, and
// disconnect-grace players omitted from expected observers so recovery
// doesn't stall waiting for unreachable peers.
//
// Invoke: node --experimental-strip-types --no-warnings src/test-snap-recovery.ts

import * as path from "node:path";
import { encodeBallSnapshot, SNAP_FLAG_STOPPED } from "@minigolf/shared";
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

function ballBlob(slot: number, x: number, y: number): string {
    return encodeBallSnapshot([
        {
            slot,
            x,
            y,
            vx: 0,
            vy: 0,
            bounciness: 1,
            magnetMul: 1,
            flags: SNAP_FLAG_STOPPED,
            liquidTimer: 0,
            iterationsThisStroke: 100,
            downhillStuckCounter: 0,
            magnetStuckCounter: 0,
            spinningStuckCounter: 0,
            strokeStartX: x,
            strokeStartY: y,
            shoreX: x,
            shoreY: y,
            seedHex: "0",
        },
    ]);
}

function allSent(...conns: Array<Connection & { sent: string[] }>): string[] {
    return conns.flatMap((c) => c.sent);
}

function extractNonce(snapreqLine: string): number {
    const parts = snapreqLine.split("\t");
    const idx = parts.indexOf("snapreq");
    if (idx < 0) throw new Error(`not a snapreq line: ${snapreqLine}`);
    const nonce = parseInt(parts[idx + 1] ?? "", 10);
    if (!Number.isFinite(nonce)) throw new Error(`bad nonce in: ${snapreqLine}`);
    return nonce;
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
        92,
        "SnapRecovery",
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
    game.currentTrack = 0;
    game.playStatus = "fff";
    (game as unknown as { trackStartedAtMs: number }).trackStartedAtMs = performance.now();

    // Divergent ballend on slot 2 triggers recovery.
    game.handlePacket(a, ["game", "ballend", "0", "2", "100.0", "200.0", "42"]);
    game.handlePacket(b, ["game", "ballend", "1", "2", "150.0", "200.0", "42"]);

    const snapreqLine = allSent(aConn, bConn, cConn).find((line) => line.includes("snapreq"));
    if (!snapreqLine) {
        throw new Error(`expected snapreq; got: ${allSent(aConn, bConn, cConn).join(" | ")}`);
    }
    const nonce = extractNonce(snapreqLine);

    const agree = ballBlob(2, 100, 200);
    const disagree = ballBlob(2, 999, 999);

    // Observers 0 and 1 agree; observer 2 is late and disagrees — excluded from vote.
    game.handlePacket(a, ["game", "snap", String(nonce), "0", "0", agree]);
    game.handlePacket(b, ["game", "snap", String(nonce), "1", "0", agree]);
    game.handlePacket(c, ["game", "snap", String(nonce), "2", "1", disagree]);

    const snapapply = allSent(aConn, bConn, cConn).find((line) => line.includes("snapapply"));
    if (!snapapply) {
        throw new Error("expected snapapply after quorum snap replies");
    }
    if (!snapapply.includes(agree.split(";")[0]!.split(":")[0]!)) {
        // snapapply carries encoded blob; verify the agreed position is present.
        if (!snapapply.includes("100") || !snapapply.includes("200")) {
            throw new Error(`snapapply missing majority position: ${snapapply}`);
        }
    }
    console.log("[OK] snapreq→snap→snapapply resolves with late-applier excluded");

    // Disconnect-grace player must not block quorum on a fresh divergence.
    aConn.sent.length = 0;
    bConn.sent.length = 0;
    cConn.sent.length = 0;
    b.disconnectedAt = Date.now();

    game.handlePacket(a, ["game", "ballend", "0", "1", "50.0", "60.0", "99"]);
    game.handlePacket(c, ["game", "ballend", "2", "1", "55.0", "60.0", "99"]);

    const snapreq2 = allSent(aConn, bConn, cConn).find((line) => line.includes("snapreq"));
    if (!snapreq2) {
        throw new Error("expected snapreq with one player in disconnect-grace");
    }
    const nonce2 = extractNonce(snapreq2);

    const blob2 = ballBlob(1, 50, 60);
    game.handlePacket(a, ["game", "snap", String(nonce2), "0", "0", blob2]);
    game.handlePacket(c, ["game", "snap", String(nonce2), "2", "0", blob2]);

    const snapapply2 = allSent(aConn, bConn, cConn).find((line) => line.includes("snapapply"));
    if (!snapapply2) {
        throw new Error("expected snapapply without waiting for grace-disconnected peer");
    }
    console.log("[OK] disconnect-grace players excluded from snapreq quorum");
}

main().catch((err) => {
    console.error("FAIL:", err);
    process.exit(1);
});
