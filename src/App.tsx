import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Chess, type Square, type PieceSymbol, type Color } from "chess.js";
import initCore, { legal_moves, is_legal } from "./wasm/fennec_core.js";
import { requestExternalMove, type DifficultyLevel, type OpponentProvider } from "./ai/externalAi";

type EngineState = "loading" | "ready" | "error";
type PromotionChoice = "q" | "r" | "b" | "n";
type LastMove = { from: string; to: string };

const PROVIDER_STORAGE_KEY = "fennec_ai_provider";
const GEMINI_STORAGE_KEY = "fennec_gemini_api_key";
const OPENAI_STORAGE_KEY = "fennec_openai_api_key";

function readStoredValue(key: string, fallback = ""): string {
  try {
    return window.localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}

function writeStoredValue(key: string, value: string): void {
  try {
    if (value) {
      window.localStorage.setItem(key, value);
    } else {
      window.localStorage.removeItem(key);
    }
  } catch {
    // Ignore storage errors in restricted contexts.
  }
}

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
  const aiAbortRef = useRef<AbortController | null>(null);
  const fallbackReasonRef = useRef<string | null>(null);
  const flaggedRef = useRef<Color | null>(null);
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
  const [difficulty, setDifficulty] = useState<DifficultyLevel>("hard");
  const [provider, setProvider] = useState<OpponentProvider>(() => {
    const saved = readStoredValue(PROVIDER_STORAGE_KEY, "stockfish");
    return saved === "gemini" || saved === "openai" ? saved : "stockfish";
  });
  const [geminiKey, setGeminiKey] = useState(() => readStoredValue(GEMINI_STORAGE_KEY, import.meta.env.VITE_GEMINI_API_KEY ?? ""));
  const [openaiKey, setOpenaiKey] = useState(() => readStoredValue(OPENAI_STORAGE_KEY, import.meta.env.VITE_OPENAI_API_KEY ?? ""));
  const [gameStarted, setGameStarted] = useState(false);
  const [flaggedColor, setFlaggedColor] = useState<Color | null>(null);
  const providerRef = useRef<OpponentProvider>(provider);
  providerRef.current = provider;
  const activeApiKey = provider === "gemini" ? geminiKey : provider === "openai" ? openaiKey : "";
  const opponentName = provider === "gemini" ? "GEMINI AI" : provider === "openai" ? "OPENAI AI" : "FENNEC AI";
  const opponentSubtitle = provider === "gemini" ? "Gemini 2.5 Flash" : provider === "openai" ? "GPT-4o mini" : "Stockfish 19";
  const engineDepth = difficulty === "easy" ? 8 : difficulty === "medium" ? 12 : difficulty === "hard" ? 16 : 18;

  const game = gameRef.current;
  const isOver = game.isGameOver() || flaggedColor !== null;
  const humanTurn = game.turn() === humanColor;
  const legalTargets = useMemo(() => {
    if (!selected || !humanTurn || thinking || isOver) return new Set<string>();
    return new Set(game.moves({ square: selected, verbose: true }).map((m) => m.to));
  }, [selected, revision, humanTurn, thinking, isOver]);

  const refresh = useCallback(() => setRevision((v) => v + 1), []);

  const applyAiUciMove = useCallback((uci: string, customNote?: string) => {
    const current = gameRef.current;
    const activeProvider = providerRef.current;
    const fallbackNote = fallbackReasonRef.current;
    fallbackReasonRef.current = null;
    const label = activeProvider === "gemini" ? "Gemini" : activeProvider === "openai" ? "OpenAI" : "Fennec";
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
          setMessage(
            current.isCheckmate()
              ? "Checkmate. The position is decided."
              : current.isCheck()
              ? "Check. Stay precise."
              : customNote || (fallbackNote ? `Fennec fallback played ${played.san} (${fallbackNote}). Your turn.` : `${label} played ${played.san}. Your turn.`)
          );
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
  }, [refresh]);

  const applyAiUciMoveRef = useRef(applyAiUciMove);
  applyAiUciMoveRef.current = applyAiUciMove;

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
        const scoreMatch = line.match(/\bscore cp (-?\d+)/);
        if (scoreMatch && alive) {
          const pawns = (Number(scoreMatch[1]) / 100).toFixed(1);
          setEvaluation(pawns.startsWith("-") ? pawns : `+${pawns}`);
        }
        const best = line.match(/^bestmove\s+(\S+)/);
        if (best && best[1] !== "(none)" && alive && !flaggedRef.current) {
          applyAiUciMoveRef.current(best[1]);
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
        setMessage(side === humanColor ? "Your time expired. AI wins." : "AI ran out of time. You win.");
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
    fallbackReasonRef.current = null;
    if (!rustReadyRef.current || current.isGameOver()) {
      setMessage("Rules core is not ready yet.");
      return;
    }

    if (provider !== "stockfish") {
      aiAbortRef.current?.abort();
      const controller = new AbortController();
      aiAbortRef.current = controller;
      aiBusyRef.current = true;
      setThinking(true);
      setClockRunning(true);
      setDepth(0);
      setEvaluation("API");
      const label = provider === "gemini" ? "Gemini" : "OpenAI";
      setMessage(`${label} is analyzing the position...`);
      const legal = legal_moves(current.fen()).split(" ").filter(Boolean);

      requestExternalMove({
        provider,
        apiKey: activeApiKey,
        fen: current.fen(),
        history: current.history(),
        legalMoves: legal,
        difficulty,
        signal: controller.signal
      })
        .then((result) => {
          if (controller.signal.aborted || flaggedRef.current) return;
          applyAiUciMoveRef.current(result.uci, result.note ? `${label}: ${result.note}` : undefined);
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted || flaggedRef.current) return;
          const errMsg = error instanceof Error ? error.message : `${label} request failed.`;
          console.warn(`${label} move failed:`, error);
          if (worker && engineReadyRef.current) {
            fallbackReasonRef.current = errMsg;
            setMessage(`${errMsg} Falling back to Stockfish.`);
            setEvaluation("—");
            worker.postMessage(`position fen ${current.fen()}`);
            worker.postMessage(`go depth ${engineDepth}`);
          } else {
            aiBusyRef.current = false;
            setThinking(false);
            setMessage(errMsg);
          }
        });
      return;
    }

    if (!worker || !engineReadyRef.current) {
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
  }, [activeApiKey, difficulty, engineDepth, provider]);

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
    setMessage("Last turn taken back. Think through the position again.");
    setClockRunning(true);
    refresh();
    if (game.turn() !== humanColor) window.setTimeout(askEngine, 100);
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
    setDepth(0);
    setEvaluation("—");
    const opener = provider === "gemini" ? "Gemini" : provider === "openai" ? "OpenAI" : "Fennec";
    setMessage(humanColor === "w" ? "Fresh board. White moves first." : `${opener} opens as White. Prepare your response.`);
    setClockRunning(true);
    setGameStarted(true);
    refresh();
    if (humanColor === "b") window.setTimeout(askEngine, 120);
  };

  const newGame = () => startGame();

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

  const missingExternalKey = provider !== "stockfish" && !activeApiKey.trim();
  const enginesOnline = rustReady && (provider !== "stockfish" || engineState === "ready");
  const statusBannerText = !rustReady || (provider === "stockfish" && engineState === "loading")
    ? "INITIALIZING ENGINES"
    : provider === "stockfish" && engineState === "error"
    ? "ENGINE ERROR"
    : provider === "gemini"
    ? "GEMINI API + RUST CORE"
    : provider === "openai"
    ? "OPENAI API + RUST CORE"
    : "AI SYSTEM ONLINE";

  if (!gameStarted) {
    return (
      <main className="app-shell setup-shell">
        <header className="topbar">
          <a className="brand" href={import.meta.env.BASE_URL} aria-label="Fennec Gambit home"><span className="brand-mark">♞</span><span><strong>FENNEC</strong><small>GAMBIT</small></span></a>
          <div className="engine-status"><span className={`status-dot ${enginesOnline ? "online" : ""}`} />{statusBannerText}</div>
        </header>
        <section className="setup-panel">
          <div className="eyebrow"><span /> HUMAN VS MACHINE</div>
          <h1>Choose your<br /><em>battle setup.</em></h1>
          <p>One board. One opponent. Set your side, AI engine, and difficulty.</p>
          <div className="setup-card"><div className="card-heading">CHOOSE YOUR SIDE</div><div className="setup-options">
            <button className={`setup-choice ${humanColor === "w" ? "active" : ""}`} onClick={() => setHumanColor("w")}><span>♔</span><strong>White</strong><small>You move first</small></button>
            <button className={`setup-choice ${humanColor === "b" ? "active" : ""}`} onClick={() => setHumanColor("b")}><span>♚</span><strong>Black</strong><small>AI opens first</small></button>
          </div></div>
          <div className="setup-card">
            <div className="card-heading">AI OPPONENT</div>
            <div className="setup-options opponent-options">
              <button className={`setup-choice ${provider === "stockfish" ? "active" : ""}`} onClick={() => { setProvider("stockfish"); writeStoredValue(PROVIDER_STORAGE_KEY, "stockfish"); }}>
                <strong>Fennec</strong><small>Stockfish 19</small>
              </button>
              <button className={`setup-choice ${provider === "gemini" ? "active" : ""}`} onClick={() => { setProvider("gemini"); writeStoredValue(PROVIDER_STORAGE_KEY, "gemini"); }}>
                <strong>Gemini AI</strong><small>gemini-2.5-flash</small>
              </button>
              <button className={`setup-choice ${provider === "openai" ? "active" : ""}`} onClick={() => { setProvider("openai"); writeStoredValue(PROVIDER_STORAGE_KEY, "openai"); }}>
                <strong>OpenAI</strong><small>gpt-4o-mini</small>
              </button>
            </div>
            {provider !== "stockfish" && (
              <div className="api-key-box">
                <label htmlFor="ai-api-key">{provider === "gemini" ? "GEMINI API KEY" : "OPENAI API KEY"}</label>
                <div className="api-key-row">
                  <input
                    id="ai-api-key"
                    type="password"
                    autoComplete="off"
                    placeholder={provider === "gemini" ? "Paste Google AI Studio key..." : "Paste OpenAI sk-... key..."}
                    value={provider === "gemini" ? geminiKey : openaiKey}
                    onChange={(event) => {
                      const next = event.target.value;
                      if (provider === "gemini") {
                        setGeminiKey(next);
                        writeStoredValue(GEMINI_STORAGE_KEY, next);
                      } else {
                        setOpenaiKey(next);
                        writeStoredValue(OPENAI_STORAGE_KEY, next);
                      }
                    }}
                  />
                  {activeApiKey && (
                    <button
                      type="button"
                      className="secondary-button clear-key-btn"
                      onClick={() => {
                        if (provider === "gemini") {
                          setGeminiKey("");
                          writeStoredValue(GEMINI_STORAGE_KEY, "");
                        } else {
                          setOpenaiKey("");
                          writeStoredValue(OPENAI_STORAGE_KEY, "");
                        }
                      }}
                    >
                      CLEAR
                    </button>
                  )}
                </div>
                <small className="api-key-hint">Saved only in your browser localStorage. Calls go directly to the selected provider API.</small>
              </div>
            )}
          </div>
          <div className="setup-card"><div className="card-heading">AI DIFFICULTY</div><div className="setup-options difficulty-options">
            {(["easy", "medium", "hard", "master"] as const).map((level) => <button key={level} className={`setup-choice ${difficulty === level ? "active" : ""}`} onClick={() => setDifficulty(level)}><strong>{level[0].toUpperCase() + level.slice(1)}</strong><small>{({easy:"Depth 8",medium:"Depth 12",hard:"Depth 16",master:"Depth 18"})[level]}</small></button>)}
          </div></div>
          <button className="primary-button start-button" disabled={!enginesOnline || missingExternalKey} onClick={startGame}>
            {!enginesOnline ? "LOADING CHESS ENGINES…" : missingExternalKey ? `ENTER ${provider.toUpperCase()} API KEY TO START` : "START GAME ↗"}
          </button>
          <p className="setup-footnote">Stockfish 19 Lite · Gemini / OpenAI API · Rust legal-move verification</p>
        </section>
      </main>
    );
  }

  return (
    <main className="app-shell">
      <header className="topbar">
        <a className="brand" href={import.meta.env.BASE_URL} aria-label="Fennec Gambit home">
          <span className="brand-mark">♞</span>
          <span><strong>FENNEC</strong><small>GAMBIT</small></span>
        </a>
        <div className="engine-status">
          <span className={`status-dot ${enginesOnline ? "online" : ""}`} />
          <span>{statusBannerText}</span>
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
            <div className="avatar fox-avatar">{provider === "gemini" ? "✦" : provider === "openai" ? "⚡" : "🦊"}</div>
            <div className="player-meta"><strong>{opponentName}</strong><span>{opponentSubtitle} · {humanColor === "w" ? "Black pieces" : "White pieces"}</span></div>
            <div className="clock">{formatClock(humanColor === "w" ? blackTime : whiteTime)}</div>
          </div>

          <div className="board-frame">
            <div className="board">{squares}</div>
          </div>

          <div className="player-strip human">
            <div className="avatar human-avatar">YOU</div>
            <div className="player-meta"><strong>PLAYER</strong><span>{humanColor === "w" ? "White pieces" : "Black pieces"} · {humanTurn ? "Your turn" : "Hold your position"}</span></div>
            <div className="clock">{formatClock(humanColor === "w" ? whiteTime : blackTime)}</div>
          </div>

          {promotion && (
            <div className="promotion-panel">
              <span>Choose promotion</span>
              {(["q", "r", "b", "n"] as PromotionChoice[]).map((choice) => (
                <button key={choice} onClick={() => applyHumanMove(promotion.from, promotion.to, choice)}>
                  {PIECES[humanColor][choice]}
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
              <div><small>SEARCH DEPTH</small><strong>{depth || (provider === "stockfish" ? "—" : "LLM")}</strong></div>
              <div><small>AI EVAL</small><strong>{evaluation}</strong></div>
            </div>
            <div className="engine-meter"><span style={{ width: `${Math.min(100, Math.max(0, 50 + Number(evaluation === "—" || evaluation === "API" ? 0 : evaluation) * 4))}%` }} /></div>
            <div className="engine-caption">{provider === "stockfish" ? "Evaluation is from the engine's current search." : "Moves selected via external AI API and verified by Rust core."}</div>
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
            <button className="secondary-button" onClick={() => { workerRef.current?.postMessage("stop"); aiAbortRef.current?.abort(); aiBusyRef.current = false; setThinking(false); setClockRunning(false); setGameStarted(false); }}>SETUP</button>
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