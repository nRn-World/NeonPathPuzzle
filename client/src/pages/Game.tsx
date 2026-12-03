import { content } from "@/lib/contentText";
import { chapters, getChapterForLevel } from "@/lib/chapters";
import { getActiveSeason, recordSeasonClear } from "@/lib/seasons";
import { onPlatformPause, showInterstitial } from "@/lib/playgama";
import { isRiftLevel, RIFT_LAST_LEVEL } from "@/lib/rift";
import { readRiftProgress, saveRiftResult } from "@/lib/riftProgress";
import { submitDaily, submitStars, submitWeekly } from "@/lib/leaderboard";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRoute, useLocation } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "@shared/routes";
import { generateLevel } from "@shared/level-generator";
import { EMPTY_MECHANICS, getLevelMechanics, isValidPlayerPath, mirrorLevel } from "@shared/mechanics";
import type { Point } from "@shared/schema";
import confetti from "canvas-confetti";
import { Lightbulb, Loader2, Maximize2, Minimize2, Pause, Play, RotateCcw, Undo2, X } from "lucide-react";
import { Capacitor } from "@capacitor/core";
import { App as CapacitorApp } from "@capacitor/app";
import { useLevel, useUpdateProgress, useUserId } from "@/hooks/use-game";
import { usePowerUps, usePowerUpsStore } from "@/hooks/use-powerups";
import { useAchievements } from "@/hooks/use-achievements";
import { useTheme } from "@/hooks/use-theme";
import { useToast } from "@/hooks/use-toast";
import { useSettingsStore } from "@/lib/settings";
import { useHintTokenStore } from "@/lib/hintTokens";
import { buildHint, MAX_HINT_TIER } from "@/lib/hints";
import { track } from "@/lib/telemetry";
import { Header } from "@/components/Header";
import { GameCanvas, MAX_BACKTRACKS, type GameCanvasHandle } from "@/components/GameCanvas";
import { ChapterAtmosphere } from "@/components/ChapterAtmosphere";
import { WinModal } from "@/components/WinModal";
import { Button } from "@/components/ui/button";
import { powerUps } from "@/lib/powerups";
import { calculateScore, calculateStars, getParTimeMs, type StarCount } from "@/lib/scoring";
import { chapterAccentForLevel } from "@/lib/chapterAudio";
import { encodeRivalRun } from "@shared/labBoards";
import { absoluteHashUrl, rivalRoute } from "@/lib/shareLinks";
import { setAudioChapter } from "@/lib/sounds";
import { getDailyLevelId, getDailySpec, getDateKey } from "@/lib/daily";
import { buildChallengeLevel, challengeScore, type ChallengeSpec } from "@shared/challenges";
import { getWeeklyChallenge, getWeeklyResult, saveWeeklyResult, weeklyModifierKeys } from "@/lib/weekly";
import { useI18n, upper, type TranslationKey } from "@/lib/i18n";
import { createRunClock, elapsedAt, pauseClock, resumeClock, setFrozen, startRun } from "@/lib/runClock";
import {
  clearResumeState,
  isResumablePath,
  loadResumeState,
  RESUME_SAVE_INTERVAL_MS,
  saveResumeState,
} from "@/lib/resumeState";
import { shareSolveClip, type ClipOutcome } from "@/lib/solveClip";
import { scheduleProgressPush } from "@/lib/cloudSync";
import { playCrashSound, playDeadEndSound } from "@/lib/sounds";
import { CrashModal, DeadEndOverlay, LastAttemptConfirm } from "@/components/AttemptOverlays";
import { ChapterIntro } from "@/components/ChapterIntro";
import { BossIntro, hasSeenBossIntro, markBossIntroSeen } from "@/components/BossIntro";
import { hasSeenChapterIntro, markChapterIntroSeen } from "@/lib/story";
import { hasSeenIntro, markIntroSeen, MechanicIntro, MECHANIC_INTROS } from "@/components/MechanicIntro";
import {
  crashRun,
  getAttemptsUsed,
  getLevelRecord,
  getProgress,
  getTotalStars,
  isFrontierLevel,
  markLevelPlayed,
  MAX_ATTEMPTS,
  startAttempt,
  recordDailyResult,
  showsGhost,
  TOTAL_LEVELS,
} from "@/lib/progress";

export type GameMode = "level" | "daily" | "weekly" | "zen" | "rift";
type PauseReason = "manual" | "system";

interface GameProps {
  mode?: GameMode;
  [key: string]: unknown;
}

export default function Game({ mode = "level" }: GameProps) {
  const [, playParams] = useRoute("/play/:id");
  const [, zenParams] = useRoute("/zen/:id");
  const [, riftParams] = useRoute("/rift/:id");
  const [, setLocation] = useLocation();

  // Pinned for the session: a timer tick past local midnight must not swap the
  // puzzle (and reset the board) under the player's line.
  const dailyKey = useMemo(() => getDateKey(), []);
  const dailyLevelId = useMemo(() => getDailyLevelId(dailyKey), [dailyKey]);
  const dailySpec = useMemo(() => getDailySpec(dailyKey), [dailyKey]);
  const weeklyChallenge = useMemo(() => getWeeklyChallenge(), []);

  const parsedId = mode === "zen" ? Number(zenParams?.id) : mode === "rift" ? Number(riftParams?.id) : Number(playParams?.id);
  const levelId = mode === "daily"
    ? dailyLevelId
    : mode === "weekly"
      ? weeklyChallenge.levelId
      : parsedId;

  const userId = useUserId();
  const { activeEffects, hasActiveEffect, getEffectValue, consumeEffectUse } = usePowerUps();
  const { incrementProgress, checkAchievements } = useAchievements();
  const { getThemeColors } = useTheme();
  const { toast } = useToast();
  const { t } = useI18n();
  const reducedMotion = useSettingsStore(state => state.reducedMotion);
  const showGhost = useSettingsStore(state => state.showGhost);
  const hardcore = useSettingsStore(state => state.hardcore);
  const hintTokens = useHintTokenStore(state => state.tokens);
  const spendTokens = useHintTokenStore(state => state.spendTokens);
  const addTokens = useHintTokenStore(state => state.addTokens);

  const isZen = mode === "zen";
  const isRift = mode === "rift";
  const isDaily = mode === "daily";
  const isWeekly = mode === "weekly";
  const isScored = !isZen;
  const allowLocked = isDaily || isWeekly;

  const levelQuery = useLevel(levelId, userId, allowLocked);
  const updateProgressMutation = useUpdateProgress();
  const queryClient = useQueryClient();

  const weeklyModifier = isWeekly ? weeklyChallenge.modifier : null;
  const mirrored = weeklyModifier === "mirror";
  const timeAttack = weeklyModifier === "time-attack";
  const noHints = weeklyModifier === "no-hints";
  const noUndo = weeklyModifier === "no-undo";

  // Daily and weekly runs use their own dedicated board, not a recycled
  // campaign level. The worker rebuilds the same board from the same spec.
  const challengeSpec: ChallengeSpec | null = isDaily
    ? dailySpec
    : isWeekly ? weeklyChallenge.spec : null;

  const generated = useMemo(
    () => (Number.isInteger(levelId) && levelId >= 1 && (levelId <= TOTAL_LEVELS || (isRift && isRiftLevel(levelId)))
      ? challengeSpec
        ? buildChallengeLevel(challengeSpec, { mirrored })
        : generateLevel(levelId)
      : null),
    [challengeSpec, isRift, levelId, mirrored],
  );

  const variant = useMemo(() => {
    if (!generated) return null;
    if (challengeSpec && "level" in generated) {
      const level = {
        ...generated.level,
        isLocked: false,
        isCompleted: false,
        stars: 0,
        bestTimeMs: null,
        bestMoves: null,
        bestScore: null,
        bestPath: null,
      };
      return {
        level,
        solution: generated.solution,
        mechanics: getLevelMechanics(generated.level, generated.solution),
      };
    }
    const raw = levelQuery.data;
    if (!raw) return null;
    const source = mirrored
      ? mirrorLevel(raw, generated.solution)
      : { level: raw, solution: generated.solution };
    return {
      level: source.level,
      solution: source.solution,
      mechanics: getLevelMechanics(source.level, source.solution),
    };
  }, [challengeSpec, generated, levelQuery.data, mirrored]);

  const level = variant?.level;
  const mechanics = variant?.mechanics ?? EMPTY_MECHANICS;
  const hintPath = variant?.solution;

  const canvasRef = useRef<GameCanvasHandle>(null);
  /** Celebration canvas lives inside the app so the result card can sit above it. */
  const confettiCanvasRef = useRef<HTMLCanvasElement>(null);
  const confettiGunRef = useRef<ReturnType<typeof confetti.create> | null>(null);
  const wonRef = useRef(false);
  const clockRef = useRef(createRunClock());
  const backtracksRef = useRef(0);
  /** Latest canvas line, kept so a throttled/unmount save never asks an unmounted canvas. */
  const latestPathRef = useRef<Point[]>([]);
  const resumeSaveRef = useRef<() => void>(() => {});
  /** Guards against a refetch re-running the restore for the level already open. */
  const resumeRestoredRef = useRef<string | null>(null);

  const [tutorialDismissed, setTutorialDismissed] = useState(false);
  const [showHint, setShowHint] = useState(false);
  /** Progressive hints: 0 = one step, 1 = three steps, 2 = the whole line. */
  const [hintTier, setHintTier] = useState(0);
  const [hintDisplayPath, setHintDisplayPath] = useState<Point[] | null>(null);
  const [hintDurationMs, setHintDurationMs] = useState(1_500);
  const [hintUsedThisLevel, setHintUsedThisLevel] = useState(false);
  const [hintPaidWithTokens, setHintPaidWithTokens] = useState(false);
  const [hasWon, setHasWon] = useState(false);
  const [showWinModal, setShowWinModal] = useState(false);
  const [mistakes, setMistakes] = useState(0);
  const [backtracks, setBacktracks] = useState(0);
  const [deadEnds, setDeadEnds] = useState(0);
  const [canvasKey, setCanvasKey] = useState(0);
  /** False until the first reset has run: the fresh board needs no remount. */
  const hasResetOnceRef = useRef(false);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [finalTimeMs, setFinalTimeMs] = useState(0);
  const [score, setScore] = useState(0);
  const [stars, setStars] = useState<StarCount>(1);
  const [starReasons, setStarReasons] = useState<string[]>([]);
  const [flawlessRun, setFlawlessRun] = useState(false);
  const [bestTimeMs, setBestTimeMs] = useState<number | null>(null);
  const [bestScore, setBestScore] = useState<number | null>(null);
  const [ghostPath, setGhostPath] = useState<Point[] | null>(null);
  /** The line that won this run, kept for the solve clip. */
  const [winPath, setWinPath] = useState<Point[]>([]);
  const [isNewBest, setIsNewBest] = useState(false);
  const [isNewBestScore, setIsNewBestScore] = useState(false);
  const [connectedCount, setConnectedCount] = useState(1);
  const [pauseReason, setPauseReason] = useState<PauseReason | null>(null);
  const [canUndo, setCanUndo] = useState(false);
  const [timerRunning, setTimerRunning] = useState(false);
  const [dailyStreak, setDailyStreak] = useState(0);
  /** The saved campaign line for this level, used to seed the canvas once. */
  const [resumeSeed, setResumeSeed] = useState<{ levelId: number; path: Point[] } | null>(null);
  /** A gentle, dismissible nudge when the line has not grown for a while. */
  const [idleNudge, setIdleNudge] = useState(false);
  const lastProgressAtRef = useRef<number>(Date.now());
  const idleNudgedRef = useRef(false);

  /** A no-server ghost race: the exact board, line and time live in the link. */
  const rivalShareUrl = useMemo(() => {
    const timeMs = finalTimeMs || elapsedMs;
    if (!level || winPath.length < 4 || timeMs <= 0) return undefined;
    const code = encodeRivalRun({
      board: { gridSize: level.gridSize, start: level.start, nodes: level.nodes },
      path: winPath,
      timeMs,
    });
    return code ? absoluteHashUrl(rivalRoute(code)) : undefined;
  }, [level, winPath, finalTimeMs, elapsedMs]);

  // Attempt limit: frontier campaign levels allow three tries (two restarts);
  // failing the third crashes the run back to level 1.
  const [frontier, setFrontier] = useState(false);
  const frontierRef = useRef(false);
  const [attemptsUsed, setAttemptsUsed] = useState(0);
  const attemptStartedRef = useRef(false);
  const [attemptStarted, setAttemptStarted] = useState(false);
  const [stuck, setStuck] = useState(false);
  const [confirmCrash, setConfirmCrash] = useState(false);
  const [crash, setCrash] = useState<{ levelId: number; lost: number; restartLevel: number } | null>(null);
  /** null follows the screen size; a tap on the zoom button overrides it. */
  const [bigBoardOverride, setBigBoardOverride] = useState<boolean | null>(null);
  const [introLevel, setIntroLevel] = useState<number | null>(null);
  const [chapterIntro, setChapterIntro] = useState<number | null>(null);
  const [bossIntro, setBossIntro] = useState<number | null>(null);
  // Three-attempt "system crash" is now an opt-in difficulty mode, not the
  // default. Normal play never loses unlocked levels after a bad run.
  const limited = mode === "level" && frontier && hardcore;
  const attemptNumber = attemptStarted ? attemptsUsed : Math.min(MAX_ATTEMPTS, attemptsUsed + 1);

  const parTimeMs = level
    ? Math.round(
      getParTimeMs(level.nodes.length)
      * mechanics.parMultiplier
      * (timeAttack ? 0.75 : 1),
    )
    : 0;
  // Challenge pace uses the board's own solver-adjusted par, not the campaign
  // par (which includes power-up and time-attack multipliers).
  const challengeParMs = challengeSpec && generated && "parMs" in generated ? generated.parMs : null;

  const freezeEffect = activeEffects.find(effect => effect.type === "time_freeze");
  const freezeEndAt = freezeEffect?.endTime ?? null;
  const [isFrozen, setIsFrozen] = useState(false);
  const pathRevealActive = activeEffects.some(
    effect => effect.type === "path_hint" && (!effect.endTime || Date.now() <= effect.endTime),
  );

  const getElapsed = useCallback(() => elapsedAt(clockRef.current, Date.now()), []);

  const isTimeFrozen = useCallback(
    () => usePowerUpsStore.getState().hasActiveEffect("time_freeze"),
    [],
  );

  const pauseGame = useCallback((reason: PauseReason = "manual") => {
    if (wonRef.current || clockRef.current.pausedAt !== null || !isScored) return;
    // Settle the freeze clock before pausing so stopped time is credited once, not twice.
    clockRef.current = pauseClock(clockRef.current, Date.now());
    setPauseReason(reason);
  }, [isScored]);

  const resumeGame = useCallback(() => {
    clockRef.current = resumeClock(clockRef.current, Date.now(), isTimeFrozen());
    setPauseReason(null);
  }, [isTimeFrozen]);

  const resetTransientState = useCallback(() => {
    wonRef.current = false;
    clockRef.current = createRunClock();
    latestPathRef.current = [];
    lastProgressAtRef.current = Date.now();
    idleNudgedRef.current = false;
    setIdleNudge(false);
    // Close the result card synchronously when the level changes. Leaving it
    // to the hasWon effect makes it linger over the next board for a frame.
    setShowWinModal(false);
    setShowHint(false);
    setHintTier(0);
    setHintDisplayPath(null);
    setHintDurationMs(1_500);
    setHintUsedThisLevel(false);
    setHintPaidWithTokens(false);
    setHasWon(false);
    setMistakes(0);
    backtracksRef.current = 0;
    setBacktracks(0);
    setDeadEnds(0);
    setElapsedMs(0);
    setFinalTimeMs(0);
    setScore(0);
    setStars(1);
    setStarReasons([]);
    setFlawlessRun(false);
    setIsNewBest(false);
    setIsNewBestScore(false);
    setConnectedCount(1);
    setPauseReason(null);
    setCanUndo(false);
    setTimerRunning(false);
    setDailyStreak(0);
    attemptStartedRef.current = false;
    setAttemptStarted(false);
    setStuck(false);
    stuckRef.current = false;
    setConfirmCrash(false);
    // A brand-new canvas already opens on a clean path, so remounting it here
    // would only throw that board away and make the level fade in twice.
    if (hasResetOnceRef.current) setCanvasKey(previous => previous + 1);
    else hasResetOnceRef.current = true;
    usePowerUpsStore.getState().removeEffect("path_hint");
    usePowerUpsStore.getState().removeEffect("time_freeze");
  }, []);

  const crashNow = useCallback(() => {
    if (!userId) return;
    // The crash keeps the last finished chapter open, so only the levels after
    // that checkpoint are actually lost.
    const clearedBefore = getProgress(userId).runCompleted.length;
    const crashed = crashRun(userId);
    const lost = Math.max(0, clearedBefore - crashed.runCompleted.length);
    playCrashSound();
    track("crash", { levelId, mode });
    frontierRef.current = true;
    setFrontier(true);
    setAttemptsUsed(0);
    setConfirmCrash(false);
    setStuck(false);
    setCrash({ levelId, lost, restartLevel: crashed.lastLevelId });
    // Not the level query: it would lock this board under the crash screen.
    void queryClient.invalidateQueries({ queryKey: [api.progress.get.path] });
    void queryClient.invalidateQueries({ queryKey: [api.levels.list.path] });
  }, [levelId, queryClient, userId]);

  // Each chapter gets its own key, scale and resolve chord.
  useEffect(() => {
    setAudioChapter(mode === "level" ? levelId : 0);
  }, [levelId, mode]);

  useEffect(() => {
    resetTransientState();
    setCrash(null);
    if (!userId) return;

    const progress = getProgress(userId);
    const record = getLevelRecord(progress, levelId);
    const dailyRecord = isDaily ? progress.daily.results[dailyKey] : null;
    const weeklyRecord = isWeekly ? getWeeklyResult(weeklyChallenge.weekKey) : null;

    setBestTimeMs(
      isDaily
        ? dailyRecord?.timeMs ?? null
        : isWeekly
          ? weeklyRecord?.timeMs ?? null
          : isRift ? readRiftProgress()[String(levelId)]?.bestTimeMs ?? null : record?.bestTimeMs ?? null,
    );
    setBestScore(isDaily || isWeekly ? null : record?.bestScore ?? null);

    // Attempts and the crash only exist in the opt-in hardcore mode.
    const isFrontier = mode === "level" && hardcore && isFrontierLevel(progress, levelId);
    const used = isFrontier ? getAttemptsUsed(progress, levelId) : 0;
    frontierRef.current = isFrontier;
    setFrontier(isFrontier);
    setAttemptsUsed(used);
    // Hardcore only: an abandoned last attempt ends the run. Normal play is
    // never punished for closing the app or switching levels.
    if (isFrontier && used >= MAX_ATTEMPTS) {
      crashNow();
      return;
    }

    setIntroLevel((mode === "level" || isRift) && MECHANIC_INTROS[levelId] && !hasSeenIntro(levelId) ? levelId : null);
    setBossIntro(mode === "level" && levelId % 25 === 0 && !hasSeenBossIntro(levelId) ? levelId : null);
    // Level 1 starts straight away: a new player should be playing, not reading.
    const openingChapter = mode === "level" && levelId > 1 ? chapters.find(item => item.from === levelId) : undefined;
    setChapterIntro(openingChapter && !hasSeenChapterIntro(openingChapter.id) ? openingChapter.id : null);

    if (mode === "level") {
      markLevelPlayed(userId, levelId);
      void queryClient.invalidateQueries({ queryKey: [api.progress.get.path, userId] });
    }
  }, [
    crashNow,
    dailyKey,
    hardcore,
    isDaily,
    isRift,
    isWeekly,
    levelId,
    mode,
    queryClient,
    resetTransientState,
    userId,
    weeklyChallenge.weekKey,
  ]);

  // Kept apart from the reset effect: a background refetch of the level must not
  // wipe the line, but the saved ghost still needs to follow the current record.
  useEffect(() => {
    if (isDaily || isWeekly || !level || !generated || !userId) {
      setGhostPath(null);
      return;
    }
    // Past the opening levels the board must be read from scratch, so the ghost
    // is not even loaded — a save from an earlier run stays untouched.
    const savedGhost = showsGhost(levelId)
      ? getLevelRecord(getProgress(userId), levelId)?.bestPath ?? null
      : null;
    const ghostMechanics = getLevelMechanics(level, generated.solution);
    setGhostPath(
      savedGhost && isValidPlayerPath(savedGhost, level, ghostMechanics) ? savedGhost : null,
    );
  }, [generated, isDaily, isWeekly, level, levelId, userId]);

  // A campaign line is saved while it is drawn. Reopening the same level seeds
  // the line and the clock from the save, but only when it is still a legal
  // partial run; a corrupt, foreign or impossible snapshot starts clean.
  useEffect(() => {
    if (mode !== "level" || !level || !generated) return;
    const key = `${mode}:${levelId}`;
    if (resumeRestoredRef.current === key) return;
    resumeRestoredRef.current = key;

    const snapshot = loadResumeState(levelId);
    if (!snapshot || !isResumablePath(snapshot.path, level, mechanics)) {
      clearResumeState();
      setResumeSeed(null);
      return;
    }

    // The first move already happened before the reload, so the clock continues
    // from the saved reading instead of waiting for another step.
    attemptStartedRef.current = true;
    clockRef.current = { ...createRunClock(), startedAt: Date.now() - snapshot.elapsedMs };
    setElapsedMs(snapshot.elapsedMs);
    setTimerRunning(true);
    setResumeSeed({ levelId, path: snapshot.path });
  }, [generated, level, levelId, mechanics, mode]);

  const persistResume = useCallback(() => {
    if (mode !== "level" || wonRef.current || !level) return;
    const path = latestPathRef.current;
    if (path.length < 2 || !isResumablePath(path, level, mechanics)) return;
    saveResumeState(levelId, path, getElapsed());
  }, [getElapsed, level, levelId, mechanics, mode]);
  resumeSaveRef.current = persistResume;

  // Writes are throttled to one every two seconds; page hide and unmount flush
  // the latest line immediately so closing the tab never loses the last steps.
  useEffect(() => {
    if (mode !== "level") return;
    const flush = () => resumeSaveRef.current();
    const interval = window.setInterval(flush, RESUME_SAVE_INTERVAL_MS);
    window.addEventListener("pagehide", flush);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener("pagehide", flush);
    };
  }, [mode]);

  useEffect(() => () => resumeSaveRef.current(), []);

  useEffect(() => {
    if (!timerRunning || hasWon || !isScored) return;
    const tick = () => setElapsedMs(getElapsed());
    tick();
    const interval = window.setInterval(tick, 200);
    return () => window.clearInterval(interval);
  }, [getElapsed, hasWon, isScored, timerRunning]);

  // The freeze expiry cannot wait for a render: a frozen clock keeps the shown
  // time constant, so React would never recompute the effect's end time.
  useEffect(() => {
    if (!freezeEffect) {
      setIsFrozen(false);
      return;
    }
    if (freezeEndAt === null) {
      setIsFrozen(true);
      return;
    }
    const remaining = freezeEndAt - Date.now();
    if (remaining <= 0) {
      setIsFrozen(false);
      return;
    }
    setIsFrozen(true);
    const timeout = window.setTimeout(() => {
      setIsFrozen(false);
      usePowerUpsStore.getState().removeEffect("time_freeze");
    }, remaining);
    return () => window.clearTimeout(timeout);
  }, [freezeEffect, freezeEndAt]);

  useEffect(() => {
    clockRef.current = setFrozen(clockRef.current, Date.now(), isFrozen);
  }, [isFrozen]);

  useEffect(() => {
    if (!pathRevealActive || !hintPath?.length) return;
    setShowHint(true);
    const timeout = window.setTimeout(() => {
      setShowHint(false);
      usePowerUpsStore.getState().removeEffect("path_hint");
    }, 5_000);
    return () => window.clearTimeout(timeout);
  }, [hintPath, pathRevealActive]);

  useEffect(() => {
    if (!showHint || pathRevealActive) return;
    const timeout = window.setTimeout(() => setShowHint(false), hintDurationMs);
    return () => window.clearTimeout(timeout);
  }, [hintDurationMs, pathRevealActive, showHint]);

  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") pauseGame("system");
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [pauseGame]);

  // Let the finished circuit light up before the result card (and any ad) covers it.
  useEffect(() => {
    if (!hasWon) {
      setShowWinModal(false);
      return;
    }
    const timeout = window.setTimeout(() => {
      showInterstitial();
      setShowWinModal(true);
    }, reducedMotion ? 0 : 1_400);
    return () => window.clearTimeout(timeout);
  }, [hasWon, reducedMotion]);

  useEffect(() => onPlatformPause(paused => {
    if (paused) pauseGame("system");
  }), [pauseGame]);

  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    const listener = CapacitorApp.addListener("appStateChange", ({ isActive }) => {
      if (!isActive) pauseGame("system");
    });
    return () => {
      void listener.then(entry => entry.remove());
    };
  }, [pauseGame]);

  // Ninety seconds without a new node is long enough to offer help. The nudge
  // only appears once per stall, never spends a token and never fires for a
  // finished board or while the game is paused.
  useEffect(() => {
    if (mode !== "level" || hasWon || pauseReason !== null) return;
    const interval = window.setInterval(() => {
      if (idleNudgedRef.current) return;
      if (Date.now() - lastProgressAtRef.current < 90_000) return;
      idleNudgedRef.current = true;
      setIdleNudge(true);
    }, 5_000);
    return () => window.clearInterval(interval);
  }, [hasWon, mode, pauseReason]);

  const handlePathChange = useCallback((visitedNodes: number, pathLength = 1, path?: Point[]) => {
    if (path) latestPathRef.current = path;
    lastProgressAtRef.current = Date.now();
    idleNudgedRef.current = false;
    setIdleNudge(false);
    setConnectedCount(visitedNodes);
    setCanUndo(pathLength > 1);
    if (pathLength > 1 && clockRef.current.startedAt === null) {
      clockRef.current = startRun(clockRef.current, Date.now(), isTimeFrozen());
      setTimerRunning(true);
      track("first_move", { levelId, mode });
    }
    // The first move of an attempt is what spends it, so opening a level and
    // looking at it is free. Only hardcore runs consume attempts at all.
    if (pathLength > 1 && hardcore && frontierRef.current && !attemptStartedRef.current && userId) {
      attemptStartedRef.current = true;
      setAttemptStarted(true);
      setAttemptsUsed(startAttempt(userId, levelId));
    }
  }, [hardcore, isTimeFrozen, levelId, mode, userId]);

  const handleBacktrack = useCallback((): boolean => {
    if (hasWon || backtracksRef.current >= MAX_BACKTRACKS) return false;
    backtracksRef.current += 1;
    setBacktracks(backtracksRef.current);

    if (hasActiveEffect("undo_protection")) {
      usePowerUpsStore.getState().removeEffect("undo_protection");
      return true;
    }
    setMistakes(current => current + 1);
    track("backtrack", { levelId, mode });
    return true;
  }, [hasActiveEffect, hasWon, levelId, mode]);

  const canOfferHint = !noHints;

  const handleHint = useCallback(() => {
    if (!canOfferHint || showHint || hintTier >= MAX_HINT_TIER || !level || !hintPath?.length) return;
    const currentPath = canvasRef.current?.getPath() ?? [level.start];
    const hint = buildHint(level, mechanics, currentPath, hintPath, hintTier);
    if (!hint) return;

    if (!isZen && hint.tokenCost > 0) {
      if (hintTokens < hint.tokenCost) {
        toast({
          title: t("hintTokenEmpty"),
          description: t("hintTokenEmptyDesc"),
        });
        return;
      }
      if (!spendTokens(hint.tokenCost)) return;
      setHintPaidWithTokens(true);
    } else if (!isZen) {
      // The first one-step nudge is free and does not cost a star.
      setHintPaidWithTokens(true);
    }

    setHintDisplayPath(hint.path);
    setHintDurationMs(hint.durationMs);
    setHintTier(hintTier + 1);
    setHintUsedThisLevel(true);
    setShowHint(true);
    const tierKeys: TranslationKey[] = ["hintTier1", "hintTier2", "hintTier3"];
    toast({ title: t(tierKeys[Math.min(2, hintTier)]) });
    track("hint", { levelId, mode });
  }, [
    canOfferHint,
    hintPath,
    hintTier,
    hintTokens,
    isZen,
    level,
    levelId,
    mechanics,
    mode,
    showHint,
    spendTokens,
    t,
    toast,
  ]);

  // One start per board and one quit when the player leaves it: the pair
  // shows exactly where a session ends.
  useEffect(() => {
    if (!userId || !Number.isInteger(levelId)) return;
    track("level_start", { levelId, mode });
    return () => track("quit", { levelId, mode });
  }, [levelId, mode, userId]);

  const stuckRef = useRef(false);
  const handleStuckChange = useCallback((isStuck: boolean) => {
    setStuck(isStuck);
    if (isStuck && !stuckRef.current) {
      stuckRef.current = true;
      setDeadEnds(count => count + 1);
      track("dead_end", { levelId, mode });
    }
    if (!isStuck) stuckRef.current = false;
  }, [levelId, mode]);

  const handleWin = useCallback((moves: number, completedPath: Point[]) => {
    if (wonRef.current || hasWon || !level || !userId) return;
    wonRef.current = true;
    clearResumeState();
    setHasWon(true);
    track("win", { levelId, mode });
    setShowHint(false);
    setStuck(false);
    setWinPath(completedPath);
    frontierRef.current = false;
    setFrontier(false);

    const colors = getThemeColors();
    const runTime = isScored ? getElapsed() : 0;
    setFinalTimeMs(runTime);

    const progressBefore = getProgress(userId);
    const riftBefore = isRift ? readRiftProgress()[String(levelId)] : undefined;
    const recordBefore = isRift ? null : getLevelRecord(progressBefore, levelId);
    const dailyRecordBefore = isDaily ? progressBefore.daily.results[dailyKey] : undefined;
    const weeklyRecordBefore = isWeekly ? getWeeklyResult(weeklyChallenge.weekKey) : null;
    const previousBest = isDaily
      ? dailyRecordBefore?.timeMs ?? null
      : isWeekly
        ? weeklyRecordBefore?.timeMs ?? null
        : isRift ? riftBefore?.bestTimeMs ?? null : recordBefore?.bestTimeMs ?? null;

    const finalStars = isScored
      ? calculateStars({
        mistakes,
        hintsUsed: hintUsedThisLevel && !hintPaidWithTokens,
        deadEnds,
        timeMs: runTime,
        parTimeMs,
      })
      : 3;
    const multiplier = getEffectValue("score_multiplier");
    const finalScore = calculateScore({
      nodeCount: level.nodes.length,
      stars: finalStars,
      timeMs: runTime,
      multiplier,
    });

    const reasons: string[] = [];
    if (isScored) {
      if (hintUsedThisLevel && !hintPaidWithTokens) reasons.push(t("usedHint"));
      if (mistakes > 0) reasons.push(t(mistakes === 1 ? "backtrack" : "backtracks", { count: mistakes }));
      if (deadEnds > 0) reasons.push(t("deadEndStar", { count: deadEnds }));
      if (reasons.length === 0 && !hintUsedThisLevel) reasons.push(t("flawless"));
    }
    setFlawlessRun(isScored && reasons.length === 1 && reasons[0] === t("flawless"));

    setStars(finalStars);
    setScore(finalScore);
    setStarReasons(reasons);
    setIsNewBest(isScored && (previousBest === null || runTime < previousBest));
    setIsNewBestScore(isScored && !isDaily && !isWeekly
      && (recordBefore?.bestScore === null || recordBefore?.bestScore === undefined
        || finalScore > recordBefore.bestScore));
    setBestTimeMs(current => (!isScored
      ? current
      : current === null ? runTime : Math.min(current, runTime)));
    setBestScore(current => (isScored && !isDaily && !isWeekly
      ? current === null ? finalScore : Math.max(current, finalScore)
      : current));
    if (isScored && !isDaily && !isWeekly && (previousBest === null || runTime <= previousBest)) {
      setGhostPath(completedPath);
    }

    if (isDaily) {
      const daily = recordDailyResult(userId, dailyKey, {
        levelId,
        timeMs: runTime,
        stars: finalStars,
      });
      setDailyStreak(daily.streak);
      void submitDaily(dailyKey, runTime, completedPath);
      if (!dailyRecordBefore) addTokens(1);
      void queryClient.invalidateQueries({ queryKey: [api.progress.get.path, userId] });
    } else if (isWeekly) {
      saveWeeklyResult({
        weekKey: weeklyChallenge.weekKey,
        levelId,
        modifier: weeklyChallenge.modifier,
        timeMs: runTime,
        stars: finalStars,
        completedAt: Date.now(),
      });
      void submitWeekly(weeklyChallenge.weekKey, runTime, completedPath);
      if (!weeklyRecordBefore) addTokens(1);
      void queryClient.invalidateQueries({ queryKey: [api.progress.get.path, userId] });
    } else if (isRift) {
      saveRiftResult(levelId, finalStars, runTime);
    } else if (mode === "level") {
      updateProgressMutation.mutate({
        userId,
        levelId,
        completed: true,
        hintsUsed: hintUsedThisLevel,
        stars: finalStars,
        timeMs: runTime,
        moves,
        mistakes,
        score: finalScore,
        path: completedPath,
      });
      scheduleProgressPush(userId);

      void submitStars(getTotalStars(getProgress(userId)) + Math.max(0, finalStars - (recordBefore?.stars ?? 0)));

      const season = getActiveSeason();
      if (season && recordSeasonClear(season, levelId)) {
        addTokens(season.season.rewardTokens);
        toast({ title: t("seasonCompleteTitle"), description: t("seasonCompleteDesc", { tokens: season.season.rewardTokens }) });
      }

      const wasCompleted = recordBefore?.completed ?? level.isCompleted;
      if (!wasCompleted) {
        incrementProgress("levels_completed");
        if (levelId % 10 === 0) {
          addTokens(1);
          toast({ title: t("hintTokenEarned"), description: t("hintTokenEarnedDesc") });
        }
      }
      if (!wasCompleted && mistakes === 0) incrementProgress("perfect_levels");
      if (!wasCompleted && !hintUsedThisLevel) incrementProgress("no_hints_used");
      if (runTime < 30_000) incrementProgress("speed_run");
      const newlyUnlocked = checkAchievements();
      newlyUnlocked.forEach(achievement => {
        toast({
          title: t("achievementUnlocked", { name: content.achievement(achievement).name }),
          description: content.achievement(achievement).description,
        });
      });
      if (newlyUnlocked.length > 0) addTokens(newlyUnlocked.length);

      if (!wasCompleted && levelId % 5 === 0) {
        const reward = powerUps[Math.floor(levelId / 5) % powerUps.length];
        usePowerUpsStore.getState().addPowerUp(reward);
        toast({
          title: t("powerUpEarned"),
          description: t("powerUpEarnedDesc", { icon: reward.icon, name: reward.name }),
        });
      }
    }

    // Score Boost only covers campaign levels; practice, daily and weekly
    // runs never store a score, so consuming a charge there would waste it.
    if (mode === "level" && hasActiveEffect("score_multiplier")) {
      consumeEffectUse("score_multiplier");
    }
    usePowerUpsStore.getState().removeEffect("time_freeze");
    usePowerUpsStore.getState().removeEffect("path_hint");

    if (!reducedMotion && isScored) {
      const celebration = confettiCanvasRef.current;
      if (celebration) {
        // Drawn into the page's own canvas, not the library's body-level one:
        // the win card is painted after it, so the confetti can never cover the
        // stats it is celebrating.
        confettiGunRef.current ??= confetti.create(celebration, { resize: true });
        void confettiGunRef.current({
          particleCount: 110,
          spread: 75,
          origin: { y: 0.6 },
          // No white pieces: the win stays in neon colours.
          colors: [...colors.neon.filter(color => color.toLowerCase() !== "#ffffff"), "#ff3bd4"],
        });
      }
    }
  }, [
    addTokens,
    checkAchievements,
    consumeEffectUse,
    dailyKey,
    getEffectValue,
    getElapsed,
    getThemeColors,
    hasActiveEffect,
    hasWon,
    hintPaidWithTokens,
    hintUsedThisLevel,
    incrementProgress,
    isDaily,
    isScored,
    isWeekly,
    level,
    levelId,
    mistakes,
    mode,
    parTimeMs,
    t,
    queryClient,
    reducedMotion,
    toast,
    updateProgressMutation,
    userId,
    weeklyChallenge.modifier,
    weeklyChallenge.weekKey,
  ]);

  /** Feeds the recorded clip from the win screen. */
  const handleSaveClip = useCallback(async (): Promise<ClipOutcome> => {
    if (!level) return "failed";
    const clipPath = winPath.length > 1 ? winPath : hintPath ?? [];
    if (clipPath.length < 2) return "failed";
    return shareSolveClip({
      levelId,
      gridSize: level.gridSize,
      nodes: level.nodes,
      path: clipPath,
      timeMs: finalTimeMs || elapsedMs,
      stars,
      label: isDaily
        ? upper(t("dailyChallenge"))
        : isWeekly
          ? upper(t("weeklyChallenge"))
          : isRift
            ? `${upper(t("riftName"))} ${levelId}`
            : undefined,
    });
  }, [elapsedMs, finalTimeMs, hintPath, isDaily, isRift, isWeekly, level, levelId, stars, t, winPath]);

  const handleNext = () => {
    if (isRift) {
      setLocation(levelId < RIFT_LAST_LEVEL ? `/rift/${levelId + 1}` : "/");
    } else if (mode === "level") {
      setLocation(levelId < TOTAL_LEVELS ? `/play/${levelId + 1}` : "/");
    } else {
      setLocation("/");
    }
  };

  useEffect(() => {
    if (stuck && !hasWon) playDeadEndSound();
  }, [hasWon, stuck]);

  /** A restart or retry throws the half-drawn line away for good. */
  const restartLevel = useCallback(() => {
    clearResumeState();
    setResumeSeed(null);
    resetTransientState();
  }, [resetTransientState]);

  const handleRestart = useCallback(() => {
    if (frontierRef.current && attemptStartedRef.current && attemptsUsed >= MAX_ATTEMPTS) {
      setConfirmCrash(true);
      return;
    }
    restartLevel();
  }, [attemptsUsed, restartLevel]);

  const handleCrashRestart = () => {
    const restartAt = crash?.restartLevel ?? 1;
    setCrash(null);
    if (levelId === restartAt) restartLevel();
    else setLocation(`/play/${restartAt}`);
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.isContentEditable
        || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))) return;
      if (document.querySelector('[role="dialog"][data-state="open"]')) return;
      if (crash || confirmCrash || introLevel !== null || chapterIntro !== null) return;

      if (event.key.toLowerCase() === "p") {
        if (!isScored) return;
        event.preventDefault();
        if (pauseReason) resumeGame();
        else pauseGame("manual");
        return;
      }

      if (hasWon || pauseReason) return;

      const key = event.key.toLowerCase();
      if (key === "h") {
        event.preventDefault();
        handleHint();
      } else if (key === "r") {
        event.preventDefault();
        handleRestart();
      } else if (key === "u" || key === "z") {
        event.preventDefault();
        canvasRef.current?.undo();
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [chapterIntro, confirmCrash, crash, introLevel, handleHint, handleRestart, hasWon, isScored, pauseReason, pauseGame, resumeGame]);

  const crashModal = (
    <CrashModal
      open={crash !== null}
      levelId={crash?.levelId ?? levelId}
      lostLevels={crash?.lost ?? 0}
      restartLevel={crash?.restartLevel ?? 1}
      reducedMotion={reducedMotion}
      onRestartRun={handleCrashRestart}
      onMenu={() => {
        setCrash(null);
        setLocation("/");
      }}
    />
  );

  // A crash on entry (an abandoned last attempt) can lock this level before it
  // ever renders, so the crash screen must not depend on the board.
  if (crash && !level) {
    return <div className="h-full w-full bg-background">{crashModal}</div>;
  }

  if (levelQuery.isLoading) {
    return (
      <div className="flex h-full w-full items-center justify-center bg-background">
        <Loader2 className="h-10 w-10 animate-spin text-primary" />
      </div>
    );
  }

  if (!level) {
    return (
      <div className="flex h-full w-full flex-col items-center justify-center gap-4 bg-background text-destructive">
        <h2 className="text-2xl font-bold">{t("levelUnavailable")}</h2>
        <p className="text-muted-foreground">
          {t("levelUnavailableDesc")}
        </p>
        <button onClick={() => setLocation("/")} className="underline">
          {t("returnToMenu")}
        </button>
      </div>
    );
  }

  // A DOM description of the board for screen readers: the canvas alone only
  // announced "N of M nodes", with no way to know where anything was.
  const boardDescription = level
    ? t("boardDescription", {
      size: level.gridSize,
      startX: level.start.x + 1,
      startY: level.start.y + 1,
      rows: Array.from({ length: level.gridSize }, (_, y) => {
        const xs = level.nodes.filter(node => node.y === y).map(node => node.x + 1).sort((a, b) => a - b);
        return xs.length ? `${y + 1}: ${xs.join(", ")}` : "";
      }).filter(Boolean).join("; "),
    })
    : undefined;
  const firstRun = userId ? getProgress(userId).completed.length === 0 : false;
  const tutorialTipKeys: TranslationKey[] = ["tutorialTip1", "tutorialTip2", "tutorialTip3"];
  const tutorialText = tutorialTipKeys[Math.min(2, Math.max(0, levelId - 1))];
  const tutorialTip = mode === "level" && levelId >= 1 && levelId <= 3 && firstRun && !tutorialDismissed;

  const potentialStars = calculateStars({
    mistakes,
    hintsUsed: hintUsedThisLevel && !hintPaidWithTokens,
    deadEnds,
    timeMs: elapsedMs,
    parTimeMs,
  });

  // The chapter gives every level a place in the campaign.
  const chapterName = mode === "level"
    ? upper(content.chapter(getChapterForLevel(levelId)).name)
    : isRift ? upper(t("riftName")) : undefined;

  const modeTitle = isDaily
    ? undefined
    : isWeekly
      ? upper(t("weeklyChallenge"))
      : isZen
        ? `ZEN · ${upper(t("level"))} ${levelId}`
        : undefined;
  const modeSubtitle = isWeekly
    ? t(weeklyModifierKeys[weeklyChallenge.modifier].label)
    : isZen
      ? t("practiceNoRecords")
      : undefined;

  // A 13x13 board leaves ~27 px cells on a phone; the zoom view follows the
  // line's head so the cells stay big enough to read.
  const autoBigBoard = level.gridSize >= 11
    && typeof window !== "undefined"
    && window.innerWidth < 700;
  const bigBoard = bigBoardOverride ?? autoBigBoard;

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-background">
      <Header
        levelId={levelId}
        isDaily={isDaily}
        title={modeTitle}
        subtitle={limited ? `${upper(t("attemptOf", { n: attemptNumber, max: MAX_ATTEMPTS }))} · ${chapterName}` : modeSubtitle ?? chapterName}
        timeMs={elapsedMs}
        stars={hasWon ? stars : potentialStars}
        isFrozen={isFrozen}
        parTimeMs={parTimeMs}
        isBoss={mechanics.isBoss}
        hideTimer={isZen}
        hideStars={isZen}
        hintTokens={isZen ? -1 : hintTokens}
        hintDisabled={!canOfferHint}
        onHint={handleHint}
        hintExhausted={hintTier >= MAX_HINT_TIER}
        isHintLoading={false}
        onUndo={() => canvasRef.current?.undo()}
        canUndo={canUndo && !hasWon && !noUndo && backtracks < MAX_BACKTRACKS}
        undoDisabled={noUndo}
        undoRemaining={Math.max(0, MAX_BACKTRACKS - backtracks)}
        restartsLeft={limited ? MAX_ATTEMPTS - attemptNumber : undefined}
        onRestart={handleRestart}
      />

      <div
        className="h-1 w-full flex-shrink-0 bg-white/5"
        role="progressbar"          aria-label={t("nodesConnected")}
        aria-valuemin={1}
        aria-valuemax={level.nodes.length}
        aria-valuenow={connectedCount}
      >
        <div
          className="h-full bg-primary transition-[width] duration-200"
          style={{ width: `${(connectedCount / level.nodes.length) * 100}%` }}
        />
      </div>

      {idleNudge && !hasWon && !showHint && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-300/30 bg-amber-300/10 px-3 py-2 text-xs text-foreground">
          <span className="font-exo">{t("hintTier1")}</span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => { setIdleNudge(false); handleHint(); }}
              className="font-orbitron uppercase tracking-wider text-amber-300 hover:underline"
            >
              {t("hintReveal")}
            </button>
            <button
              type="button"
              onClick={() => setIdleNudge(false)}
              aria-label={t("close")}
              className="text-muted-foreground hover:text-foreground"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}

      {tutorialTip && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-primary/20 bg-primary/5 px-3 py-2 text-xs text-foreground">
          <span>{t(tutorialText)}</span>
          <button
            type="button"
            onClick={() => setTutorialDismissed(true)}
            className="font-orbitron uppercase tracking-wider text-primary hover:underline"
          >
            {t("tutorialDismiss")}
          </button>
        </div>
      )}

      {(mechanics.oneWays.length > 0 || mechanics.pairs.length > 0 || mechanics.portals.length > 0
        || mechanics.syncNodes.length > 0 || mechanics.phaseNodes.length > 0 || mechanics.flipArrows.length > 0
        || mechanics.blackout) && (
        <div className="flex items-center gap-x-3 gap-y-0.5 overflow-x-auto whitespace-nowrap border-b border-white/5 bg-background/40 px-2 py-1 font-exo text-[10px] text-muted-foreground sm:flex-wrap sm:justify-center sm:whitespace-normal">
          {mechanics.oneWays.length > 0 && <span>{t("symbolOneWay")}</span>}
          {mechanics.pairs.length > 0 && <span>{t("symbolPairs")}</span>}
          {mechanics.portals.length > 0 && <span>{t("symbolPortals")}</span>}
          {mechanics.syncNodes.length > 0 && <span className="text-emerald-300/90">{t("symbolSync")}</span>}
          {mechanics.phaseNodes.length > 0 && <span className="text-orange-300/90">{t("symbolPhase")}</span>}
          {mechanics.flipArrows.length > 0 && <span className="text-fuchsia-300/90">{t("symbolFlip")}</span>}
          {mechanics.blackout && <span className="text-indigo-300/90">{t("symbolBlackout")}</span>}
        </div>
      )}

      <main className="relative flex w-full flex-1 items-center justify-center overflow-hidden px-2 py-2 md:px-4 md:py-4">
        {mode === "level" && <ChapterAtmosphere levelId={levelId} />}
        <div className="menu-grid pointer-events-none absolute inset-0 z-0" />
        {level.gridSize >= 11 && (
          <Button
            variant="outline"
            size="sm"
            aria-label={t("bigBoard")}
            aria-pressed={bigBoard}
            onClick={() => setBigBoardOverride(!bigBoard)}
            className="absolute right-2 top-2 z-20 h-8 w-8 border-white/15 p-0 text-foreground/80 hover:border-primary hover:bg-primary/10 hover:text-primary"
          >
            {bigBoard ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
          </Button>
        )}
        <div className="relative z-10 flex h-full w-full items-center justify-center pb-20 sm:pb-0">
          <div className="h-full max-h-[calc(100dvh-120px)] w-full max-w-4xl">
            <GameCanvas
              key={canvasKey}
              ref={canvasRef}
              level={level}
              mechanics={mechanics}
              initialPath={resumeSeed?.levelId === levelId ? resumeSeed.path : undefined}
              ghostPath={!isDaily && !isWeekly && !mechanics.blackout ? ghostPath : null}
              showGhost={showGhost}
              disableUndo={noUndo || backtracks >= MAX_BACKTRACKS}
              gridLabel={t("gridLabel", { size: level.gridSize })}
              statusText={t("nodesConnectedStatus", { connected: connectedCount, total: level.nodes.length })}
              boardDescription={boardDescription}
              onComplete={handleWin}
              showHint={showHint}
              hintPath={hintDisplayPath ?? hintPath}
              onBacktrack={handleBacktrack}
              onPathChange={handlePathChange}
              onStuckChange={handleStuckChange}
              zoom={bigBoard ? 1.8 : 1}
              reducedMotion={reducedMotion}
              paused={hasWon || pauseReason !== null || confirmCrash || crash !== null || introLevel !== null || chapterIntro !== null || bossIntro !== null}
              celebrate={hasWon && !showWinModal}
              celebrationColor={chapterAccentForLevel(levelId)}
              boss={mechanics.isBoss}
            />
          </div>
        </div>

        {pauseReason !== null && !hasWon && (
          <div className="absolute inset-0 z-30 flex flex-col items-center justify-center gap-4 bg-background/85 px-6 text-center backdrop-blur-md">
            <div className="flex h-16 w-16 items-center justify-center rounded-2xl border border-primary/30 bg-primary/10">
              <Pause className="h-8 w-8 text-primary" />
            </div>
            <div className="space-y-1">
              <h2 className="font-orbitron text-2xl font-bold tracking-wide">{t("paused")}</h2>
              <p className="max-w-xs font-exo text-sm text-muted-foreground">
                {pauseReason === "system" ? t("pausedSystem") : t("pausedManual")}
              </p>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button
                onClick={resumeGame}
                className="bg-primary font-bold text-background hover:bg-primary/90"
              >
                <Play className="mr-2 h-4 w-4" />
                {t("resume")}
              </Button>
              <Button variant="outline" onClick={handleRestart} className="border-white/15">
                {t("restartLevel")}
              </Button>
            </div>
            <p className="font-exo text-[11px] text-muted-foreground/70">
              {t("pressResume")}
            </p>
          </div>
        )}
        <DeadEndOverlay
          open={stuck && !hasWon && pauseReason === null && crash === null}
          undoLeft={noUndo ? 0 : Math.max(0, MAX_BACKTRACKS - backtracks)}
          attemptsLeft={limited ? MAX_ATTEMPTS - attemptNumber : null}
          onUndo={() => canvasRef.current?.undo()}
          onRestart={() => (limited && attemptNumber >= MAX_ATTEMPTS ? crashNow() : restartLevel())}
        />
        <BossIntro
          levelId={bossIntro}
          combo={mechanics.bossCombo}
          onClose={() => {
            if (bossIntro !== null) markBossIntroSeen(bossIntro);
            setBossIntro(null);
          }}
        />
        <ChapterIntro
          chapterId={chapterIntro}
          onClose={() => {
            if (chapterIntro !== null) markChapterIntroSeen(chapterIntro);
            setChapterIntro(null);
          }}
        />
        <MechanicIntro
          levelId={chapterIntro === null && bossIntro === null ? introLevel : null}
          onClose={() => {
            if (introLevel !== null) markIntroSeen(introLevel);
            setIntroLevel(null);
          }}
        />
        <LastAttemptConfirm
          open={confirmCrash && crash === null}
          onCancel={() => setConfirmCrash(false)}
          onConfirm={crashNow}
        />

        {/* Phone thumb zone: the same three actions as the header, within reach. */}
        <div
          className="pointer-events-none fixed inset-x-0 bottom-0 z-20 sm:hidden"
          style={{ paddingBottom: "calc(env(safe-area-inset-bottom, 0px) + 8px)" }}
        >
          <div className="pointer-events-auto mx-3 flex items-stretch gap-2 rounded-xl border border-white/10 bg-background/90 p-2 backdrop-blur">
            <Button
              variant="outline"
              onClick={() => canvasRef.current?.undo()}
              disabled={!canUndo || hasWon || noUndo || backtracks >= MAX_BACKTRACKS}
              aria-label={t("undo")}
              className="h-11 flex-1 border-white/15"
            >
              <Undo2 className="h-5 w-5" />
            </Button>
            <Button
              onClick={handleHint}
              disabled={!canOfferHint || hasWon}
              aria-label={t("hintReveal")}
              className="h-11 flex-1 bg-primary font-bold text-background hover:bg-primary/90"
            >
              <Lightbulb className="h-5 w-5" />
            </Button>
            <Button
              variant="outline"
              onClick={handleRestart}
              aria-label={t("restartLevel")}
              className="h-11 flex-1 border-white/15"
            >
              <RotateCcw className="h-5 w-5" />
            </Button>
          </div>
        </div>
      </main>

      {crashModal}

      <canvas
        ref={confettiCanvasRef}
        aria-hidden
        className="pointer-events-none fixed inset-0 z-40 h-full w-full"
      />

      <WinModal
        isOpen={showWinModal}
        levelId={levelId}
        score={score}
        stars={stars}
        timeMs={finalTimeMs || elapsedMs}
        bestTimeMs={bestTimeMs}
        bestScore={bestScore}
        isNewBest={isNewBest}
        isNewBestScore={isNewBestScore}
        isDaily={isDaily}
        isWeekly={isWeekly}
        isZen={isZen}
        dailyStreak={dailyStreak}
        starReasons={starReasons}
        flawless={flawlessRun}
        parTimeMs={parTimeMs}
        challengePoints={challengeParMs ? challengeScore(finalTimeMs || elapsedMs, challengeParMs) : undefined}
        onNext={handleNext}
        onReplay={restartLevel}
        onSaveClip={handleSaveClip}
        shareUrl={rivalShareUrl}
      />
    </div>
  );
}
