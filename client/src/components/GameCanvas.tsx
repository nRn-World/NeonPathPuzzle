import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { type LevelResponse, type Point } from "@shared/schema";
import { createMoveRules, EMPTY_MECHANICS, type LevelMechanics } from "@shared/mechanics";
import { motion } from "framer-motion";
import { playMoveSound, playBacktrackSound, playMilestoneHaptic, playWinSound, playSurgeSound } from "@/lib/sounds";
import { useTheme } from "@/hooks/use-theme";
import { useSettingsStore } from "@/lib/settings";
import { useI18n } from "@/lib/i18n";
import { undoLastStep } from "@/lib/undoPath";
import { drawHeadChevron, drawNodeModel } from "@/lib/nodeModel";

export const MAX_BACKTRACKS = 3;

export interface GameCanvasHandle {
  undo: () => void;
  restart: () => void;
  /** Snapshot of the line as played, for solver-based progressive hints. */
  getPath: () => Point[];
}

export interface GameCanvasProps {
  level: LevelResponse;
  onComplete: (moves: number, path: Point[]) => void;
  showHint: boolean;
  hintPath?: Point[];
  /** A saved campaign line to open the board with; must start on the start node. */
  initialPath?: Point[];
  onBacktrack: () => boolean;
  onPathChange?: (visitedNodes: number, pathLength: number, path?: Point[]) => void;
  reducedMotion?: boolean;
  paused?: boolean;
  mechanics?: LevelMechanics;
  ghostPath?: Point[] | null;
  showGhost?: boolean;
  disableUndo?: boolean;
  gridLabel?: string;
  statusText?: string;
  /** Screen-reader description of the board: rows of node coordinates. */
  boardDescription?: string;
  /** Fires with true when the line has no legal forward move left. */
  onStuckChange?: (stuck: boolean) => void;
  /** Draws the board larger than the viewport and follows the line's head. */
  zoom?: number;
  /** Milliseconds per node for the chase stream that runs along the player's line. */
  chaseMsPerNode?: number;
  /** Fires once when the chase stream reaches the line's head or the line backs past it. */
  onShortCircuit?: () => void;
  /** Keeps the canvas animating during the pre-result "power surge" window. */
  celebrate?: boolean;
  /** Chapter accent used by the surge, shockwave and boss frame. */
  celebrationColor?: string;
  /** Boss levels get a distinct, slowly pulsing board frame. */
  boss?: boolean;
  /** Ghost pace in ms per cell; defaults to the looping personal-best ghost. */
  ghostPaceMsPerCell?: number;
  /** performance.now() timestamp when a live ghost race started. */
  ghostStartAt?: number | null;
}

interface Particle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  maxLife: number;
  size: number;
  color: string;
}

/** A node the line just reached: it pops and throws a ring. */
interface NodePop {
  x: number;
  y: number;
  at: number;
}

/** Combo text that floats up from the head. */
interface FloatingText {
  text: string;
  x: number;
  y: number;
  at: number;
}

interface Metrics {
  cellSize: number;
  dpr: number;
  size: number;
  /** Board pixels hidden to the left/top of the viewport while zoomed in. */
  offsetX: number;
  offsetY: number;
}

const pointKey = (point: Point) => `${point.x},${point.y}`;

const SYNC_COLOR = "#00e5a0";
const PHASE_COLOR = "#ff9f43";
const FLIP_COLOR = "#e056fd";

/** One or two small dots: 1 = odd positions, 2 = even positions. */
function drawParityDots(context: CanvasRenderingContext2D, x: number, y: number, parity: 0 | 1, radius: number, color: string) {
  const count = parity === 0 ? 2 : 1;
  context.fillStyle = color;
  for (let index = 0; index < count; index++) {
    context.beginPath();
    context.arc(x + (index - (count - 1) / 2) * radius * 2.6, y, radius, 0, Math.PI * 2);
    context.fill();
  }
}

function drawArrow(
  context: CanvasRenderingContext2D,
  x: number,
  y: number,
  dx: number,
  dy: number,
  cell: number,
  color: string,
  dashed: boolean,
) {
  const length = cell * 0.24;
  const tipX = x + dx * length;
  const tipY = y + dy * length;
  context.save();
  context.strokeStyle = color;
  context.lineWidth = Math.max(1.5, cell * 0.04);
  context.lineCap = "round";
  if (dashed) context.setLineDash([cell * 0.04, cell * 0.04]);
  context.beginPath();
  context.moveTo(x + dx * cell * 0.06, y + dy * cell * 0.06);
  context.lineTo(tipX, tipY);
  context.moveTo(tipX, tipY);
  context.lineTo(tipX - dx * cell * 0.09 - dy * cell * 0.07, tipY - dy * cell * 0.09 + dx * cell * 0.07);
  context.moveTo(tipX, tipY);
  context.lineTo(tipX - dx * cell * 0.09 + dy * cell * 0.07, tipY - dy * cell * 0.09 - dx * cell * 0.07);
  context.stroke();
  context.restore();
}
/** Cells around the head that stay lit on blackout boards. */
const BLACKOUT_RADIUS = 2.6;
/** How long a hint takes to draw itself. */
const HINT_DRAW_MS = 650;
/** A hint that has to send the line backwards uses its own colour. */
const HINT_REWIND_COLOR = "#ffb020";
/** Ghost race pace: milliseconds per grid step, plus the pause before it laps. */
const GHOST_MS_PER_CELL = 220;
const GHOST_HOLD_MS = 1200;
const STREAM_CORE = "#fff7c2";
const STREAM_GLOW = "#ffe066";
// Juice. The words are hard-coded until i18n covers them.
const FLOW_LABEL = "FLOW";
/** Steps closer together than this continue the flow combo. */
const FLOW_WINDOW_MS = 350;
/** Every this many steps of one combo, floating "FLOW x" text rises from the head. */
const FLOW_COMBO_STEP = 5;
const FLOW_TEXT_MS = 700;
const NODE_POP_MS = 220;
const NODE_RING_MS = 320;
/** Trailing segments of the line that glow like a comet. */
const COMET_SEGMENTS = 4;
const SHAKE_MS = 300;
const BANNER_MS = 1300;
/** The cinematic surge lasts exactly as long as the pre-result pause. */
const SURGE_MS = 1000;
/** Win effects stay in neon colours; the default theme's accent is white. */
const WIN_PINK = "#ff3bd4";
/** Gap between canvas text and the board's edge. */
const TEXT_PAD = 6;
const clamp = (value: number, min: number, max: number) => (min > max ? (min + max) / 2 : Math.min(Math.max(value, min), max));
const EASE_BACK = 1.70158;

/** Overshoots past 1 and settles back: used for the node pop and the verdict entrance. */
function easeOutBack(x: number) {
  const u = x - 1;
  return 1 + (EASE_BACK + 1) * u * u * u + EASE_BACK * u * u;
}

/** Node pop over 0..1: swells to 1.35 with an easeOutBack rise, then settles to 1. */
function popScale(progress: number) {
  if (progress < 0.45) return 1 + 0.35 * easeOutBack(progress / 0.45);
  const fall = (progress - 0.45) / 0.55;
  return 1 + 0.35 * (1 - fall) * (1 - fall);
}

export const GameCanvas = forwardRef<GameCanvasHandle, GameCanvasProps>(function GameCanvas(
  {
    level,
    onComplete,
    showHint,
    hintPath,
    initialPath,
    onBacktrack,
    onPathChange,
    reducedMotion = false,
    paused = false,
    mechanics = EMPTY_MECHANICS,
    ghostPath = null,
    showGhost = true,
    disableUndo = false,
    gridLabel,
    statusText,
    boardDescription,
    onStuckChange,
    zoom = 1,
    chaseMsPerNode,
    onShortCircuit,
    celebrate = false,
    celebrationColor,
    boss = false,
    ghostPaceMsPerCell,
    ghostStartAt = null,
  },
  ref,
) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const { getThemeColors, currentTheme } = useTheme();
  const { t } = useI18n();
  // The render loop reads the win verdict through a ref, so a language switch needs no new loop.
  const verdictRef = useRef({ perfect: "", clear: "" });
  verdictRef.current = { perfect: t("winPerfect"), clear: t("winClear") };
  const colorBlind = useSettingsStore(state => state.colorBlind);

  const [path, setPath] = useState<Point[]>([level.start]);
  const pathRef = useRef<Point[]>([level.start]);
  const [isDragging, setIsDragging] = useState(false);

  const metricsRef = useRef<Metrics>({ cellSize: 0, dpr: 1, size: 0, offsetX: 0, offsetY: 0 });
  const lastPointerRef = useRef<Point | null>(null);
  const wonRef = useRef(false);
  const particlesRef = useRef<Particle[]>([]);
  const lastFrameRef = useRef(0);
  /** When the current hint started drawing; null while no hint is shown. */
  const hintStartRef = useRef<number | null>(null);
  /** Glow shadows are the costly part of a frame; they switch off on slow devices. */
  const lowQualityRef = useRef(false);
  const slowFramesRef = useRef(0);
  const previousPathLengthRef = useRef(1);
  const celebrateAtRef = useRef<number | null>(null);
  /** Chase stream: when it was started (first move), when it froze (win), and whether it shorted. */
  const chaseStartRef = useRef<number | null>(null);
  const chaseEndRef = useRef<number | null>(null);
  const shortedRef = useRef(false);
  /** Juice state: node pops, the flow combo, its floating text, and whether the run is still perfect. */
  const nodePopsRef = useRef<NodePop[]>([]);
  const comboRef = useRef(0);
  const lastStepAtRef = useRef(-Infinity);
  const flowTextRef = useRef<FloatingText | null>(null);
  const perfectRef = useRef(true);
  /** Latest render, so a timer can redraw once static text should have faded (reduced motion). */
  const renderRef = useRef<(time: number) => void>(() => {});

  const callbacksRef = useRef({ onComplete, onBacktrack, onPathChange, onStuckChange, onShortCircuit });
  callbacksRef.current = { onComplete, onBacktrack, onPathChange, onStuckChange, onShortCircuit };

  const nodeKeys = useMemo(() => new Set(level.nodes.map(pointKey)), [level.nodes]);
  const oneWayMap = useMemo(
    () => new Map(mechanics.oneWays.map(rule => [pointKey(rule.point), rule])),
    [mechanics.oneWays],
  );
  const pairMap = useMemo(() => {
    const map = new Map<string, { order: 1 | 2; partner: string; color: string }>();
    mechanics.pairs.forEach(pair => {
      map.set(pointKey(pair.first), { order: 1, partner: pointKey(pair.second), color: pair.color });
      map.set(pointKey(pair.second), { order: 2, partner: pointKey(pair.first), color: pair.color });
    });
    return map;
  }, [mechanics.pairs]);

  const phaseMap = useMemo(
    () => new Map(mechanics.phaseNodes.map(node => [pointKey(node.point), node.parity])),
    [mechanics.phaseNodes],
  );
  const flipMap = useMemo(
    () => new Map(mechanics.flipArrows.map(rule => [pointKey(rule.point), rule])),
    [mechanics.flipArrows],
  );

  const rules = useMemo(() => createMoveRules(level, mechanics), [level, mechanics]);
  const syncMap = useMemo(
    () => new Map(mechanics.syncNodes.map(node => [pointKey(node.point), node.step])),
    [mechanics.syncNodes],
  );

  const countVisitedNodes = useCallback(
    (points: Point[]) => points.filter(point => nodeKeys.has(pointKey(point))).length,
    [nodeKeys],
  );
  // resetPath must not change when a background refetch hands us a new level
  // object, so the helpers it calls are read through refs instead of deps.
  const rulesRef = useRef(rules);
  rulesRef.current = rules;
  const countVisitedNodesRef = useRef(countVisitedNodes);
  countVisitedNodesRef.current = countVisitedNodes;

  // Depend on the coordinates rather than the object: a background refetch
  // returns a new level object with the same board, and that must not wipe the
  // player's line mid-run.
  const startX = level.start.x;
  const startY = level.start.y;
  const resetPath = useCallback(() => {
    const initial = initialPath && initialPath.length > 1
      && initialPath[0]?.x === startX && initialPath[0]?.y === startY
      ? initialPath.map(point => ({ ...point }))
      : [{ x: startX, y: startY }];
    pathRef.current = initial;
    setPath(initial);
    setIsDragging(false);
    wonRef.current = false;
    lastPointerRef.current = null;
    particlesRef.current = [];
    previousPathLengthRef.current = initial.length;
    celebrateAtRef.current = null;
    chaseStartRef.current = null;
    chaseEndRef.current = null;
    shortedRef.current = false;
    nodePopsRef.current = [];
    flowTextRef.current = null;
    hintStartRef.current = null;
    comboRef.current = 0;
    lastStepAtRef.current = -Infinity;
    perfectRef.current = true;
    callbacksRef.current.onPathChange?.(countVisitedNodes(initial), initial.length, initial);
    callbacksRef.current.onStuckChange?.(initial.length > 1 ? rules.isStuck(initial) : false);
  }, [countVisitedNodes, initialPath, rules, startX, startY]);

  useEffect(() => {
    resetPath();
  }, [resetPath]);

  // Arrow keys work straight away: the board takes focus when a level opens.
  useEffect(() => {
    containerRef.current?.focus({ preventScroll: true });
  }, []);

  const updateMetrics = useCallback(() => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas) return;

    const rect = container.getBoundingClientRect();
    // Cap the board: on a wide screen a 3x3 level would otherwise blow its
    // cells up to several hundred pixels and stop reading as a board.
    const size = Math.max(0, Math.min(Math.min(rect.width, rect.height) * 0.96, 820));
    if (size === 0) return;

    // Crisp on retina, but cap at 2x to keep large grids cheap to fill.
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    // Assigning the same size still clears the canvas and reallocates its
    // buffer, so the mount-time observer callback must not repeat the work.
    const pixelSize = Math.round(size * dpr);
    if (canvas.width !== pixelSize || canvas.height !== pixelSize) {
      canvas.width = pixelSize;
      canvas.height = pixelSize;
    }
    canvas.style.width = `${size}px`;
    canvas.style.height = `${size}px`;

    const cell = (size * zoom) / level.gridSize;
    metricsRef.current = { ...metricsRef.current, cellSize: cell, dpr, size };
    // A paused board has no animation loop. Repaint once whenever its metrics
    // change, so static previews (daily reveal) never stay blank after the
    // container finally gets its size or the device rotates.
    renderRef.current(performance.now());
  }, [level.gridSize, zoom]);

  useEffect(() => {
    updateMetrics();
    const container = containerRef.current;
    const observer = typeof ResizeObserver !== "undefined" && container
      ? new ResizeObserver(updateMetrics)
      : null;
    if (observer && container) observer.observe(container);
    window.addEventListener("resize", updateMetrics);

    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", updateMetrics);
    };
  }, [updateMetrics]);

  // Spawn sparks when the line reaches a new node.
  useEffect(() => {
    const previousLength = previousPathLengthRef.current;
    previousPathLengthRef.current = path.length;

    if (reducedMotion || path.length <= previousLength || path.length < 2) return;
    const { cellSize: cell } = metricsRef.current;
    if (!cell) return;

    const colors = getThemeColors();
    const head = path[path.length - 1];
    const x = head.x * cell + cell / 2;
    const y = head.y * cell + cell / 2;

    // Two to four sparks per step.
    const sparkCount = 2 + Math.floor(Math.random() * 3);
    for (let index = 0; index < sparkCount; index++) {
      const angle = Math.random() * Math.PI * 2;
      const speed = 0.6 + Math.random() * 1.8;
      particlesRef.current.push({
        x,
        y,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed,
        life: 380 + Math.random() * 320,
        maxLife: 700,
        size: 1.5 + Math.random() * 2.5,
        color: index % 3 === 0 ? colors.secondary : colors.primary,
      });
    }
  }, [path, reducedMotion, getThemeColors]);

  const render = useCallback((time: number) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const context = canvas.getContext("2d");
    if (!context) return;

    const { cellSize: cell, dpr, size } = metricsRef.current;
    if (!cell || !size) return;

    const colors = getThemeColors();
    const glow = (amount: number) => (lowQualityRef.current ? 0 : amount);
    const currentPath = path;
    const visited = new Set(currentPath.map(pointKey));
    const head = currentPath[currentPath.length - 1];

    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    context.clearRect(0, 0, size, size);

    // Zoomed in, the board is wider than the viewport: the view slides with the
    // head and clamps at the board's edges, so the line never leaves the screen.
    const maxOffset = Math.max(0, level.gridSize * cell - size);
    const headCenterX = (head?.x ?? 0) * cell + cell / 2;
    const headCenterY = (head?.y ?? 0) * cell + cell / 2;
    const offsetX = Math.min(Math.max(headCenterX - size / 2, 0), maxOffset);
    const offsetY = Math.min(Math.max(headCenterY - size / 2, 0), maxOffset);
    metricsRef.current = { ...metricsRef.current, offsetX, offsetY };
    // The visible part of the board: canvas text must stay inside it.
    const view = Math.min(size, level.gridSize * cell);
    // Win shake: the drawing jolts for SHAKE_MS and settles (the page itself never moves).
    const sinceWin = celebrateAtRef.current === null ? Infinity : Math.max(0, time - celebrateAtRef.current);
    // Boss set pieces get a longer, wider win sequence than a normal clear.
    const surgeMs = boss ? 1_350 : SURGE_MS;
    const shakeAmount = !reducedMotion && sinceWin < SHAKE_MS ? 3 * (1 - sinceWin / SHAKE_MS) : 0;
    if (offsetX !== 0 || offsetY !== 0) context.translate(-offsetX, -offsetY);
    if (shakeAmount > 0) context.translate(Math.sin(sinceWin / 20) * shakeAmount, Math.cos(sinceWin / 14) * shakeAmount);

    // Cinematic push: the board leans in for a beat when the circuit closes.
    if (!reducedMotion && sinceWin < surgeMs) {
      const push = 1 + 0.045 * Math.sin(Math.PI * (sinceWin / surgeMs));
      context.translate(size / 2, size / 2);
      context.scale(push, push);
      context.translate(-size / 2, -size / 2);
    }

    // Board plate: a glassy panel so the grid reads as a device, not a void.
    const boardSize = level.gridSize * cell;
    const plate = context.createLinearGradient(0, 0, boardSize, boardSize);
    plate.addColorStop(0, `${colors.primary}12`);
    plate.addColorStop(0.5, "rgba(255,255,255,0.025)");
    plate.addColorStop(1, `${colors.secondary}16`);
    context.beginPath();
    context.roundRect(1, 1, boardSize - 2, boardSize - 2, Math.min(cell * 0.18, 8));
    context.fillStyle = plate;
    context.fill();
    context.strokeStyle = `${colors.primary}33`;
    context.lineWidth = 1.5;
    context.stroke();

    // Vignette: the plate darkens towards its edges, so the board reads as a
    // lit instrument panel instead of a flat rectangle.
    const vignette = context.createRadialGradient(
      boardSize / 2,
      boardSize / 2,
      boardSize * 0.22,
      boardSize / 2,
      boardSize / 2,
      boardSize * 0.74,
    );
    vignette.addColorStop(0, "rgba(0,0,10,0)");
    vignette.addColorStop(1, "rgba(0,0,10,0.42)");
    context.fillStyle = vignette;
    context.fillRect(0, 0, boardSize, boardSize);

    // Boss set pieces wear a pulsing corner frame in the chapter's colour.
    if (boss) {
      const accent = celebrationColor ?? colors.primary;
      const pulse = reducedMotion ? 0.6 : (Math.sin(time / 900) + 1) / 2;
      const inset = cell * 0.1;
      const corner = cell * 0.6;
      const far = boardSize - inset;
      context.save();
      context.globalAlpha = 0.35 + pulse * 0.4;
      context.strokeStyle = accent;
      context.lineWidth = Math.max(2, cell * 0.035);
      context.beginPath();
      for (const [x, y, dx, dy] of [
        [inset, inset, 1, 1], [far, inset, -1, 1],
        [inset, far, 1, -1], [far, far, -1, -1],
      ] as const) {
        context.moveTo(x, y + dy * corner);
        context.lineTo(x, y);
        context.lineTo(x + dx * corner, y);
      }
      context.stroke();
      context.restore();
    }

    // Blackout: the board is dark except for a pool of light around the head.
    const lightX = (head?.x ?? 0) * cell + cell / 2;
    const lightY = (head?.y ?? 0) * cell + cell / 2;
    const lightRadius = cell * BLACKOUT_RADIUS;
    if (mechanics.blackout) {
      const shade = context.createRadialGradient(lightX, lightY, lightRadius * 0.6, lightX, lightY, lightRadius * 1.6);
      shade.addColorStop(0, "rgba(0,0,0,0)");
      shade.addColorStop(1, "rgba(0,0,8,0.55)");
      context.fillStyle = shade;
      context.fillRect(0, 0, boardSize, boardSize);
    }
    /** How visible an unvisited cell is under blackout (1 = fully lit). */
    const visibility = (point: Point) => {
      if (!mechanics.blackout || visited.has(pointKey(point))) return 1;
      const distance = Math.hypot(point.x * cell + cell / 2 - lightX, point.y * cell + cell / 2 - lightY);
      return Math.max(0.07, Math.min(1, 1 - (distance - lightRadius) / (cell * 1.4)));
    };

    // Grid: faint lines, brighter crosses at the intersections.
    context.strokeStyle = "rgba(255,255,255,0.04)";
    context.lineWidth = 1;
    for (let index = 1; index < level.gridSize; index++) {
      const position = index * cell;
      context.beginPath();
      context.moveTo(position, cell * 0.1);
      context.lineTo(position, boardSize - cell * 0.1);
      context.stroke();
      context.beginPath();
      context.moveTo(cell * 0.1, position);
      context.lineTo(boardSize - cell * 0.1, position);
      context.stroke();
    }
    context.fillStyle = "rgba(255,255,255,0.14)";
    for (let gx = 1; gx < level.gridSize; gx++) {
      for (let gy = 1; gy < level.gridSize; gy++) {
        context.fillRect(gx * cell - 1, gy * cell - 1, 2, 2);
      }
    }

    // Walls: decorative blocked cells inside the bounding grid.
    mechanics.walls.forEach(wall => {
      context.globalAlpha = visibility(wall);
      const x = wall.x * cell + cell * 0.12;
      const y = wall.y * cell + cell * 0.12;
      const size = cell * 0.76;
      context.fillStyle = "rgba(255,255,255,0.035)";
      context.strokeStyle = "rgba(255,255,255,0.10)";
      context.lineWidth = 1;
      context.beginPath();
      context.roundRect(x, y, size, size, cell * 0.12);
      context.fill();
      context.stroke();
      context.beginPath();
      context.moveTo(x + size * 0.2, y + size * 0.8);
      context.lineTo(x + size * 0.8, y + size * 0.2);
      context.stroke();
      context.globalAlpha = 1;
    });

    // Portal pads: stepping on one teleports the line to its twin.
    mechanics.portals.forEach(pair => {
      [pair.a, pair.b].forEach((pad, index) => {
        const centerX = pad.x * cell + cell / 2;
        const centerY = pad.y * cell + cell / 2;
        const used = visited.has(pointKey(pad));
        context.save();
        context.globalAlpha = (used ? 0.35 : 0.9) * visibility(pad);
        context.strokeStyle = colors.secondary;
        context.lineWidth = Math.max(1.5, cell * 0.04);
        context.setLineDash([cell * 0.09, cell * 0.07]);
        context.beginPath();
        context.arc(centerX, centerY, cell * 0.22, 0, Math.PI * 2);
        context.stroke();
        context.setLineDash([]);
        context.beginPath();
        context.arc(centerX, centerY, cell * 0.07, 0, Math.PI * 2);
        context.fillStyle = colors.secondary;
        context.fill();
        context.fillStyle = colors.secondary;
        context.font = `${Math.max(8, cell * 0.12)}px 'Exo 2', Arial, sans-serif`;
        context.textAlign = "center";
        context.textBaseline = "middle";
        context.fillText(index === 0 ? "A" : "B", centerX, centerY - cell * 0.3);
        context.restore();
      });
    });

    // Nodes
    const visitedNodes = currentPath.filter(point => nodeKeys.has(pointKey(point))).length;
    level.nodes.forEach(node => {
      const isVisited = visited.has(pointKey(node));
      const centerX = node.x * cell + cell / 2;
      const centerY = node.y * cell + cell / 2;
      context.save();
      context.globalAlpha = visibility(node);

      // Node pop: the node swells (1 -> 1.35 -> 1) for a moment after the line reaches it.
      let pop = 1;
      if (!reducedMotion) {
        for (const entry of nodePopsRef.current) {
          const elapsed = time - entry.at;
          if (entry.x === node.x && entry.y === node.y && elapsed >= 0 && elapsed < NODE_POP_MS) {
            pop = popScale(elapsed / NODE_POP_MS);
          }
        }
      }
      if (pop !== 1) {
        context.translate(centerX, centerY);
        context.scale(pop, pop);
        context.translate(-centerX, -centerY);
      }

      // Unvisited nodes breathe out of phase; visited ones light up solid.
      const breathe = reducedMotion ? 0.5 : (Math.sin(time / 520 + node.x * 0.9 + node.y * 1.3) + 1) / 2;
      drawNodeModel(context, centerX, centerY, cell, colors, {
        visited: isVisited,
        breathe,
        glow,
        time,
        reducedMotion,
        start: node.x === level.start.x && node.y === level.start.y,
      });

      const pair = pairMap.get(pointKey(node));
      if (pair) {
        context.beginPath();
        context.arc(centerX, centerY, cell * 0.26, 0, Math.PI * 2);
        context.strokeStyle = pair.color;
        context.lineWidth = Math.max(1.5, cell * 0.035);
        if (pair.order === 2) context.setLineDash([cell * 0.06, cell * 0.05]);
        context.stroke();
        context.setLineDash([]);
        context.fillStyle = pair.color;
        context.font = `${Math.max(7, cell * 0.11)}px 'Exo 2', Arial, sans-serif`;
        context.textAlign = "center";
        context.textBaseline = "middle";
        context.fillText(String(pair.order), centerX, centerY + cell * 0.31);
      }

      const oneWay = oneWayMap.get(pointKey(node));
      if (oneWay) {
        const arrowLength = cell * 0.22;
        const tipX = centerX + oneWay.dx * arrowLength;
        const tipY = centerY + oneWay.dy * arrowLength;
        context.beginPath();
        context.moveTo(centerX - oneWay.dx * cell * 0.05, centerY - oneWay.dy * cell * 0.05);
        context.lineTo(tipX, tipY);
        context.strokeStyle = "rgba(255,255,255,0.55)";
        context.lineWidth = Math.max(1, cell * 0.035);
        context.stroke();
        const perpX = -oneWay.dy;
        const perpY = oneWay.dx;
        context.beginPath();
        context.moveTo(tipX, tipY);
        context.lineTo(tipX - oneWay.dx * cell * 0.08 + perpX * cell * 0.06, tipY - oneWay.dy * cell * 0.08 + perpY * cell * 0.06);
        context.moveTo(tipX, tipY);
        context.lineTo(tipX - oneWay.dx * cell * 0.08 - perpX * cell * 0.06, tipY - oneWay.dy * cell * 0.08 - perpY * cell * 0.06);
        context.stroke();
      }

      // Sync node: a hexagon that must be reached as the Nth node of the line.
      const syncStep = syncMap.get(pointKey(node));
      if (syncStep !== undefined) {
        const isNext = !isVisited && visitedNodes === syncStep;
        const missed = !isVisited && visitedNodes > syncStep;
        const color = missed ? "#ff4d6d" : SYNC_COLOR;
        const radius = cell * (0.3 + (isNext && !reducedMotion ? Math.sin(time / 160) * 0.025 : 0));
        context.beginPath();
        for (let corner = 0; corner < 6; corner++) {
          const angle = Math.PI / 6 + corner * Math.PI / 3;
          const x = centerX + Math.cos(angle) * radius;
          const y = centerY + Math.sin(angle) * radius;
          if (corner === 0) context.moveTo(x, y);
          else context.lineTo(x, y);
        }
        context.closePath();
        context.strokeStyle = color;
        context.lineWidth = Math.max(1.5, cell * (isNext ? 0.05 : 0.035));
        if (isNext || isVisited) {
          context.shadowColor = color;
          context.shadowBlur = glow(12);
        }
        context.stroke();
        context.shadowBlur = 0;
        const badgeX = centerX + cell * 0.27;
        const badgeY = centerY - cell * 0.27;
        const label = String(syncStep + 1);
        const badgeRadius = Math.max(6, cell * (label.length > 2 ? 0.15 : 0.13));
        context.beginPath();
        context.arc(badgeX, badgeY, badgeRadius, 0, Math.PI * 2);
        context.fillStyle = isVisited ? color : "#05110d";
        context.fill();
        context.strokeStyle = color;
        context.lineWidth = 1.2;
        context.stroke();
        context.fillStyle = isVisited ? "#05110d" : color;
        context.font = `bold ${Math.max(7, badgeRadius * (label.length > 2 ? 0.95 : 1.15))}px 'Exo 2', Arial, sans-serif`;
        context.textAlign = "center";
        context.textBaseline = "middle";
        context.fillText(label, badgeX, badgeY + 0.5);
      }

      // Rift rule: a diamond that only opens on even (two dots) or odd (one dot) positions.
      const phaseParity = phaseMap.get(pointKey(node));
      if (phaseParity !== undefined) {
        const open = !isVisited && (visitedNodes + 1) % 2 === phaseParity;
        const radius = cell * (0.3 + (open && !reducedMotion ? Math.sin(time / 170) * 0.02 : 0));
        context.beginPath();
        context.moveTo(centerX, centerY - radius);
        context.lineTo(centerX + radius, centerY);
        context.lineTo(centerX, centerY + radius);
        context.lineTo(centerX - radius, centerY);
        context.closePath();
        context.strokeStyle = PHASE_COLOR;
        context.globalAlpha *= isVisited || open ? 1 : 0.45;
        context.lineWidth = Math.max(1.5, cell * (open ? 0.05 : 0.035));
        if (open) {
          context.shadowColor = PHASE_COLOR;
          context.shadowBlur = glow(12);
        }
        context.stroke();
        context.shadowBlur = 0;
        drawParityDots(context, centerX, centerY - cell * 0.4, phaseParity, Math.max(1.5, cell * 0.035), PHASE_COLOR);
      }

      // Rift rule: an arrow that reverses depending on the line's current position.
      const flip = flipMap.get(pointKey(node));
      if (flip) {
        const isHeadHere = head !== undefined && head.x === node.x && head.y === node.y;
        const activeSign = visitedNodes % 2 === flip.parity ? 1 : -1;
        const sign = isHeadHere ? activeSign : 1;
        drawArrow(context, centerX, centerY, flip.dx * sign, flip.dy * sign, cell, FLIP_COLOR, false);
        drawArrow(context, centerX, centerY, -flip.dx * sign, -flip.dy * sign, cell, `${FLIP_COLOR}66`, true);
        drawParityDots(context, centerX, centerY + cell * 0.4, flip.parity, Math.max(1.5, cell * 0.035), FLIP_COLOR);
      }
      context.restore();
    });

    // Node pop rings: a thin ring expands from each node the line just reached.
    if (!reducedMotion) {
      for (const entry of nodePopsRef.current) {
        const elapsed = time - entry.at;
        if (elapsed < 0 || elapsed > NODE_RING_MS) continue;
        const ringProgress = elapsed / NODE_RING_MS;
        context.beginPath();
        context.arc(entry.x * cell + cell / 2, entry.y * cell + cell / 2, cell * (0.2 + ringProgress * 0.45), 0, Math.PI * 2);
        context.strokeStyle = `${colors.primary}${Math.floor((1 - ringProgress) * 200).toString(16).padStart(2, "0")}`;
        context.lineWidth = 2;
        context.stroke();
      }
    }

    // Personal-best ghost. It runs the saved route at a steady pace, so it
    // reads as a rival racing the line instead of a static overlay.
    if (showGhost && ghostPath && ghostPath.length > 1) {
      const total = ghostPath.length - 1;
      const ghostX = (index: number) => ghostPath[index].x * cell + cell / 2;
      const ghostY = (index: number) => ghostPath[index].y * cell + cell / 2;

      // Reduced motion parks the ghost at the finish; everyone else watches it run.
      const pace = ghostPaceMsPerCell && ghostPaceMsPerCell > 0 ? ghostPaceMsPerCell : GHOST_MS_PER_CELL;
      const lap = total * pace;
      // A live rival runs once from the race start, not on a repeating lap.
      const phase = reducedMotion
        ? lap
        : ghostStartAt === null
          ? time % (lap + GHOST_HOLD_MS)
          : Math.max(0, Math.min(lap, time - ghostStartAt));
      const progress = Math.min(total, phase / pace);
      const whole = Math.min(total, Math.floor(progress));
      const part = progress - whole;

      context.save();
      context.lineCap = "round";
      context.lineJoin = "round";

      // The stretch the ghost has not reached yet stays faint and dashed.
      if (whole < total) {
        context.globalAlpha = 0.16;
        context.strokeStyle = colors.accent;
        context.lineWidth = Math.min(4, Math.max(1.5, cell * 0.04));
        context.setLineDash([cell * 0.12, cell * 0.1]);
        context.beginPath();
        context.moveTo(ghostX(whole), ghostY(whole));
        for (let index = whole + 1; index <= total; index++) context.lineTo(ghostX(index), ghostY(index));
        context.stroke();
        context.setLineDash([]);
      }

      // The part already run, brighter so the ghost has a visible tail.
      if (whole > 0 || part > 0) {
        context.globalAlpha = 0.5;
        context.strokeStyle = colors.accent;
        context.shadowColor = colors.accent;
        context.shadowBlur = glow(10);
        context.lineWidth = Math.min(5, Math.max(2, cell * 0.055));
        context.beginPath();
        context.moveTo(ghostX(0), ghostY(0));
        for (let index = 1; index <= whole; index++) context.lineTo(ghostX(index), ghostY(index));
        if (whole < total) {
          context.lineTo(ghostX(whole) + (ghostX(whole + 1) - ghostX(whole)) * part, ghostY(whole) + (ghostY(whole + 1) - ghostY(whole)) * part);
        }
        context.stroke();
        context.shadowBlur = 0;
      }
      context.restore();

      // A hollow head, so the ghost never hides the live line when they overlap.
      if (!reducedMotion && whole < total) {
        const headX = ghostX(whole) + (ghostX(whole + 1) - ghostX(whole)) * part;
        const headY = ghostY(whole) + (ghostY(whole + 1) - ghostY(whole)) * part;
        context.save();
        context.globalAlpha = 0.8;
        context.strokeStyle = colors.accent;
        context.lineWidth = Math.max(1.5, cell * 0.045);
        context.setLineDash([cell * 0.07, cell * 0.06]);
        context.lineDashOffset = -time / 30;
        context.beginPath();
        context.arc(headX, headY, cell * 0.21, 0, Math.PI * 2);
        context.stroke();
        context.restore();
      }
    }

    // Trail
    if (currentPath.length > 1) {
      const trace = () => {
        context.beginPath();
        currentPath.forEach((point, index) => {
          const x = point.x * cell + cell / 2;
          const y = point.y * cell + cell / 2;
          if (index === 0) context.moveTo(x, y);
          else context.lineTo(x, y);
        });
      };

      context.save();
      context.lineCap = "round";
      context.lineJoin = "round";
      context.strokeStyle = `${colors.primary}40`;
      context.lineWidth = Math.min(cell * 0.34, 46);
      trace();
      context.stroke();
      context.strokeStyle = colors.primary;
      context.shadowColor = colors.primary;
      context.shadowBlur = glow(26);
      context.lineWidth = Math.min(cell * 0.17, 24);
      trace();
      context.stroke();
      context.shadowBlur = 0;

      context.strokeStyle = "rgba(255,255,255,0.72)";
      context.lineWidth = Math.max(1, cell * 0.04);
      if (!reducedMotion) {
        context.setLineDash([cell * 0.35, cell * 0.28]);
        context.lineDashOffset = -time / 32;
      }
      trace();
      context.stroke();
      context.setLineDash([]);
      context.restore();
    }

    // After a win nothing on the line stays white: the comet goes out and the head turns neon.
    const won = celebrateAtRef.current !== null;

    // Energy comet: a hot glowing tail over the last few segments, flickering like charged energy.
    if (!reducedMotion && !won && currentPath.length > 1) {
      const firstSegment = Math.max(0, currentPath.length - 1 - COMET_SEGMENTS);
      const segments = currentPath.length - 1 - firstSegment;
      const flicker = 0.85 + Math.sin(time / 50) * 0.15;
      context.save();
      context.lineCap = "round";
      context.strokeStyle = colors.accent;
      context.shadowColor = colors.accent;
      context.shadowBlur = glow(16);
      for (let index = firstSegment; index < currentPath.length - 1; index++) {
        const from = currentPath[index];
        const to = currentPath[index + 1];
        const strength = (index - firstSegment + 1) / segments;
        context.globalAlpha = (0.25 + strength * 0.6) * flicker;
        context.lineWidth = Math.min(cell * 0.22, 30) * (0.35 + strength * 0.65);
        context.beginPath();
        context.moveTo(from.x * cell + cell / 2, from.y * cell + cell / 2);
        context.lineTo(to.x * cell + cell / 2, to.y * cell + cell / 2);
        context.stroke();
      }
      context.restore();
    }

    // Head glow
    if (head) {
      const headX = head.x * cell + cell / 2;
      const headY = head.y * cell + cell / 2;
      const pulse = reducedMotion ? 0 : Math.sin(time / 180) * cell * 0.03;
      const gradient = context.createRadialGradient(
        headX,
        headY,
        0,
        headX,
        headY,
        cell * 0.28 + pulse,
      );
      // Kept just under full white: the node model underneath must stay legible.
      gradient.addColorStop(0, won ? WIN_PINK : "rgba(255,255,255,0.8)");
      gradient.addColorStop(0.4, won ? colors.primary : colors.accent);
      gradient.addColorStop(1, "rgba(0,0,0,0)");
      context.beginPath();
      context.arc(headX, headY, cell * 0.28 + pulse, 0, Math.PI * 2);
      context.fillStyle = gradient;
      context.fill();
      if (!reducedMotion && !wonRef.current) {
        context.save();
        context.strokeStyle = `${colors.accent}aa`;
        context.lineWidth = 1.5;
        context.setLineDash([cell * 0.1, cell * 0.14]);
        context.lineDashOffset = time / 40;
        context.beginPath();
        context.arc(headX, headY, cell * 0.4, 0, Math.PI * 2);
        context.stroke();
        context.restore();
      }
      // A chevron inside the glow points the way the line is travelling, so the
      // head reads as a direction, not just a bright dot.
      if (!wonRef.current) {
        drawHeadChevron(
          context,
          head,
          currentPath[currentPath.length - 2] ?? null,
          headX,
          headY,
          cell,
          "rgba(255,255,255,0.92)",
        );
      }
    }

    // Chase stream: a current runs from the start along the player's own line.
    // Reaching the head (or the line backing up past the front) is a short circuit.
    const chaseStart = chaseStartRef.current;
    if (chaseMsPerNode && chaseStart !== null && head) {
      const streamTime = Math.min(time, chaseEndRef.current ?? Infinity);
      const front = Math.max(0, (streamTime - chaseStart) / chaseMsPerNode);
      const headIndex = currentPath.length - 1;
      if (!wonRef.current && !shortedRef.current && front >= headIndex) {
        shortedRef.current = true;
        callbacksRef.current.onShortCircuit?.();
      }

      if (!shortedRef.current) {
        const drawTo = Math.min(front, headIndex);
        const whole = Math.floor(drawTo);
        const from = currentPath[whole];
        const to = currentPath[whole + 1];
        const center = (point: Point) => [point.x * cell + cell / 2, point.y * cell + cell / 2] as const;
        const [x0, y0] = center(from);
        // A portal hop is not a neighbour: the front jumps there instead of cutting across the board.
        const adjacent = Boolean(to) && Math.abs(to.x - from.x) + Math.abs(to.y - from.y) === 1;
        const [x1, y1] = adjacent ? center(to) : [x0, y0];
        const frontX = x0 + (x1 - x0) * (drawTo - whole);
        const frontY = y0 + (y1 - y0) * (drawTo - whole);
        const flicker = reducedMotion ? 1 : 0.85 + Math.sin(time / 45) * 0.15;

        const streamPath = () => {
          context.beginPath();
          currentPath.slice(0, whole + 1).forEach((point, index) => {
            const [x, y] = center(point);
            if (index === 0) context.moveTo(x, y);
            else context.lineTo(x, y);
          });
          context.lineTo(frontX, frontY);
        };

        context.save();
        context.lineCap = "round";
        context.lineJoin = "round";
        context.globalAlpha = 0.35 * flicker;
        context.strokeStyle = STREAM_GLOW;
        context.lineWidth = Math.min(cell * 0.3, 40);
        streamPath();
        context.stroke();
        context.globalAlpha = flicker;
        context.shadowColor = STREAM_GLOW;
        context.shadowBlur = glow(18);
        context.lineWidth = Math.min(cell * 0.12, 16);
        streamPath();
        context.stroke();
        context.shadowBlur = 0;
        context.strokeStyle = STREAM_CORE;
        context.lineWidth = Math.max(1.5, cell * 0.05);
        streamPath();
        context.stroke();
        context.restore();

        // Bright white-hot front with a few flickering sparks (sparks off under reduced motion).
        const radius = cell * (0.36 + (reducedMotion ? 0 : Math.sin(time / 60) * 0.04));
        const frontGlow = context.createRadialGradient(frontX, frontY, 0, frontX, frontY, radius);
        frontGlow.addColorStop(0, "#ffffff");
        frontGlow.addColorStop(0.3, STREAM_CORE);
        frontGlow.addColorStop(0.6, `${STREAM_GLOW}88`);
        frontGlow.addColorStop(1, "rgba(255,224,102,0)");
        context.beginPath();
        context.arc(frontX, frontY, radius, 0, Math.PI * 2);
        context.fillStyle = frontGlow;
        context.fill();
        if (!reducedMotion) {
          context.save();
          context.fillStyle = STREAM_CORE;
          for (let spark = 0; spark < 4; spark++) {
            const angle = time / 70 + spark * 1.57;
            const reach = cell * (0.18 + 0.12 * Math.abs(Math.sin(time / 90 + spark * 2.3)));
            context.globalAlpha = 0.5 + 0.5 * Math.abs(Math.sin(time / 40 + spark));
            context.beginPath();
            context.arc(frontX + Math.cos(angle) * reach, frontY + Math.sin(angle) * reach, Math.max(1, cell * 0.03), 0, Math.PI * 2);
            context.fill();
          }
          context.restore();
        }
      }
    }

    // Hint: only the stretch still ahead of the line, not the whole solution.
    // When the line has already left the solution, the hint sends it back to
    // the last shared step instead of pretending everything is fine.
    if (showHint && hintPath && hintPath.length > 1) {
      if (hintStartRef.current === null) hintStartRef.current = time;
      const reveal = reducedMotion
        ? 1
        : Math.min(1, (time - hintStartRef.current) / HINT_DRAW_MS);

      // Compare grid nodes only: portal hops and rewind history add cells that
      // the solution does not contain, and they must not look like a detour.
      const walked = currentPath.filter(point => nodeKeys.has(pointKey(point)));
      let shared = 0;
      while (
        shared < walked.length
        && shared < hintPath.length
        && walked[shared].x === hintPath[shared].x
        && walked[shared].y === hintPath[shared].y
      ) shared += 1;
      const offTrack = shared < walked.length;
      const resume = offTrack ? Math.max(0, shared - 1) : Math.max(0, walked.length - 1);
      const remaining = hintPath.slice(resume);
      const accentColor = offTrack ? HINT_REWIND_COLOR : colors.secondary;
      const center = (point: Point) => [point.x * cell + cell / 2, point.y * cell + cell / 2] as const;

      const reached = reveal * (remaining.length - 1);
      const whole = Math.floor(reached);
      const part = reached - whole;

      context.save();
      context.globalAlpha = 0.6;
      context.strokeStyle = accentColor;
      context.lineWidth = Math.min(6, Math.max(2, cell * 0.06));
      context.lineCap = "round";
      context.setLineDash([cell * 0.18, cell * 0.12]);
      context.beginPath();
      remaining.slice(0, whole + 1).forEach((point, index) => {
        const [x, y] = center(point);
        if (index === 0) context.moveTo(x, y);
        else context.lineTo(x, y);
      });
      if (whole < remaining.length - 1) {
        const [fromX, fromY] = center(remaining[whole]);
        const [toX, toY] = center(remaining[whole + 1]);
        context.lineTo(fromX + (toX - fromX) * part, fromY + (toY - fromY) * part);
      }
      context.stroke();
      context.setLineDash([]);

      // Step numbers are relative to the head, so "1" is always the next move.
      context.font = `${Math.max(9, cell * 0.14)}px 'Exo 2', Arial, sans-serif`;
      context.textAlign = "center";
      context.textBaseline = "middle";
      context.fillStyle = accentColor;
      remaining.forEach((point, index) => {
        if (index === 0 || index > whole) return;
        const [x, y] = center(point);
        context.fillText(String(index), x, y);
      });
      context.restore();

      // The next move pulses so it never has to be counted out.
      const nextPoint = remaining[1];
      if (nextPoint && !offTrack) {
        const [x, y] = center(nextPoint);
        const pulse = reducedMotion ? 0.5 : (Math.sin(time / 220) + 1) / 2;
        context.save();
        context.globalAlpha = 0.5 + pulse * 0.45;
        context.strokeStyle = colors.secondary;
        context.lineWidth = Math.max(2, cell * 0.045);
        context.beginPath();
        context.arc(x, y, cell * (0.26 + pulse * 0.09), 0, Math.PI * 2);
        context.stroke();
        context.restore();
      }

      // Off the solution: the head is the problem, and the number is how many
      // steps must be undone before the hint makes sense again.
      if (offTrack && head) {
        const [x, y] = center(head);
        const stepsBack = Math.max(1, walked.length - 1 - resume);
        const pulse = reducedMotion ? 0.6 : (Math.sin(time / 200) + 1) / 2;
        context.save();
        context.strokeStyle = HINT_REWIND_COLOR;
        context.fillStyle = HINT_REWIND_COLOR;
        context.lineWidth = Math.max(2, cell * 0.05);
        context.globalAlpha = 0.65 + pulse * 0.35;
        context.beginPath();
        context.arc(x, y, cell * (0.3 + pulse * 0.07), 0, Math.PI * 2);
        context.stroke();
        context.font = `bold ${Math.max(10, cell * 0.2)}px 'Exo 2', Arial, sans-serif`;
        context.textAlign = "center";
        context.textBaseline = "middle";
        context.fillText(`\u21b6${stepsBack}`, x, y);
        context.restore();
      }
    } else {
      hintStartRef.current = null;
    }

    // Win celebration rings
    if (celebrateAtRef.current !== null) {
      const elapsed = time - celebrateAtRef.current;
      if (elapsed < 1500) {
        const last = currentPath[currentPath.length - 1];
        if (last) {
          for (let ring = 0; ring < 3; ring++) {
            const ringProgress = (elapsed - ring * 140) / 700;
            if (ringProgress <= 0 || ringProgress >= 1) continue;
            context.beginPath();
            context.arc(
              last.x * cell + cell / 2,
              last.y * cell + cell / 2,
              cell * (0.25 + ringProgress * 1.4),
              0,
              Math.PI * 2,
            );
            context.strokeStyle = `${colors.primary}${Math.floor((1 - ringProgress) * 160).toString(16).padStart(2, "0")}`;
            context.lineWidth = 2;
            context.stroke();
          }
        }

        // Boss finale: a second, slower shockwave blooms from the board centre
        // in the chapter colour, on top of the standard surge from the last node.
        if (boss && !reducedMotion && elapsed < surgeMs) {
          const bloom = elapsed / surgeMs;
          context.save();
          context.globalAlpha = (1 - bloom) * 0.65;
          context.strokeStyle = celebrationColor ?? colors.primary;
          context.lineWidth = Math.max(2, cell * 0.09 * (1 - bloom));
          context.beginPath();
          context.arc(boardSize / 2, boardSize / 2, cell * (0.5 + bloom * 7), 0, Math.PI * 2);
          context.stroke();
          context.restore();
        }

        // Power surge: a bright pulse runs backwards along the finished line
        // while a chapter-coloured shockwave washes over the board.
        if (!reducedMotion && elapsed < surgeMs) {
          const surge = elapsed / surgeMs;
          const total = Math.max(1, currentPath.length - 1);
          const position = (1 - surge) * total;
          const index = Math.min(currentPath.length - 2, Math.floor(position));
          const from = currentPath[index];
          const to = currentPath[index + 1];
          if (from && to) {
            const fraction = position - index;
            const x = (from.x + (to.x - from.x) * fraction) * cell + cell / 2;
            const y = (from.y + (to.y - from.y) * fraction) * cell + cell / 2;
            const accent = celebrationColor ?? colors.primary;
            const halo = context.createRadialGradient(x, y, 0, x, y, cell * 1.15);
            halo.addColorStop(0, "#ffffff");
            halo.addColorStop(0.22, accent);
            halo.addColorStop(1, "rgba(0,0,0,0)");
            context.save();
            context.globalCompositeOperation = "lighter";
            context.globalAlpha = Math.max(0, 1 - surge);
            context.fillStyle = halo;
            context.beginPath();
            context.arc(x, y, cell * 1.15, 0, Math.PI * 2);
            context.fill();
            context.restore();
          }
          const last = currentPath[currentPath.length - 1];
          const wave = (elapsed - 220) / (surgeMs - 220);
          if (last && wave > 0 && wave < 1) {
            context.save();
            context.globalAlpha = (1 - wave) * 0.8;
            context.strokeStyle = celebrationColor ?? colors.primary;
            context.lineWidth = Math.max(2, cell * 0.07 * (1 - wave));
            context.beginPath();
            context.arc(
              last.x * cell + cell / 2,
              last.y * cell + cell / 2,
              cell * (0.4 + wave * 6),
              0,
              Math.PI * 2,
            );
            context.stroke();
            context.restore();
          }
        }
      }
    }

    // Floating flow text rises from the head and fades out.
    const floating = flowTextRef.current;
    if (floating) {
      const age = Math.max(0, time - floating.at);
      if (age < FLOW_TEXT_MS) {
        const progress = reducedMotion ? 0 : age / FLOW_TEXT_MS;
        const rise = (1 - (1 - progress) * (1 - progress)) * cell * 0.9;
        context.save();
        context.globalAlpha = 1 - progress;
        const fontSize = Math.max(12, cell * 0.3);
        context.font = `bold ${fontSize}px 'Exo 2', Arial, sans-serif`;
        context.textAlign = "center";
        context.textBaseline = "middle";
        context.shadowColor = STREAM_GLOW;
        context.shadowBlur = glow(12);
        context.fillStyle = STREAM_CORE;
        // Kept fully inside the visible board, also when the head is on an edge.
        const halfWidth = context.measureText(floating.text).width / 2 + TEXT_PAD;
        const halfHeight = fontSize / 2 + TEXT_PAD;
        const textX = clamp(floating.x * cell + cell / 2, offsetX + halfWidth, offsetX + view - halfWidth);
        const textY = clamp(floating.y * cell - cell * 0.5 - rise, offsetY + halfHeight, offsetY + view - halfHeight);
        context.fillText(floating.text, textX, textY);
        context.restore();
      }
    }

    // Win verdict: "perfect" when the line never backed up, KLART! otherwise. Centred on the view.
    if (sinceWin < BANNER_MS) {
      const progress = reducedMotion ? 0 : sinceWin / BANNER_MS;
      const bannerScale = reducedMotion ? 1 : 0.4 + 0.6 * easeOutBack(Math.min(1, progress / 0.15));
      const bannerAlpha = progress < 0.7 ? 1 : (1 - progress) / 0.3;
      context.save();
      context.globalAlpha = bannerAlpha;
      context.translate(offsetX + view / 2, offsetY + view / 2);
      context.scale(bannerScale, bannerScale);
      const verdict = perfectRef.current ? verdictRef.current.perfect : verdictRef.current.clear;
      let fontSize = Math.max(22, view * 0.13);
      context.font = `bold ${fontSize}px 'Exo 2', Arial, sans-serif`;
      // Long translations shrink to fit; the 1.12 covers the pop-in overshoot.
      const maxWidth = (view * 0.86) / 1.12;
      const width = context.measureText(verdict).width;
      if (width > maxWidth) fontSize *= maxWidth / width;
      context.font = `bold ${fontSize}px 'Exo 2', Arial, sans-serif`;
      context.textAlign = "center";
      context.textBaseline = "middle";
      context.shadowColor = WIN_PINK;
      context.shadowBlur = glow(24);
      context.fillStyle = colors.primary;
      context.fillText(verdict, 0, 0);
      context.restore();
    }

    // Particles
    if (!reducedMotion && particlesRef.current.length > 0) {
      context.globalCompositeOperation = "lighter";
      const frameDelta = lastFrameRef.current ? Math.min(50, time - lastFrameRef.current) : 16;
      lastFrameRef.current = time;
      // Slow motion for the first beat of the win: the confetti hangs in the
      // air while the camera pushes in and the light pulse runs backwards.
      const delta = sinceWin < surgeMs ? frameDelta * 0.35 : frameDelta;
      particlesRef.current = particlesRef.current.filter(particle => {
        particle.life -= delta;
        if (particle.life <= 0) return false;
        particle.x += particle.vx * (delta / 16);
        particle.y += particle.vy * (delta / 16);
        particle.vy += 0.01;
        const alpha = Math.max(0, particle.life / particle.maxLife);
        context.beginPath();
        context.arc(particle.x, particle.y, particle.size, 0, Math.PI * 2);
        context.fillStyle = particle.color;
        context.globalAlpha = alpha;
        context.fill();
        context.globalAlpha = 1;
        return true;
      });
      context.globalCompositeOperation = "source-over";
    }
  }, [
    level.gridSize,
    level.nodes,
    level.start,
    path,
    showHint,
    hintPath,
    reducedMotion,
    getThemeColors,
    currentTheme,
    colorBlind,
    mechanics.walls,
    mechanics.portals,
    ghostPath,
    showGhost,
    celebrationColor,
    boss,
    ghostPaceMsPerCell,
    ghostStartAt,
    oneWayMap,
    pairMap,
    syncMap,
    phaseMap,
    flipMap,
    nodeKeys,
    mechanics.blackout,
    chaseMsPerNode,
  ]);
  renderRef.current = render;

  useEffect(() => {
    // A running chase stream must keep moving even under reduced motion.
    const streaming = Boolean(chaseMsPerNode) && chaseStartRef.current !== null
      && !wonRef.current && !shortedRef.current;
    // No animation work while paused or hidden — except the win surge, which
    // must keep painting even though input is already locked.
    const animate = (!paused || streaming || celebrate) && !(reducedMotion && !streaming);
    if (!animate) {
      render(performance.now());
      return;
    }

    let frame = 0;
    let previous = 0;
    const tick = (time: number) => {
      // Thirty frames in a row slower than ~24 ms (under 40 fps) drop the glow.
      if (previous && !lowQualityRef.current) {
        slowFramesRef.current = time - previous > 24 ? slowFramesRef.current + 1 : 0;
        if (slowFramesRef.current >= 30) lowQualityRef.current = true;
      }
      previous = time;
      render(time);
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [render, reducedMotion, paused, zoom, chaseMsPerNode, celebrate]);

  const getGridPos = useCallback((clientX: number, clientY: number): Point | null => {
    const canvas = canvasRef.current;
    // The pointer has to be mapped through the zoom camera, not the raw viewport.
    const { cellSize: cell, offsetX, offsetY } = metricsRef.current;
    if (!canvas || !cell) return null;
    const rect = canvas.getBoundingClientRect();
    const gridX = Math.floor((clientX - rect.left + offsetX) / cell);
    const gridY = Math.floor((clientY - rect.top + offsetY) / cell);

    if (gridX < 0 || gridY < 0 || gridX >= level.gridSize || gridY >= level.gridSize) {
      return null;
    }
    return { x: gridX, y: gridY };
  }, [level.gridSize]);

  const notifyPathChange = (nextPath: Point[]) => {
    callbacksRef.current.onPathChange?.(countVisitedNodes(nextPath), nextPath.length, nextPath);
    callbacksRef.current.onStuckChange?.(rules.isStuck(nextPath));
  };

  const undoPath = useCallback((): boolean => {
    if (disableUndo) return false;
    const current = pathRef.current;
    if (current.length <= 1) return false;
    if (!callbacksRef.current.onBacktrack()) return false;

    // Undo a portal hop as a single action instead of leaving the pad behind.
    const next = undoLastStep(current, mechanics.portals);
    pathRef.current = next;
    setPath(next);
    notifyPathChange(next);
    // A backtrack breaks the flow combo and the perfect run.
    perfectRef.current = false;
    comboRef.current = 0;
    lastStepAtRef.current = -Infinity;
    playBacktrackSound();
    return true;
  }, [countVisitedNodes, disableUndo, mechanics.portals, rules]);

  useImperativeHandle(ref, () => ({
    undo: () => {
      if (paused || disableUndo) return;
      undoPath();
    },
    restart: () => resetPath(),
    getPath: () => pathRef.current.map(point => ({ ...point })),
  }), [disableUndo, paused, resetPath, undoPath]);

  const tryMove = useCallback((target: Point): boolean => {
    if (paused || wonRef.current) return false;

    const current = pathRef.current;
    const head = current[current.length - 1];
    if (!head || (target.x === head.x && target.y === head.y)) return false;

    if (current.length > 1) {
      const previous = current[current.length - 2];
      if (previous.x === target.x && previous.y === target.y) {
        if (disableUndo) return false;
        return undoPath();
      }
    }

    const next = rules.step(current, target);
    if (!next) return false;

    pathRef.current = next;
    setPath(next);
    notifyPathChange(next);
    if (chaseMsPerNode && chaseStartRef.current === null) chaseStartRef.current = performance.now();

    // Flow combo: steps that follow each other within FLOW_WINDOW_MS build a streak.
    const now = performance.now();
    const tip = next[next.length - 1];
    comboRef.current = now - lastStepAtRef.current <= FLOW_WINDOW_MS ? comboRef.current + 1 : 1;
    lastStepAtRef.current = now;
    if (comboRef.current % FLOW_COMBO_STEP === 0) {
      flowTextRef.current = { text: `${FLOW_LABEL} ×${comboRef.current}`, x: tip.x, y: tip.y, at: now };
      if (reducedMotion) window.setTimeout(() => renderRef.current(performance.now()), FLOW_TEXT_MS);
    }
    // The node pop and its ring are motion only.
    if (!reducedMotion && nodeKeys.has(pointKey(tip))) {
      nodePopsRef.current = [...nodePopsRef.current.slice(-3), { x: tip.x, y: tip.y, at: now }];
    }

    // Pitch climbs with the level's coverage, so the melody itself shows progress.
    const visited = new Set(next.map(pointKey));
    const covered = level.nodes.filter(node => visited.has(pointKey(node))).length;
    const coverage = level.nodes.length > 0 ? covered / level.nodes.length : 0;
    playMoveSound(coverage, next.length - 1, level.nodes);
    const quarter = (value: number) => Math.floor(value * 4);
    const before = level.nodes.length > 0
      ? (covered - 1) / level.nodes.length
      : 0;
    if (coverage < 1 && quarter(coverage) > quarter(before)) playMilestoneHaptic();

    if (level.nodes.every(node => visited.has(pointKey(node)))) {
      wonRef.current = true;
      chaseEndRef.current = performance.now();
      setIsDragging(false);
      celebrateAtRef.current = performance.now();
      // Reduced motion draws the verdict once, so redraw it when it should be gone.
      if (reducedMotion) window.setTimeout(() => renderRef.current(performance.now()), BANNER_MS);
      if (!reducedMotion) {
        const colors = getThemeColors();
        const cell = metricsRef.current.cellSize;
        const end = next[next.length - 1];
        for (let index = 0; index < 70; index++) {
          const angle = Math.random() * Math.PI * 2;
          const speed = 1 + Math.random() * 4;
          particlesRef.current.push({
            x: end.x * cell + cell / 2,
            y: end.y * cell + cell / 2,
            vx: Math.cos(angle) * speed,
            vy: Math.sin(angle) * speed,
            life: 700 + Math.random() * 600,
            maxLife: 1300,
            size: 1.5 + Math.random() * 3,
            color: [colors.primary, colors.secondary, WIN_PINK][index % 3],
          });
        }
      }
      playWinSound(level.nodes);
      playSurgeSound();
      callbacksRef.current.onComplete(next.length - 1, next);
    }

    return true;
  }, [chaseMsPerNode, disableUndo, getThemeColors, level.nodes, nodeKeys, paused, reducedMotion, rules, undoPath]);

  const handleInputStart = useCallback((event: React.MouseEvent | React.TouchEvent) => {
    if (paused) return;
    event.preventDefault();
    containerRef.current?.focus({ preventScroll: true });

    const touch = "touches" in event ? event.touches[0] : null;
    const clientX = touch ? touch.clientX : (event as React.MouseEvent).clientX;
    const clientY = touch ? touch.clientY : (event as React.MouseEvent).clientY;
    const position = getGridPos(clientX, clientY);
    if (!position) return;

    const head = pathRef.current[pathRef.current.length - 1];
    if (head && position.x === head.x && position.y === head.y) {
      setIsDragging(true);
      lastPointerRef.current = position;
    }
  }, [getGridPos, paused]);

  const handleInputMove = useCallback((event: React.MouseEvent | React.TouchEvent) => {
    if (!isDragging || paused) return;
    event.preventDefault();

    const touch = "touches" in event ? event.touches[0] : null;
    const clientX = touch ? touch.clientX : (event as React.MouseEvent).clientX;
    const clientY = touch ? touch.clientY : (event as React.MouseEvent).clientY;
    const target = getGridPos(clientX, clientY);
    if (!target) return;

    const start = lastPointerRef.current ?? pathRef.current[pathRef.current.length - 1];
    if (!start || (target.x === start.x && target.y === start.y)) return;

    // Fill every cell between pointer samples so fast swipes never skip a node.
    // A sample that lands diagonally (a fast corner cut) can be reached by two
    // L-shaped routes, so each step tries both axes and takes the one the rules
    // allow, preferring the axis with more distance left. Stepping back onto the
    // previous node is an undo, so it is only the last resort.
    const cursor = { ...start };
    let lastReached = { ...start };
    let guard = level.gridSize * level.gridSize;
    while ((cursor.x !== target.x || cursor.y !== target.y) && guard-- > 0) {
      const dx = target.x - cursor.x;
      const dy = target.y - cursor.y;
      const current = pathRef.current;
      const previous = current[current.length - 2];
      const isBack = (point: Point) => Boolean(previous && previous.x === point.x && previous.y === point.y);
      const steps: { point: Point; remaining: number }[] = [];
      if (dx !== 0) steps.push({ point: { x: cursor.x + Math.sign(dx), y: cursor.y }, remaining: Math.abs(dx) });
      if (dy !== 0) steps.push({ point: { x: cursor.x, y: cursor.y + Math.sign(dy) }, remaining: Math.abs(dy) });
      steps.sort((first, second) =>
        Number(isBack(first.point)) - Number(isBack(second.point)) || second.remaining - first.remaining);

      const moved = steps.find(step => tryMove(step.point));
      const head = pathRef.current[pathRef.current.length - 1];
      if (!moved || !head) {
        // The real head, not the pointer cell: a portal hop or a refused move
        // leaves the line somewhere else.
        lastReached = head ?? lastReached;
        break;
      }
      cursor.x = head.x;
      cursor.y = head.y;
      lastReached = { ...head };
    }

    lastPointerRef.current = lastReached;
  }, [getGridPos, isDragging, paused, tryMove]);

  const handleInputEnd = useCallback(() => {
    setIsDragging(false);
    lastPointerRef.current = null;
  }, []);

  const handleBoardKey = useCallback((event: KeyboardEvent | React.KeyboardEvent<HTMLDivElement>) => {
    if (paused || event.defaultPrevented) return;

    const target = event.target as HTMLElement | null;
    if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.closest("[role='dialog']"))) {
      return;
    }

    if (event.key === "Backspace" || event.key === "Delete"
      || ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "z")) {
      event.preventDefault();
      undoPath();
      return;
    }

    const directions: Record<string, Point> = {
      ArrowUp: { x: 0, y: -1 },
      ArrowDown: { x: 0, y: 1 },
      ArrowLeft: { x: -1, y: 0 },
      ArrowRight: { x: 1, y: 0 },
    };
    const direction = directions[event.key];
    if (!direction) return;

    event.preventDefault();
    const head = pathRef.current[pathRef.current.length - 1];
    if (!head) return;
    tryMove({ x: head.x + direction.x, y: head.y + direction.y });
  }, [paused, tryMove, undoPath]);

  const handleKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    handleBoardKey(event);
  }, [handleBoardKey]);

  useEffect(() => {
    window.addEventListener("keydown", handleBoardKey);
    return () => window.removeEventListener("keydown", handleBoardKey);
  }, [handleBoardKey]);

  // Gamepad: D-pad or left stick steers the head, B undoes. Repeats while held.
  useEffect(() => {
    if (paused || typeof navigator === "undefined" || typeof navigator.getGamepads !== "function") return;
    let frame = 0;
    let heldKey: string | null = null;
    let lastMoveAt = 0;
    let undoHeld = false;

    const poll = (time: number) => {
      const pad = Array.from(navigator.getGamepads()).find(Boolean);
      if (pad) {
        const pressed = (index: number) => Boolean(pad.buttons[index]?.pressed);
        const [axisX = 0, axisY = 0] = pad.axes;
        let direction: Point | null = null;
        if (pressed(12) || axisY < -0.6) direction = { x: 0, y: -1 };
        else if (pressed(13) || axisY > 0.6) direction = { x: 0, y: 1 };
        else if (pressed(14) || axisX < -0.6) direction = { x: -1, y: 0 };
        else if (pressed(15) || axisX > 0.6) direction = { x: 1, y: 0 };

        const directionKey = direction ? `${direction.x},${direction.y}` : null;
        if (direction && (directionKey !== heldKey || time - lastMoveAt > 140)) {
          const head = pathRef.current[pathRef.current.length - 1];
          if (head) tryMove({ x: head.x + direction.x, y: head.y + direction.y });
          lastMoveAt = time;
        }
        heldKey = directionKey;

        const undo = pressed(1);
        if (undo && !undoHeld) undoPath();
        undoHeld = undo;
      }
      frame = requestAnimationFrame(poll);
    };
    frame = requestAnimationFrame(poll);
    return () => cancelAnimationFrame(frame);
  }, [paused, tryMove, undoPath]);

  const visitedCount = countVisitedNodes(path);
  const descriptionId = useId();
  const head = path[path.length - 1];

  return (
    <div
      ref={containerRef}
      role="application"
      tabIndex={0}
      aria-describedby={boardDescription ? descriptionId : undefined}
      aria-label={gridLabel ?? `Puzzle grid, ${level.gridSize} by ${level.gridSize}. Drag from the glowing start node through every node, or use the arrow keys.`}
      onKeyDown={handleKeyDown}
      className="relative flex h-full w-full select-none items-center justify-center p-2 outline-none focus-visible:ring-2 focus-visible:ring-primary/50 md:p-4"
      style={{
        WebkitTouchCallout: "none",
        WebkitUserSelect: "none",
        touchAction: "none",
        overscrollBehavior: "contain",
      } as React.CSSProperties}
    >
      <span className="sr-only" aria-live="polite" role="status">
        {t("nodesVisitedLive", { count: visitedCount, total: level.nodes.length })}
      </span>
      {boardDescription && (
        <p id={descriptionId} className="sr-only">{boardDescription}</p>
      )}
      {head && (
        <span className="sr-only" aria-live="polite">
          {t("headPosition", { x: head.x, y: head.y })}
        </span>
      )}
      <motion.canvas
        ref={canvasRef}
        initial={reducedMotion ? false : { opacity: 0, scale: 0.94 }}
        animate={{ opacity: 1, scale: 1 }}
        transition={{ duration: reducedMotion ? 0 : 0.35 }}
        onMouseDown={handleInputStart}
        onMouseMove={handleInputMove}
        onMouseUp={handleInputEnd}
        onMouseLeave={handleInputEnd}
        onTouchStart={handleInputStart}
        onTouchMove={handleInputMove}
        onTouchEnd={handleInputEnd}
        onTouchCancel={handleInputEnd}
        onContextMenu={event => event.preventDefault()}
        className="max-h-full max-w-full cursor-crosshair touch-none"
        style={{
          WebkitTouchCallout: "none",
          WebkitUserSelect: "none",
          userSelect: "none",
          WebkitUserDrag: "none",
          touchAction: "none",
          WebkitFontSmoothing: "antialiased",
        } as React.CSSProperties}
      />
      <div className="sr-only" aria-live="polite">
        {statusText ?? `${path.length} of ${level.nodes.length} nodes connected.`}
      </div>
    </div>
  );
});
