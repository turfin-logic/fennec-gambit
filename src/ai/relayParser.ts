import type { Chess, Color } from "chess.js";

export function buildRelayStartPrompt(humanColor: Color, fen: string, legalMoves: string[]): string {
  const aiSide = humanColor === "w" ? "Black" : "White";
  return [
    `Let's play a game of chess. You are playing as ${aiSide}.`,
    `After each move I send you, reply with ONLY your chosen move in SAN or UCI notation (for example: e5, Nf6, O-O, or e7e5) followed by a short 1-line reason.`,
    humanColor === "b"
      ? `You move first! Current FEN: ${fen}\nLegal moves (UCI): ${legalMoves.join(" ")}\nWhat is your opening move?`
      : `I am White and will send my first move next. Ready?`
  ].join("\n");
}

export function buildRelayTurnPrompt(lastSan: string, moveNumber: number, humanColor: Color, fen: string, legalMoves: string[]): string {
  const prefix = humanColor === "w" ? `${moveNumber}. ${lastSan}` : `${moveNumber}... ${lastSan}`;
  return [
    `My move: ${prefix}`,
    `FEN: ${fen}`,
    `Legal moves (UCI): ${legalMoves.join(" ")}`,
    `Reply with your legal move (SAN or UCI) and a short 1-line note.`
  ].join("\n");
}

/**
 * Extracts a legal UCI move from casual ChatGPT/Claude web replies
 * (handles JSON, markdown bold/backticks, SAN like `Nf6` / `O-O`, or UCI like `g8f6`).
 */
export function parseRelayReplyToUci(rawText: string, game: Chess, legalUcis: string[]): string | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  const legalByLower = new Map<string, string>();
  for (const uci of legalUcis) {
    legalByLower.set(uci.toLowerCase(), uci);
  }

  // 1. Try JSON payload if user pasted structured output
  const braceMatch = trimmed.match(/\{[\s\S]*\}/);
  if (braceMatch) {
    try {
      const parsed = JSON.parse(braceMatch[0]) as { move?: unknown; uci?: unknown };
      const candidate = typeof parsed.move === "string" ? parsed.move : typeof parsed.uci === "string" ? parsed.uci : "";
      const direct = legalByLower.get(candidate.trim().toLowerCase());
      if (direct) return direct;
    } catch {
      // Ignore JSON errors.
    }
  }

  // 2. Build SAN -> UCI lookup from current board's legal verbose moves
  const verboseMoves = game.moves({ verbose: true });
  const sanEntries = verboseMoves.map((m) => ({
    san: m.san,
    cleanSan: m.san.replace(/[+#?!]+$/g, ""),
    uci: `${m.from}${m.to}${m.promotion ?? ""}`
  }));

  // Direct exact match against whole trimmed text (SAN or UCI)
  const directUci = legalByLower.get(trimmed.toLowerCase());
  if (directUci) return directUci;

  const strippedWhole = trimmed.replace(/[`*"]/g, "").replace(/^\d+\.{1,3}\s*/, "").trim();
  const exactSan = sanEntries.find(
    (e) => e.san === strippedWhole || e.cleanSan === strippedWhole.replace(/[+#?!]+$/g, "")
  );
  if (exactSan) return exactSan.uci;

  // 3. Scan prioritized inline segments (`code`, **bold**, first line, then full text)
  const segments: string[] = [];
  for (const m of trimmed.matchAll(/`([^`]+)`|\*\*([^*]+)\*\*/g)) {
    segments.push((m[1] || m[2] || "").trim());
  }
  const firstLine = trimmed.split(/\r?\n/)[0]?.trim();
  if (firstLine) segments.push(firstLine);
  segments.push(trimmed);

  const sortedUcis = [...legalUcis].sort((a, b) => b.length - a.length);
  const sortedSans = [...sanEntries].sort((a, b) => b.cleanSan.length - a.cleanSan.length);

  for (const seg of segments) {
    const segLower = seg.toLowerCase();
    for (const uci of sortedUcis) {
      const escaped = uci.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`).test(segLower)) {
        return uci;
      }
    }
    for (const entry of sortedSans) {
      const escapedSan = entry.cleanSan.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      // Case-sensitive for SAN so `b4` pawn doesn't match `B4`, allow trailing +/# punctuation
      if (new RegExp(`(?:^|[\\s(\`*"'.])${escapedSan}[+#?!]*(?:$|[\\s),.\`*"'!?;:])`).test(seg)) {
        return entry.uci;
      }
    }
  }

  return null;
}
