import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Chess, type Square, type PieceSymbol, type Color, type Move } from "chess.js";
import initCore, { legal_moves, is_legal } from "./wasm/fennec_core.js";
import { requestExternalMove, type DifficultyLevel, type EngineMode } from "./ai/externalAi";
import { playChessSound, setSoundMuted } from "./audio/chessAudio";
import { ChessPiece } from "./components/ChessPiece";
import { FennecCompanion } from "./components/FennecCompanion";
import { BOT_PERSONAS, pickQuip, type FennecMood } from "./data/fennecQuips";

type EngineState = "loading" | "ready" | "error";
type PromotionChoice = "q" | "r" | "b" | "n";
type LastMove = { from: string; to: string };

const MODE_STORAGE_KEY = "fennec_engine_mode";
const KEY_STORAGE_KEY = "fennec_access_key";
const MUTE_STORAGE_KEY = "fennec_sound_muted";
const FILES = "abcdefgh";

const STRENGTH_META: Record<DifficultyLevel, { label: string; rating: string; skill: number; uciGo: string }> = {
  easy: { label: "Casual", rating: "1300", skill: 6, uciGo: "go depth 10" },
  medium: { label: "Club", rating: "1750", skill: 13, uciGo: "go depth 14" },
  hard: { label: "Master", rating: "2200", skill: 18, uciGo: "go movetime 1400" },
  master: { label: "Grandmaster", rating: "2600+", skill: 20, uciGo: "go movetime 2500" }
};

const START_COUNTS: Record<Exclude<PieceSymbol, "k">, number> = { q: 1, r: 2, b: 2, n: 2, p: 8 };
const PIECE_VALUES: Record<Exclude<PieceSymbol, "k">, number> = { q: 9, r: 5, b: 3, n: 3, p: 1 };
const PIECE_ORDER: Array<Exclude<PieceSymbol, "k">> = ["q", "r", "b", "n", "p"];
const MINI_GLYPHS: Record<Color, Record<Exclude<PieceSymbol, "k">, string>> = {
  w: { q: "♕", r: "♖", b: "♗", n: "♘", p: "♙" },
  b: { q: "♛", r: "♜", b: "♝", n: "♞", p: "♟" }
};

function readStoredValue(key: string, fallback = ""): string {
  try {
    return window.localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}

function writeStoredValue(key: string, value: string): void {
  try {
    if (value) window.localStorage.setItem(key, value);
    else window.localStorage.removeItem(key);
  } catch {
    // Ignore storage restrictions.
  }
}

function formatClock(seconds: number): string {
  const mm = Math.floor(seconds / 60).toString().padStart(2, "0");
  const ss = (seconds % 60).toString().padStart(2, "0");
  return `${mm}:${ss}`;
}

function playMoveAudio(current: Chess, played: Move, actorIsHuman: boolean): void {
  if (current.isCheckmate()) {
    playChessSound(actorIsHuman ? "win" : "loss");
  } else if (current.isDraw()) {
    playChessSound("draw");
  } else if (current.isCheck()) {
    playChessSound("check");
  } else if (played.captured) {
    playChessSound("capture");
  } else if (played.san.startsWith("O-")) {
    playChessSound("castle");
  } else {
    playChessSound("move");
  }
}

function SoundIcon({ muted }: { muted: boolean }) {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
      {muted ? (
        <>
          <line x1="22" y1="9" x2="16" y2="15" />
          <line x1="16" y1="9" x2="22" y2="15" />
        </>
      ) : (
        <>
          <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
          <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />
        </>
      )}
    </svg>
  );
}

function computeMaterial(game: Chess) {
  const remaining: Record<Color, Record<Exclude<PieceSymbol, "k">, number>> = {
    w: { q: 0, r: 0, b: 0, n: 0, p: 0 },
    b: { q: 0, r: 0, b: 0, n: 0, p: 0 }
  };
  const kingSq: Record<Color, Square | null> = { w: null, b: null };

  for (const row of game.board()) {
    for (const cell of row) {
      if (!cell) continue;
      if (cell.type === "k") {
        kingSq[cell.color] = cell.square;
      } else {
        remaining[cell.color][cell.type] += 1;
      }
    }
  }

  const capturedByWhite: Array<Exclude<PieceSymbol, "k">> = [];
  const capturedByBlack: Array<Exclude<PieceSymbol, "k">> = [];
  let whitePts = 0;
  let blackPts = 0;

  for (const piece of PIECE_ORDER) {
    const missingBlack = Math.max(0, START_COUNTS[piece] - remaining.b[piece]);
    const missingWhite = Math.max(0, START_COUNTS[piece] - remaining.w[piece]);
    for (let i = 0; i < missingBlack; i++) capturedByWhite.push(piece);
    for (let i = 0; i < missingWhite; i++) capturedByBlack.push(piece);
    whitePts += remaining.w[piece] * PIECE_VALUES[piece];
    blackPts += remaining.b[piece] * PIECE_VALUES[piece];
  }

  return {
    capturedByWhite,
    capturedByBlack,
    whiteLead: whitePts - blackPts,
    kingSq
  };
}

export default function App() {
  const gameRef = useRef(new Chess());
  const workerRef = useRef<Worker | null>(null);
  const rustReadyRef = useRef(false);
  const engineReadyRef = useRef(false);
  const aiBusyRef = useRef(false);
  const aiAbortRef = useRef<AbortController | null>(null);
  const fallbackReasonRef = useRef<string | null>(null);
  const flaggedRef = useRef<Color | null>(null);
  const moveListRef = useRef<HTMLDivElement | null>(null);

  const [revision, setRevision] = useState(0);
  const [engineState, setEngineState] = useState<EngineState>("loading");
  const [rustReady, setRustReady] = useState(false);
  const [thinking, setThinking] = useState(false);
  const [selected, setSelected] = useState<Square | null>(null);
  const [lastMove, setLastMove] = useState<LastMove | null>(null);
  const [promotion, setPromotion] = useState<{ from: Square; to: Square } | null>(null);
  const [message, setMessage] = useState("White to move.");
  const [depth, setDepth] = useState(0);
  const [evaluation, setEvaluation] = useState("0.0");
  const [moveLog, setMoveLog] = useState<string[]>([]);
  const [whiteTime, setWhiteTime] = useState(10 * 60);
  const [blackTime, setBlackTime] = useState(10 * 60);
  const [clockRunning, setClockRunning] = useState(false);
  const [humanColor, setHumanColor] = useState<Color>("w");
  const [flipped, setFlipped] = useState(false);
  const [difficulty, setDifficulty] = useState<DifficultyLevel>("hard");
  const [mode, setMode] = useState<EngineMode>(() => {
    const saved = readStoredValue(MODE_STORAGE_KEY, "standard");
    return saved === "key" ? "key" : "standard";
  });
  const [accessKey, setAccessKey] = useState(() => readStoredValue(KEY_STORAGE_KEY, ""));
  const [muted, setMuted] = useState(() => readStoredValue(MUTE_STORAGE_KEY, "") === "1");
  const [overlayDismissed, setOverlayDismissed] = useState(false);
  const [gameStarted, setGameStarted] = useState(false);
  const [flaggedColor, setFlaggedColor] = useState<Color | null>(null);

  useEffect(() => {
    setSoundMuted(muted);
  }, [muted]);

  const toggleSound = () => {
    setMuted((prev) => {
      const next = !prev;
      setSoundMuted(next);
      writeStoredValue(MUTE_STORAGE_KEY, next ? "1" : "");
      return next;
    });
  };

  const strength = STRENGTH_META[difficulty];
  const persona = BOT_PERSONAS[difficulty];
  const [fennecMood, setFennecMood] = useState<FennecMood>("smug");
  const [fennecQuip, setFennecQuip] = useState<string>(() => pickQuip("start").text);
  const [chaosMode, setChaosMode] = useState<boolean>(true);
  const game = gameRef.current;
  const isOver = game.isGameOver() || flaggedColor !== null;
  const humanTurn = game.turn() === humanColor;

  const legalTargets = useMemo(() => {
    if (!selected || !humanTurn || thinking || isOver) return new Set<string>();
    return new Set(game.moves({ square: selected, verbose: true }).map((m) => m.to));
  }, [selected, revision, humanTurn, thinking, isOver]);

  const material = useMemo(() => computeMaterial(game), [revision]);
  const checkedSquare = game.inCheck() ? material.kingSq[game.turn()] : null;

  const refresh = useCallback(() => setRevision((v) => v + 1), []);

  useEffect(() => {
    if (moveListRef.current) {
      moveListRef.current.scrollTop = moveListRef.current.scrollHeight;
    }
    if (chaosMode && moveLog.length > 0 && moveLog.length % 5 === 0) {
      const twists = [
        "🌪️ CHAOS TWIST: Pawns are caffeinated! Play fast!",
        "⚡ CHAOS TWIST: Blunder Shield OFF — no mercy!",
        "🔥 CHAOS TWIST: Next capture gets a savage roast!",
        "🎭 CHAOS TWIST: Mind games active — fake a blunder!"
      ];
      setFennecMood("hyped");
      setFennecQuip(twists[Math.floor(Math.random() * twists.length)]);
    }
  }, [moveLog.length, chaosMode]);

  const applyOpponentMove = useCallback((uci: string, customNote?: string) => {
    const current = gameRef.current;
    const fallbackNote = fallbackReasonRef.current;
    fallbackReasonRef.current = null;

    if (rustReadyRef.current && is_legal(current.fen(), uci)) {
      try {
        const played = current.move({
          from: uci.slice(0, 2),
          to: uci.slice(2, 4),
          ...(uci.length > 4 ? { promotion: uci[4] as PromotionChoice } : {})
        });
        if (played) {
          playMoveAudio(current, played, false);
          setLastMove({ from: played.from, to: played.to });
          setMoveLog((log) => [...log, played.san]);
          setMessage(
            current.isCheckmate()
              ? "Checkmate."
              : current.isDraw()
              ? "Draw."
              : current.isCheck()
              ? `Check (${played.san}). Your move.`
              : customNote || (fallbackNote ? `Fennec played ${played.san} (${fallbackNote}).` : `Fennec played ${played.san}.`)
          );
          refresh();
        }
      } catch (error) {
        console.error("Invalid move returned:", error);
        setMessage("Move could not be applied. Start a new game.");
      }
    } else {
      setMessage("Rules check rejected move. Start a new game.");
    }
    aiBusyRef.current = false;
    setThinking(false);
    setClockRunning(!current.isGameOver());
  }, [refresh]);

  const applyOpponentMoveRef = useRef(applyOpponentMove);
  applyOpponentMoveRef.current = applyOpponentMove;

  useEffect(() => {
    let alive = true;
    initCore()
      .then(() => {
        if (!alive) return;
        rustReadyRef.current = true;
        setRustReady(true);
      })
      .catch((error) => {
        console.error("Rules core failed to load:", error);
        if (alive) setMessage("Move validator failed to load.");
      });

    const worker = new Worker(`${import.meta.env.BASE_URL}engine/stockfish-19-lite-single.js`);
    workerRef.current = worker;
    worker.onmessage = (event: MessageEvent<string>) => {
      const line = String(event.data ?? "").trim();
      if (line === "uciok") {
        worker.postMessage("setoption name Threads value 1");
        worker.postMessage("setoption name Hash value 64");
        worker.postMessage("isready");
      } else if (line === "readyok") {
        engineReadyRef.current = true;
        if (alive) setEngineState("ready");
      } else {
        const depthMatch = line.match(/\bdepth (\d+)/);
        if (depthMatch && alive) setDepth(Number(depthMatch[1]));

        const mateMatch = line.match(/\bscore mate (-?\d+)/);
        const cpMatch = line.match(/\bscore cp (-?\d+)/);
        if (mateMatch && alive) {
          const m = Number(mateMatch[1]);
          setEvaluation(m > 0 ? `M${m}` : `-M${Math.abs(m)}`);
        } else if (cpMatch && alive) {
          const sideSign = gameRef.current.turn() === "w" ? 1 : -1;
          const pawns = ((Number(cpMatch[1]) * sideSign) / 100).toFixed(1);
          setEvaluation(Number(pawns) > 0 ? `+${pawns}` : pawns);
        }

        const best = line.match(/^bestmove\s+(\S+)/);
        if (best && best[1] !== "(none)" && alive && !flaggedRef.current) {
          applyOpponentMoveRef.current(best[1]);
        }
      }
    };
    worker.onerror = (event) => {
      console.error("Engine worker error:", event);
      if (alive) setEngineState("error");
    };
    worker.postMessage("uci");

    return () => {
      alive = false;
      aiAbortRef.current?.abort();
      worker.terminate();
      workerRef.current = null;
    };
  }, [refresh]);

  useEffect(() => {
    if (!clockRunning || isOver || flaggedColor) return;
    const timer = window.setInterval(() => {
      const side = gameRef.current.turn();
      const remaining = side === "w" ? whiteTime : blackTime;
      if (remaining <= 1) {
        if (side === "w") setWhiteTime(0); else setBlackTime(0);
        flaggedRef.current = side;
        setFlaggedColor(side);
        setClockRunning(false);
        workerRef.current?.postMessage("stop");
        aiAbortRef.current?.abort();
        aiBusyRef.current = false;
        setThinking(false);
        playChessSound(side === humanColor ? "loss" : "win");
        setMessage(side === humanColor ? "Time expired. Fennec wins." : "Time expired. You win.");
      } else if (side === "w") {
        setWhiteTime(remaining - 1);
      } else {
        setBlackTime(remaining - 1);
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [clockRunning, revision, isOver, flaggedColor, whiteTime, blackTime, humanColor]);

  const askOpponent = useCallback(() => {
    const worker = workerRef.current;
    const current = gameRef.current;
    fallbackReasonRef.current = null;
    if (!rustReadyRef.current || current.isGameOver()) return;

    const triggerLocalSearch = () => {
      if (!worker || !engineReadyRef.current) {
        aiBusyRef.current = false;
        setThinking(false);
        setMessage("Engine is still initializing.");
        return;
      }
      worker.postMessage(`setoption name Skill Level value ${strength.skill}`);
      worker.postMessage(`position fen ${current.fen()}`);
      worker.postMessage(strength.uciGo);
    };

    if (mode === "key") {
      aiAbortRef.current?.abort();
      const controller = new AbortController();
      aiAbortRef.current = controller;
      aiBusyRef.current = true;
      setThinking(true);
      setClockRunning(true);
      setDepth(0);
      setEvaluation("—");
      setMessage("Fennec is calculating...");
      const legal = legal_moves(current.fen()).split(" ").filter(Boolean);

      requestExternalMove({
        apiKey: accessKey,
        fen: current.fen(),
        history: current.history(),
        legalMoves: legal,
        difficulty,
        signal: controller.signal
      })
        .then((result) => {
          if (controller.signal.aborted || flaggedRef.current) return;
          applyOpponentMoveRef.current(result.uci, result.note || undefined);
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted || flaggedRef.current) return;
          const errMsg = error instanceof Error ? error.message : "Request failed";
          console.warn("Remote fallback:", error);
          if (worker && engineReadyRef.current) {
            fallbackReasonRef.current = errMsg.includes("429") ? "rate limit fallback" : "fallback active";
            setMessage("Switching to offline engine...");
            triggerLocalSearch();
          } else {
            aiBusyRef.current = false;
            setThinking(false);
            setMessage(errMsg);
          }
        });
      return;
    }

    if (!worker || !engineReadyRef.current) {
      setMessage("Engine is still loading.");
      return;
    }
    aiBusyRef.current = true;
    setThinking(true);
    setClockRunning(true);
    setMessage("Fennec is calculating...");
    setDepth(0);
    triggerLocalSearch();
  }, [accessKey, difficulty, mode, strength]);

  const applyHumanMove = useCallback((from: Square, to: Square, promote?: PromotionChoice) => {
    const current = gameRef.current;
    if (!rustReadyRef.current) {
      setMessage("Validator loading.");
      return;
    }
    const moveList = legal_moves(current.fen()).split(" ");
    const candidate = `${from}${to}${promote ?? ""}`;
    const matching = moveList.filter((uci) => uci.startsWith(`${from}${to}`));
    const chosen = promote ? candidate : matching.length > 1 ? `${from}${to}q` : matching[0];
    if (!chosen || !is_legal(current.fen(), chosen)) {
      setSelected(null);
      return;
    }
    const played = current.move({
      from,
      to,
      ...(chosen.length === 5 ? { promotion: chosen[4] as PromotionChoice } : {})
    });
    if (!played) return;
    playMoveAudio(current, played, true);
    setLastMove({ from: played.from, to: played.to });
    setMoveLog((log) => [...log, played.san]);
    setSelected(null);
    setPromotion(null);
    refresh();
    setClockRunning(!current.isGameOver());
    if (current.isCheckmate()) {
      setMessage("Checkmate. You win.");
    } else if (current.isDraw()) {
      setMessage("Draw.");
    } else {
      setMessage(current.isCheck() ? "Check." : `Played ${played.san}.`);
      window.setTimeout(askOpponent, 60);
    }
  }, [askOpponent, refresh]);

  const onSquareClick = (square: Square) => {
    if (!humanTurn || thinking || isOver || promotion) return;
    const piece = game.get(square);
    if (selected && legalTargets.has(square)) {
      const choices = game.moves({ square: selected, verbose: true }).filter((m) => m.to === square && m.promotion);
      if (choices.length > 1) {
        setPromotion({ from: selected, to: square });
        return;
      }
      applyHumanMove(selected, square);
      return;
    }
    if (piece?.color === humanColor) {
      setSelected(square === selected ? null : square);
      return;
    }
    setSelected(null);
  };

  const undoTurn = () => {
    if (thinking || !game.history().length) return;
    game.undo();
    if (game.turn() !== humanColor && game.history().length) game.undo();
    setMoveLog(game.history());
    const history = game.history({ verbose: true });
    const last = history.at(-1);
    setLastMove(last ? { from: last.from, to: last.to } : null);
    setSelected(null);
    setOverlayDismissed(false);
    setMessage("Move undone.");
    setClockRunning(true);
    refresh();
    if (game.turn() !== humanColor) window.setTimeout(askOpponent, 90);
  };

  const startGame = () => {
    workerRef.current?.postMessage("stop");
    aiAbortRef.current?.abort();
    fallbackReasonRef.current = null;
    aiBusyRef.current = false;
    setThinking(false);
    gameRef.current = new Chess();
    setMoveLog([]);
    setLastMove(null);
    setSelected(null);
    setPromotion(null);
    setWhiteTime(600);
    setBlackTime(600);
    flaggedRef.current = null;
    setFlaggedColor(null);
    setOverlayDismissed(false);
    setDepth(0);
    setEvaluation("0.0");
    setFlipped(humanColor === "b");
    setMessage(humanColor === "w" ? "White to move." : "Fennec to open.");
    setClockRunning(true);
    setGameStarted(true);
    refresh();
    if (humanColor === "b") window.setTimeout(askOpponent, 100);
  };

  const statusText = flaggedColor
    ? (flaggedColor === humanColor ? "Fennec wins on time" : "You win on time")
    : isOver
    ? game.isCheckmate() ? (humanTurn ? "Fennec wins" : "You win") : "Draw"
    : thinking ? "Fennec thinking" : "Your turn";

  const endResult = useMemo(() => {
    if (!isOver) return null;
    const totalMoves = Math.max(1, Math.ceil(moveLog.length / 2));
    if (flaggedColor) {
      const humanLost = flaggedColor === humanColor;
      return {
        outcome: humanLost ? ("loss" as const) : ("win" as const),
        badge: "TIME OUT",
        title: humanLost ? "Fennec Wins" : "You Win",
        subtitle: humanLost ? "You lost on time" : "Fennec ran out of time",
        kingColor: flaggedColor
      };
    }
    if (game.isCheckmate()) {
      const humanLost = humanTurn;
      return {
        outcome: humanLost ? ("loss" as const) : ("win" as const),
        badge: "CHECKMATE",
        title: humanLost ? "Fennec Wins" : "You Win",
        subtitle: humanLost ? `You lost by checkmate · ${totalMoves} moves` : `Checkmate in ${totalMoves} moves`,
        kingColor: game.turn()
      };
    }
    const drawReason = game.isStalemate()
      ? "Stalemate"
      : game.isThreefoldRepetition()
      ? "Threefold repetition"
      : game.isInsufficientMaterial()
      ? "Insufficient material"
      : "50-move rule";
    return {
      outcome: "draw" as const,
      badge: game.isStalemate() ? "STALEMATE" : "DRAW",
      title: "Draw",
      subtitle: `${drawReason} · ${totalMoves} moves`,
      kingColor: humanColor
    };
  }, [flaggedColor, game, humanColor, humanTurn, isOver, moveLog.length]);

  const missingKey = mode === "key" && !accessKey.trim();
  const engineOnline = rustReady && (mode === "key" || engineState === "ready");

  const squares = Array.from({ length: 64 }, (_, index) => {
    const displayRow = Math.floor(index / 8);
    const displayCol = index % 8;
    const row = flipped ? 7 - displayRow : displayRow;
    const col = flipped ? 7 - displayCol : displayCol;
    const square = `${FILES[col]}${8 - row}` as Square;
    const piece = game.get(square);
    const isLight = (row + col) % 2 === 1;
    const isSelected = selected === square;
    const isLast = lastMove?.from === square || lastMove?.to === square;
    const isTarget = legalTargets.has(square);
    const isCheckSq = checkedSquare === square;

    return (
      <button
        className={`square ${isLight ? "light" : "dark"} ${isSelected ? "selected" : ""} ${isLast ? "last" : ""} ${isCheckSq ? "in-check" : ""}`}
        key={square}
        onClick={() => onSquareClick(square)}
        aria-label={`${square}${piece ? ` ${piece.color === "w" ? "white" : "black"} ${piece.type}` : ""}`}
        disabled={!humanTurn || thinking || isOver}
      >
        {displayCol === 0 && <span className="rank-label">{8 - row}</span>}
        {displayRow === 7 && <span className="file-label">{FILES[col]}</span>}
        {piece && <ChessPiece type={piece.type} color={piece.color} />}
        {isTarget && !piece && <span className="move-dot" />}
        {isTarget && piece && <span className="capture-ring" />}
      </button>
    );
  });

  const renderCaptured = (color: Color) => {
    const list = color === "w" ? material.capturedByWhite : material.capturedByBlack;
    const lead = color === "w" ? material.whiteLead : -material.whiteLead;
    const capturedColor: Color = color === "w" ? "b" : "w";
    if (!list.length && lead <= 0) return null;
    return (
      <span className="captured-strip">
        {list.map((p, i) => (
          <span key={`${p}-${i}`} className="cap-glyph">{MINI_GLYPHS[capturedColor][p]}</span>
        ))}
        {lead > 0 && <span className="mat-lead">+{lead}</span>}
      </span>
    );
  };

  const evalNumeric = evaluation.startsWith("M") ? 10 : evaluation.startsWith("-M") ? -10 : Number(evaluation === "—" ? 0 : evaluation);
  const evalBarPct = Math.min(96, Math.max(4, 50 + evalNumeric * 5));

  const topColor: Color = flipped ? humanColor : (humanColor === "w" ? "b" : "w");
  const bottomColor: Color = flipped ? (humanColor === "w" ? "b" : "w") : humanColor;
  const topIsHuman = topColor === humanColor;

  if (!gameStarted) {
    return (
      <main className="shell setup-page">
        <header className="topbar">
          <a className="brand" href={import.meta.env.BASE_URL}>
            <span className="brand-crest" aria-hidden="true">♞</span>
            <span className="brand-title">Fennec Gambit</span>
          </a>
          <div className="topbar-actions">
            <button type="button" className="icon-toggle" onClick={toggleSound} aria-label={muted ? "Unmute sound" : "Mute sound"} title={muted ? "Unmute sound" : "Mute sound"}>
              <SoundIcon muted={muted} />
            </button>
            <span className="engine-pill">
              <span className={`pip ${engineOnline ? "ready" : ""}`} />
              {engineOnline ? "Ready" : engineState === "error" ? "Error" : "Loading"}
            </span>
          </div>
        </header>

        <section className="setup-center">
          <div className="setup-card">
            <div className="setup-head">
              <h1>New Match</h1>
              <p>Select your color and strength to begin.</p>
            </div>

            <div className="field-group">
              <div className="field-label">Side</div>
              <div className="seg-grid two-col">
                <button className={`seg-btn ${humanColor === "w" ? "active" : ""}`} onClick={() => setHumanColor("w")}>
                  <span className="seg-piece"><ChessPiece type="k" color="w" /></span>
                  <span>
                    <strong>White</strong>
                    <small>First move</small>
                  </span>
                </button>
                <button className={`seg-btn ${humanColor === "b" ? "active" : ""}`} onClick={() => setHumanColor("b")}>
                  <span className="seg-piece"><ChessPiece type="k" color="b" /></span>
                  <span>
                    <strong>Black</strong>
                    <small>Second move</small>
                  </span>
                </button>
              </div>
            </div>

            <div className="field-group">
              <div className="field-label">Strength</div>
              <div className="seg-grid four-col">
                {(["easy", "medium", "hard", "master"] as const).map((level) => (
                  <button
                    key={level}
                    className={`seg-btn compact ${difficulty === level ? "active" : ""}`}
                    onClick={() => setDifficulty(level)}
                  >
                    <strong>{BOT_PERSONAS[level].avatar} {BOT_PERSONAS[level].name}</strong>
                    <small>{BOT_PERSONAS[level].rating}</small>
                  </button>
                ))}
              </div>
            </div>

            <div className="field-group">
              <div className="field-label">Mode</div>
              <div className="seg-grid two-col">
                <button
                  className={`seg-btn compact ${mode === "standard" ? "active" : ""}`}
                  onClick={() => { setMode("standard"); writeStoredValue(MODE_STORAGE_KEY, "standard"); }}
                >
                  <strong>Standard</strong>
                  <small>Offline play</small>
                </button>
                <button
                  className={`seg-btn compact ${mode === "key" ? "active" : ""}`}
                  onClick={() => { setMode("key"); writeStoredValue(MODE_STORAGE_KEY, "key"); }}
                >
                  <strong>Key Mode</strong>
                  <small>Access key</small>
                </button>
              </div>

              {mode === "key" && (
                <div className="key-box">
                  <input
                    id="access-key-input"
                    type="password"
                    autoComplete="off"
                    placeholder="Enter access key..."
                    value={accessKey}
                    onChange={(event) => {
                      const next = event.target.value;
                      setAccessKey(next);
                      writeStoredValue(KEY_STORAGE_KEY, next);
                    }}
                  />
                  {accessKey && (
                    <button
                      type="button"
                      className="btn-ghost"
                      onClick={() => {
                        setAccessKey("");
                        writeStoredValue(KEY_STORAGE_KEY, "");
                      }}
                    >
                      Clear
                    </button>
                  )}
                </div>
              )}
            </div>

            <button className="btn-primary start-cta" disabled={!engineOnline || missingKey} onClick={startGame}>
              {!engineOnline ? "Loading…" : missingKey ? "Enter Key to Start" : "Start Match"}
            </button>
          </div>
        </section>
      </main>
    );
  }

  return (
    <main className="shell arena-page">
      <header className="topbar">
        <a className="brand" href={import.meta.env.BASE_URL}>
          <span className="brand-crest" aria-hidden="true">♞</span>
          <span className="brand-title">Fennec Gambit</span>
        </a>
        <div className="topbar-actions">
          <button type="button" className="icon-toggle" onClick={toggleSound} aria-label={muted ? "Unmute sound" : "Mute sound"} title={muted ? "Unmute sound" : "Mute sound"}>
            <SoundIcon muted={muted} />
          </button>
          <span className="engine-pill">
            <span className={`pip ${thinking ? "busy" : engineOnline ? "ready" : ""}`} />
            {thinking ? "Thinking" : `${strength.label} · ${strength.rating}`}
          </span>
        </div>
      </header>

      <section className="arena-grid">
        <div className="board-col">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "6px" }}>
            <button
              type="button"
              onClick={() => setChaosMode((v) => !v)}
              style={{
                padding: "4px 10px",
                borderRadius: "999px",
                fontSize: "12px",
                fontWeight: 700,
                cursor: "pointer",
                border: "1px solid rgba(255,169,77,0.45)",
                background: chaosMode ? "linear-gradient(135deg, #FF922B, #F03E3E)" : "rgba(255,255,255,0.08)",
                color: "#FFFFFF"
              }}
            >
              {chaosMode ? "🔥 Chaos Mode: ON" : "😴 Chaos Mode: OFF"}
            </button>
          </div>
          <FennecCompanion mood={fennecMood} quip={fennecQuip} botName={persona.name} botAvatar={persona.avatar} />
          <div className="player-row">
            <div className="player-id">
              <span className={`seat-badge ${topColor === "w" ? "white" : "black"}`} />
              <div className="player-text">
                <div className="name-line">
                  <strong>{topIsHuman ? "You" : "Fennec"}</strong>
                  <span className="rating-tag">{topIsHuman ? (topColor === "w" ? "White" : "Black") : strength.rating}</span>
                </div>
                {renderCaptured(topColor)}
              </div>
            </div>
            <div className={`clock-box ${!isOver && game.turn() === topColor ? "active" : ""}`}>
              {formatClock(topColor === "w" ? whiteTime : blackTime)}
            </div>
          </div>

          <div className="board-frame">
            <div className="board">{squares}</div>
            {endResult && !overlayDismissed && (
              <div className={`result-overlay outcome-${endResult.outcome}`} role="dialog" aria-label={endResult.title}>
                <div className="result-card">
                  <div className="result-emblem">
                    <ChessPiece type="k" color={endResult.kingColor} />
                  </div>
                  <span className="result-badge">{endResult.badge}</span>
                  <h2 className="result-title">{endResult.title}</h2>
                  <p className="result-sub">{endResult.subtitle}</p>
                  <div className="result-actions">
                    <button type="button" className="btn-primary" onClick={startGame}>
                      {endResult.outcome === "loss" ? "Rematch" : "New Game"}
                    </button>
                    <button type="button" className="btn-secondary" onClick={() => setOverlayDismissed(true)}>
                      Review Board
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>

          <div className="player-row">
            <div className="player-id">
              <span className={`seat-badge ${bottomColor === "w" ? "white" : "black"}`} />
              <div className="player-text">
                <div className="name-line">
                  <strong>{!topIsHuman ? "You" : "Fennec"}</strong>
                  <span className="rating-tag">{!topIsHuman ? (bottomColor === "w" ? "White" : "Black") : strength.rating}</span>
                </div>
                {renderCaptured(bottomColor)}
              </div>
            </div>
            <div className={`clock-box ${!isOver && game.turn() === bottomColor ? "active" : ""}`}>
              {formatClock(bottomColor === "w" ? whiteTime : blackTime)}
            </div>
          </div>

          {promotion && (
            <div className="promo-bar">
              <span>Promote to</span>
              {(["q", "r", "b", "n"] as PromotionChoice[]).map((choice) => (
                <button key={choice} onClick={() => applyHumanMove(promotion.from, promotion.to, choice)} aria-label={`Promote to ${choice}`}>
                  <ChessPiece type={choice} color={humanColor} />
                </button>
              ))}
            </div>
          )}
        </div>

        <aside className="panel-col">
          <div className="card status-card">
            <div className="card-top">
              <span className="card-title">Match</span>
              <span className="card-meta">{isOver ? "Game over" : `${game.turn() === "w" ? "White" : "Black"} to move`}</span>
            </div>
            <div className="match-status">{statusText}</div>
            <p className="status-note">{message}</p>
            <div className="eval-row">
              <div className="eval-track" title="Evaluation bar">
                <span className="eval-fill" style={{ width: `${evalBarPct}%` }} />
              </div>
              <span className="eval-num">{evaluation}</span>
              {depth > 0 && <span className="depth-num">d{depth}</span>}
            </div>
          </div>

          <div className="card moves-card">
            <div className="card-top">
              <span className="card-title">Notation</span>
              <span className="card-meta">{moveLog.length} plies</span>
            </div>
            <div className="move-list" ref={moveListRef}>
              {moveLog.length === 0 ? (
                <div className="empty-moves">No moves played yet.</div>
              ) : (
                Array.from({ length: Math.ceil(moveLog.length / 2) }, (_, i) => (
                  <div className="move-row" key={i}>
                    <span>{i + 1}.</span>
                    <strong>{moveLog[i * 2]}</strong>
                    <strong>{moveLog[i * 2 + 1] ?? ""}</strong>
                  </div>
                ))
              )}
            </div>
          </div>

          <div className="controls-grid">
            <button className="btn-secondary" onClick={undoTurn} disabled={thinking || moveLog.length === 0}>
              Undo
            </button>
            <button className="btn-secondary" onClick={() => setFlipped((f) => !f)}>
              Flip Board
            </button>
            <button className="btn-primary" onClick={startGame}>
              New Game
            </button>
            <button
              className="btn-secondary"
              onClick={() => {
                workerRef.current?.postMessage("stop");
                aiAbortRef.current?.abort();
                aiBusyRef.current = false;
                setThinking(false);
                setClockRunning(false);
                setGameStarted(false);
              }}
            >
              Setup
            </button>
          </div>
        </aside>
      </section>
    </main>
  );
}
