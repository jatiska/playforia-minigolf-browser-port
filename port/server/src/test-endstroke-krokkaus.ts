// Regression: krokkaus hole-outs (src=k) must not bump the victim's stroke count.
//
// Pre-fix: DailyGame and MultiGame overrides ignored the `src` parameter from
// `handlePacket`, always incrementing `playerStrokesThisTrack` even when a
// player was knocked into a hole by another player's stroke.
//
// Invoke: node --experimental-strip-types --no-warnings src/test-endstroke-krokkaus.ts

import * as path from "node:path";
import { DailyGame, MultiGame } from "./game.ts";
import { TrackManager } from "./tracks.ts";
import { Player } from "./player.ts";
import type { Connection } from "./connection.ts";
import { GolfServer } from "./server.ts";

function tracksDir(): string {
    const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/(?=[A-Za-z]:)/, ""));
    return path.resolve(here, "..", "tracks");
}

function mockConn(): Connection {
    return {
        sendDataRaw: () => { /* */ },
        sendData: () => { /* */ },
    } as unknown as Connection;
}

function assertKrokkausNoBump(
    label: string,
    game: { handlePacket(p: Player, fields: string[]): boolean },
    victim: Player,
    victimId: number,
    strokesBefore: number,
): void {
    const psArr = "f".repeat(victimId + 1).split("");
    psArr[victimId] = "t";
    const newPlayStatus = psArr.join("");

    game.handlePacket(victim, ["game", "endstroke", String(victimId), newPlayStatus, "k"]);

    const strokesAfter = (game as unknown as { playerStrokesThisTrack: number[] }).playerStrokesThisTrack[victimId];
    if (strokesAfter !== strokesBefore) {
        throw new Error(
            `${label}: victim id=${victimId} strokes ${strokesBefore}→${strokesAfter} on src=k; want unchanged`,
        );
    }
    console.log(`[OK] ${label}: src=k hole-out does not bump victim strokes`);
}

async function main(): Promise<void> {
    const tm = new TrackManager();
    await tm.load(tracksDir());
    if (tm.getRandomTracks(1, 0).length === 0) {
        console.error("FAIL: no tracks loaded from", tracksDir());
        process.exit(1);
    }

    const server = new GolfServer(tm);

    // --- MultiGame (collision on, the usual krokkaus scenario) ---
    const aConn = mockConn();
    const bConn = mockConn();
    const a = new Player(aConn, 1);
    const b = new Player(bConn, 2);
    server.addPlayer(a);
    server.addPlayer(b);

    const multi = new MultiGame(
        a,
        88,
        "KrokkausEnd",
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
    if (!multi.addPlayerWithPassword(b, "-")) {
        throw new Error("failed to add player B to MultiGame");
    }
    multi.isPublic = false;
    multi.currentTrack = 0;
    multi.playStatus = "ff";
    (multi as unknown as { trackStartedAtMs: number }).trackStartedAtMs = performance.now();
    multi.playerStrokesThisTrack[0] = 2;
    multi.playerStrokesThisTrack[1] = 5;

    assertKrokkausNoBump("MultiGame victim slot 1", multi, b, 1, 5);

    // --- DailyGame (collision off but src=k still applies to scoring) ---
    const daily = new DailyGame(99, tm, "2026-07-06");
    const dConn = mockConn();
    const dPlayer = new Player(dConn, 3);
    server.addPlayer(dPlayer);
    daily.joinDaily(dPlayer);

    const dailyId = daily.getPlayerId(dPlayer);
    daily.isPublic = false;
    daily.currentTrack = 0;
    (daily as unknown as { trackStartedAtMs: number }).trackStartedAtMs = performance.now();
    daily.playerStrokesThisTrack[dailyId] = 4;

    assertKrokkausNoBump(`DailyGame victim slot ${dailyId}`, daily, dPlayer, dailyId, 4);
}

main().catch((err) => {
    console.error("FAIL:", err);
    process.exit(1);
});
