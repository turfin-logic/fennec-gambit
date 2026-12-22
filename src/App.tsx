import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Chess, type Square, type PieceSymbol, type Color } from "chess.js";
import initCore, { legal_moves, is_legal } from "./wasm/fennec_core.js";

type EngineState = "loading" | "ready" | "error";
type PromotionChoice = "q" | "r" | "b" | "n";
type LastMove = { from: string; to: string };

const FILES = "abcdefgh";
const PIECES: Record<Color, Record<PieceSymbol, string>> = {
  w: { k: "♔", q: "♕", r: "♖", b: "♗", n: "♘", p: "♙" },
  b: { k: "♚", q: "♛", r: "♜", b: "♝", n: "♞", p: "♟" }
};

function moveToUci(move: { from: string; to: string; promotion?: string }) {
  return `${move.from}${move.to}${move.promotion ?? ""}`;
}

function formatClock(seconds: number) {
  const mm = Math.floor(seconds / 60).toString().padStart(2, "0");
  const ss = (seconds % 60).toString().padStart(2, "0");
  return `${mm}:${ss}`;
}

export default function App() {
  const gameRef = useRef(new Chess());
  const workerRef = useRef<Worker | null>(null);
  const rustReadyRef = useRef(false);
  const engineReadyRef = useRef(false);
  const aiBusyRef = useRef(false);
  const [revision, setRevision] = useState(0);
  const [engineState, setEngineState] = useState<EngineState>("loading");
  const [rustReady, setRustReady] = useState(false);
  const [thinking, setThinking] = useState(false);
  const [selected, setSelected] = useState<Square | null>(null);
  const [lastMove, setLastMove] = useState<LastMove | null>(null);
  const [promotion, setPromotion] = useState<{ from: Square; to: Square } | null>(null);
  const [message, setMessage] = useState("Your move. Make it count.");
  const [depth, setDepth] = useState(0);
  const [evaluation, setEvaluation] = useState("—");
  const [moveLog, setMoveLog] = useState<string[]>([]);
  const [whiteTime, setWhiteTime] = useState(10 * 60);
  const [blackTime, setBlackTime] = useState(10 * 60);
  const [clockRunning, setClockRunning] = useState(false);
  const [humanColor, setHumanColor] = useState<Color>("w");
  const [difficulty, setDifficulty] = useState<"easy" | "medium" | "hard" | "master">("hard");
  const [gameStarted, setGameStarted] = useState(false);
  const [flaggedColor, setFlaggedColor] = useState<Color | null>(null);
  const engineDepth = difficulty === "easy" ? 8 : difficulty === "medium" ? 12 : difficulty === "hard" ? 16 : 18;

  const game = gameRef.current;
  const isOver = game.isGameOver() || flaggedColor !== null;
  const humanTurn = game.turn() === humanColor;
  const legalTargets = useMemo(() => {
    if (!selected || !humanTurn || thinking || isOver) return new Set<string>();
    return new Set(game.moves({ square: selected, verbose: true }).map((m) => m.to));
  }, [selected, revision, humanTurn, thinking, isOver]);

  const refresh = useCallback(() => setRevision((v) => v + 1), []);

  useEffect(() => {
    let alive = true;
    initCore()
      .then(() => {
        if (!alive) return;
        rustReadyRef.current = true;
        setRustReady(true);
        setMessage("Rules core online. The board is ready.");
      })
      .catch((error) => {
        console.error("Rust core failed to load:", error);
        if (alive) setMessage("Rust rules core failed to load. Check the build setup.");
      });

    const worker = new Worker("/engine/stockfish-19-lite-single.js");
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
        const scoreMatch = line.match(/\bscore cp (-?\d+)/);
        if (scoreMatch && alive) {
          const pawns = (Number(scoreMatch[1]) / 100).toFixed(1);
          setEvaluation(pawns.startsWith("-") ? pawns : `+${pawns}`);
        }
        const best = line.match(/^bestmove\s+(\S+)/);
        if (best && best[1] !== "(none)" && alive) {
          const current = gameRef.current;
          const uci = best[1];
          if (rustReadyRef.current && is_legal(current.fen(), uci)) {
            try {
              const played = current.move({
                from: uci.slice(0, 2),
                to: uci.slice(2, 4),
                ...(uci.length > 4 ? { promotion: uci[4] as PromotionChoice } : {})
              });
              if (played) {
                setLastMove({ from: played.from, to: played.to });
                setMoveLog((log) => [...log, played.san]);
                setMessage(current.isCheckmate() ? "Checkmate. The position is decided." : current.isCheck() ? "Check. Stay precise." : "Fennec has moved. Your turn.");
                refresh();
              }
            } catch (error) {
              console.error("Engine returned an invalid move:", error);
              setMessage("The engine move could not be applied. Start a new game.");
            }
          } else {
            setMessage("The rules core rejected the engine move. Start a new game.");
          }
          aiBusyRef.current = false;
          setThinking(false);
          setClockRunning(!current.isGameOver());
        }
      }
    };
    worker.onerror = (event) => {
      console.error("Stockfish worker error:", event);
      if (alive) setEngineState("error");
    };
    worker.postMessage("uci");

    return () => {
      alive = false;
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
        setFlaggedColor(side);
        setClockRunning(false);
        workerRef.current?.postMessage("stop");
        aiBusyRef.current = false;
        setThinking(false);
        setMessage(side === humanColor ? "Your time expired. Fennec wins." : "Fennec ran out of time. You win.");
      } else if (side === "w") {
        setWhiteTime(remaining - 1);
      } else {
        setBlackTime(remaining - 1);
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [clockRunning, revision, isOver, flaggedColor, whiteTime, blackTime, humanColor]);

  const askEngine = useCallback(() => {
    const worker = workerRef.current;
    const current = gameRef.current;
    if (!worker || !engineReadyRef.current || !rustReadyRef.current || current.isGameOver()) {
      setMessage("AI is not ready yet. Wait for both engines to come online.");
      return;
    }
    aiBusyRef.current = true;
    setThinking(true);
    setClockRunning(true);
    setMessage("Fennec is calculating. Don't rush your next idea.");
    setDepth(0);
    setEvaluation("—");
    worker.postMessage(`position fen ${current.fen()}`);
    worker.postMessage(`go depth ${engineDepth}`);
  }, [engineDepth]);

  const applyHumanMove = useCallback((from: Square, to: Square, promote?: PromotionChoice) => {
    const current = gameRef.current;
    if (!rustReadyRef.current) {
      setMessage("The Rust rules core is still loading.");
      return;
    }
    const moveList = legal_moves(current.fen()).split(" ");
    const candidate = `${from}${to}${promote ?? ""}`;
    const matching = moveList.filter((uci) => uci.startsWith(`${from}${to}`));
    const chosen = promote ? candidate : matching.length > 1 ? `${from}${to}q` : matching[0];
    if (!chosen || !is_legal(current.fen(), chosen)) {
      setMessage("That move is not legal. Look for the position, not the trick.");
      setSelected(null);
      return;
    }
    const played = current.move({
      from,
      to,
      ...(chosen.length === 5 ? { promotion: chosen[4] as PromotionChoice } : {})
    });
    if (!played) return;
    setLastMove({ from: played.from, to: played.to });
    setMoveLog((log) => [...log, played.san]);
    setSelected(null);
    setPromotion(null);
    refresh();
    setClockRunning(!current.isGameOver());
    if (current.isCheckmate()) {
      setMessage("Checkmate. You found the finish.");
    } else if (current.isDraw()) {
      setMessage("Draw. A balanced result is still a result.");
    } else {
      setMessage(current.isCheck() ? "Check. Fennec has to respond." : "Move recorded. Fennec is calculating.");
      window.setTimeout(askEngine, 80);
    }
  }, [askEngine, refresh]);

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
    if (piece?.color === "w") {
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
    setMessage("Last turn taken back. Think through the position again.");
    setClockRunning(false);
    refresh();
  };

  const startGame = () => {
    workerRef.current?.postMessage("stop");
    aiBusyRef.current = false;
    setThinking(false);
    gameRef.current = new Chess();
    setMoveLog([]);
    setLastMove(null);
    setSelected(null);
    setPromotion(null);
    setWhiteTime(600);
    setBlackTime(600);
    setFlaggedColor(null);
    setDepth(0);
    setEvaluation("—");
    setMessage(humanColor === "w" ? "Fresh board. White moves first." : "Fennec opens as White. Prepare your response.");
    setClockRunning(false);
    setGameStarted(true);
    refresh();
    if (humanColor === "b") window.setTimeout(askEngine, 120);
  };

  const newGame = () => {
    workerRef.current?.postMessage("stop");
    aiBusyRef.current = false;
    setThinking(false);
    gameRef.current = new Chess();
    setMoveLog([]);
    setLastMove(null);
    setSelected(null);
    setPromotion(null);
    setWhiteTime(600);
    setBlackTime(600);
    setFlaggedColor(null);
    setDepth(0);
    setEvaluation("—");
    setMessage("Fresh board. Build your position before attacking.");
    setClockRunning(false);
    refresh();
  };

  const status = flaggedColor
    ? (flaggedColor === humanColor ? "AI wins on time" : "You win on time")
    : isOver
    ? game.isCheckmate() ? (humanTurn ? "AI wins" : "You win") : "Draw"
    : thinking ? "AI thinking" : humanTurn ? "Your move" : "AI to move";

  const squares = Array.from({ length: 64 }, (_, index) => {
    const displayRow = Math.floor(index / 8);
    const displayCol = index % 8;
    const row = humanColor === "b" ? 7 - displayRow : displayRow;
    const col = humanColor === "b" ? 7 - displayCol : displayCol;
    const square = `${FILES[col]}${8 - row}` as Square;
    const piece = game.get(square);
    const isLight = (row + col) % 2 === 1;
    const isSelected = selected === square;
    const isLast = lastMove?.from === square || lastMove?.to === square;
    const isTarget = legalTargets.has(square);
    return (
      <button
        className={`square ${isLight ? "light" : "dark"} ${isSelected ? "selected" : ""} ${isLast ? "last" : ""} ${isTarget ? "target" : ""}`}
        key={square}
        onClick={() => onSquareClick(square)}
        aria-label={`${square}${piece ? ` ${piece.color === "w" ? "white" : "black"} ${piece.type}` : ""}`}
        disabled={!humanTurn || thinking || isOver}
      >
        {displayCol === 0 && <span className="rank-label">{humanColor === "b" ? row + 1 : 8 - row}</span>}
        {displayRow === 7 && <span className="file-label">{FILES[col]}</span>}
        {piece && <span className={`piece ${piece.color === "w" ? "white-piece" : "black-piece"}`}>{PIECES[piece.color][piece.type]}</span>}
        {isTarget && !piece && <span className="move-dot" />}
        {isTarget && piece && <span className="capture-ring" />}
      </button>
    );
  });

  if (!gameStarted) {
    return (
      <main className="app-shell setup-shell">
        <header className="topbar">
          <a className="brand" href="/" aria-label="Fennec Gambit home"><span className="brand-mark">♞</span><span><strong>FENNEC</strong><small>GAMBIT</small></span></a>
          <div className="engine-status"><span className={`status-dot ${engineState === "ready" && rustReady ? "online" : ""}`} />{engineState === "ready" && rustReady ? "AI SYSTEM ONLINE" : engineState === "error" ? "ENGINE ERROR" : "INITIALIZING ENGINES"}</div>
        </header>
        <section className="setup-panel">
          <div className="eyebrow"><span /> HUMAN VS MACHINE</div>
          <h1>Choose your<br /><em>battle setup.</em></h1>
          <p>One board. One opponent. Set your side and difficulty.</p>
          <div className="setup-card"><div className="card-heading">CHOOSE YOUR SIDE</div><div className="setup-options">
            <button className={`setup-choice ${humanColor === "w" ? "active" : ""}`} onClick={() => setHumanColor("w")}><span>♔</span><strong>White</strong><small>You move first</small></button>
            <button className={`setup-choice ${humanColor === "b" ? "active" : ""}`} onClick={() => setHumanColor("b")}><span>♚</span><strong>Black</strong><small>AI opens first</small></button>
          </div></div>
          <div className="setup-card"><div className="card-heading">AI DIFFICULTY</div><div className="setup-options difficulty-options">
            {(["easy", "medium", "hard", "master"] as const).map((level) => <button key={level} className={`setup-choice ${difficulty === level ? "active" : ""}`} onClick={() => setDifficulty(level)}><strong>{level[0].toUpperCase() + level.slice(1)}</strong><small>{({easy:"Depth 8",medium:"Depth 12",hard:"Depth 16",master:"Depth 18"})[level]}</small></button>)}
          </div></div>
          <button className="primary-button start-button" disabled={engineState !== "ready" || !rustReady} onClick={startGame}>{engineState === "ready" && rustReady ? "START GAME ↗" : "LOADING CHESS ENGINES…"}</button>
          <p className="setup-footnote">Stockfish 19 Lite · Rust legal-move verification</p>
        </section>
      </main>
    );
  }

  return (
    <main className="app-shell">
      <header className="topbar">
        <a className="brand" href="/" aria-label="Fennec Gambit home">
          <span className="brand-mark">♞</span>
          <span><strong>FENNEC</strong><small>GAMBIT</small></span>
        </a>
        <div className="engine-status">
          <span className={`status-dot ${engineState === "ready" && rustReady ? "online" : ""}`} />
          <span>{engineState === "ready" && rustReady ? "AI SYSTEM ONLINE" : engineState === "error" ? "ENGINE ERROR" : "INITIALIZING ENGINES"}</span>
        </div>
      </header>

      <section className="hero">
        <div className="eyebrow"><span /> HUMAN VS MACHINE</div>
        <h1>Think sharp.<br /><em>Move smarter.</em></h1>
        <p>One board. One opponent. Every move matters.</p>
      </section>

      <section className="battle-layout">
        <div className="board-column">
          <div className="player-strip opponent">
            <div className="avatar fox-avatar">🦊</div>
            <div className="player-meta"><strong>FENNEC AI</strong><span>Stockfish 19 · {humanColor === "w" ? "Black pieces" : "White pieces"}</span></div>
            <div className="clock">{formatClock(blackTime)}</div>
          </div>

          <div className="board-frame">
            <div className="board">{squares}</div>
          </div>

          <div className="player-strip human">
            <div className="avatar human-avatar">YOU</div>
            <div className="player-meta"><strong>PLAYER</strong><span>{humanColor === "w" ? "White pieces" : "Black pieces"} · {humanTurn ? "Your turn" : "Hold your position"}</span></div>
            <div className="clock">{formatClock(whiteTime)}</div>
          </div>

          {promotion && (
            <div className="promotion-panel">
              <span>Choose promotion</span>
              {(["q", "r", "b", "n"] as PromotionChoice[]).map((choice) => (
                <button key={choice} onClick={() => applyHumanMove(promotion.from, promotion.to, choice)}>
                  {PIECES.w[choice]}
                </button>
              ))}
            </div>
          )}
        </div>

        <aside className="side-panel">
          <div className="panel-card battle-card">
            <div className="card-heading"><span className="live-pip" /> LIVE MATCH <span>{difficulty.toUpperCase()}</span></div>
            <div className="match-status">{status}</div>
            <p className="mindset-line">{message}</p>
            <div className="stats-row">
              <div><small>SEARCH DEPTH</small><strong>{depth || "—"}</strong></div>
              <div><small>AI EVAL</small><strong>{evaluation}</strong></div>
            </div>
            <div className="engine-meter"><span style={{ width: `${Math.min(100, Math.max(0, 50 + Number(evaluation === "—" ? 0 : evaluation) * 4))}%` }} /></div>
            <div className="engine-caption">Evaluation is from the engine's current search.</div>
          </div>

          <div className="panel-card moves-card">
            <div className="card-heading">MOVE HISTORY <span>{moveLog.length} PLIES</span></div>
            <div className="move-list">
              {moveLog.length === 0 ? <div className="empty-moves">Your first move sets the tone.</div> :
                Array.from({ length: Math.ceil(moveLog.length / 2) }, (_, i) => (
                  <div className="move-row" key={i}>
                    <span>{String(i + 1).padStart(2, "0")}</span>
                    <strong>{moveLog[i * 2]}</strong>
                    <strong>{moveLog[i * 2 + 1] ?? "…"}</strong>
                  </div>
                ))}
            </div>
          </div>

          <div className="controls">
            <button className="secondary-button" onClick={undoTurn} disabled={thinking || moveLog.length === 0}>↶ UNDO TURN</button>
            <button className="primary-button" onClick={newGame}>NEW GAME <span>↗</span></button>
            <button className="secondary-button" onClick={() => { newGame(); setGameStarted(false); }}>SETUP</button>
          </div>

          <div className="mindset-note">
            <span className="note-icon">✦</span>
            <div><strong>THE FENNEC MINDSET</strong><p>Don't chase the trap. Verify the position. Calm decisions beat rushed reactions.</p></div>
          </div>
        </aside>
      </section>

      <footer className="footer">
        <span>FENNEC GAMBIT</span>
        <span>PLAY THE POSITION. NOT THE EMOTION.</span>
      </footer>
    </main>
  );
}