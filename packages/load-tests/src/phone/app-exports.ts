// Every module of the app's lib the harness loads and the names it takes from each: the one list
// `appModule` loads from and `app-check.ts` (CI, after `app/prepare.sh`) checks against the
// checkout, so a re-pin that renames or drops one fails there and not at game time.

export const APP_EXPORTS = {
  "lib/chain-clock": ["chainNowMs"],
  "lib/chain-health": [
    "ROUND_RECHECK_MS",
    "acceptChainHealthResult",
    "armChainLostRecheck",
    "confirmTurnProofTimeoutWithProbe",
    "consumeTurnChainHealthResult",
    "isTurnCredentialTimeout",
    "nextChainHealthOrder",
    "reduceChainHealthCard",
    "roundRecheckDelayMs",
  ],
  "lib/collectables-picks": ["readCollectablesPicks", "saveCollectablesPick", "unsavedPicks"],
  "lib/collectables-reread": ["armCollectablesRereads"],
  "lib/collectables/collectables-feed": ["holdCollectablesFeed", "runCollectablesFeed"],
  "lib/collectables/collectables-screen-host": ["createCollectablesScreenHost"],
  "lib/debug/log-store": ["addDevLogSink", "devLog"],
  "lib/debug/worker-evidence": ["readWorkerEvidence"],
  "lib/draw/auto-claim": ["startAutoClaim"],
  "lib/draw/draw-idle": ["createDrawIdle"],
  "lib/draw/draw-load": ["loadDraw", "peekDraw"],
  "lib/draw/draw-miss": ["drawMissFor"],
  "lib/draw/draw-name-lookup": ["readDrawName"],
  "lib/draw/draw-schedule": ["drawEntryPath", "peekDrawSchedule", "preloadDrawSchedule"],
  "lib/draw/draw-screen-host": ["createDrawScreenHost"],
  "lib/draw/payoff-runner": ["createPrizeDrawPayoffRunner"],
  "lib/draw/wheel/ceremony": ["createDrawCeremony"],
  "lib/draw/wheel/mount": ["WHEEL_KNOWN_RUN_MS", "WHEEL_PROGRESS_TIMEOUT_MS"],
  "lib/draw/wheel/names": ["nameCache", "rowLabels"],
  "lib/draw/wheel/rule": ["slotHex", "winnersByRule"],
  "lib/evidence-projection": ["emptyEvidenceProjection", "evidenceProjection", "playerProjection", "presentedFrameAdmitted", "votable", "voteShown"],
  "lib/game-clock": ["SESSION_TICK_MS"],
  "lib/game-roster": ["buildReport", "coPlayers"],
  "lib/game-source": ["collectablesSeed", "getGameSource", "playerIdOf"],
  "lib/game-votes": ["clearVotes", "loadVotes", "saveVotes"],
  "lib/home-screen": ["homeHandover", "homeScreen"],
  "lib/host/contacts": ["contactUsernames"],
  "lib/host/error-detail": ["describeError"],
  "lib/host/stash-picks": ["readStashPicks"],
  "lib/joined": ["cameThroughWaitingRoom", "handoverAt", "markJoined"],
  "lib/late-join": ["UNSEEN_VERDICT"],
  "lib/membership/humanity-target": ["openHumanity"],
  "lib/mesh-round": ["meshRoundAt", "meshRoundOfSnapshot"],
  "lib/payoff-screen-runner": ["createPayoffScreenRunner"],
  "lib/player-names": ["dotnsReader"],
  "lib/post-game": ["rememberPostGame"],
  "lib/post-game-handoff": ["resolvePostGameHandoff"],
  "lib/registration/register-button": ["registerButton"],
  "lib/report-missed": ["reportMissed"],
  "lib/report-outbox": ["emptyReportOutbox", "reportOutbox"],
  "lib/report-retry": ["REPORT_RETRY_MS", "submitReportAttempt"],
  "lib/round-vote": ["voteForRound"],
  "lib/store-calibration": ["CALIBRATION_WAIT_MS"],
  "lib/turn-books": ["emptyTurnBooks", "remountClockState", "turnBooks"],
  "lib/use-chain-health-card": ["armPreGameChainHealthProbes", "chainHealthCardStep", "gateRoundLostReappearance", "noteRoundLostClear", "turnProofTimeoutNeedsProbeNow"],
  "lib/video-role-history": ["markVideoRoleSeen"],
  "lib/webrtc/ice": [
    "TURN_OUTCOME_REPLAY_MAX_MS",
    "fetchIceServers",
    "lastTurnChainHealthOutcome",
    "observeTurnChainHealthOutcome",
    "observeTurnOutcome",
    "setTurnGameShape",
    "turnOutcomeChainHealthOrder",
  ],
  "lib/webrtc/gesture": ["encodeGesture"],
  "lib/webrtc/keyframe-frame": ["USE_CASE_KEYFRAME_REQUEST"],
  "lib/webrtc/path-mode": ["probePath"],
  "lib/webrtc/supervisor-timing": ["SUPERVISE_MS", "SUPERVISOR_TIMING", "nextAttemptWaitMs"],
  "lib/webrtc/use-turn-warmup": ["warmPlayerIceServers"],
  "lib/webrtc/waiting-network-check": ["runWaitingNetworkCheck", "waitingNetworkAllowsHandover"],
  "lib/worker-bridge": ["markPocketed", "markSeen"],
} as const satisfies Record<string, readonly string[]>;

/** Packages the harness takes from the app's own node_modules (resolved from apps/jollity-app), not the workspace's. */
export const APP_PACKAGE_EXPORTS = {
  "@parity/product-sdk-host": ["getTruApi"],
} as const satisfies Record<string, readonly string[]>;

export type AppModulePath = keyof typeof APP_EXPORTS;
export type AppPackage = keyof typeof APP_PACKAGE_EXPORTS;

/** The names of `expected` that `loaded` doesn't export. */
export function missingExports(loaded: Record<string, unknown>, expected: readonly string[]): string[] {
  return expected.filter((name) => !(name in loaded));
}
