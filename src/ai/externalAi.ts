export type OpponentProvider = "stockfish" | "gemini" | "openai";
export type DifficultyLevel = "easy" | "medium" | "hard" | "master";

export interface ExternalMoveRequest {
  provider: Exclude<OpponentProvider, "stockfish">;
  apiKey: string;
  fen: string;
  history: string[];
  legalMoves: string[];
  difficulty: DifficultyLevel;
  signal?: AbortSignal;
}

export interface ExternalMoveResult {
  uci: string;
  note: string;
  model: string;
}

const DIFFICULTY_GUIDANCE: Record<DifficultyLevel, string> = {
  easy: "Play like a casual club player (~1100 Elo): solid natural moves, avoid obvious blunders but don't calculate deep engine lines.",
  medium: "Play like an intermediate club player (~1500 Elo): develop pieces, fight for the center, spot basic tactics.",
  hard: "Play like a strong tournament player (~2000 Elo): calculate tactics carefully, maximize piece activity and king safety.",
  master: "Play with maximum grandmaster precision: choose the objectively strongest move in the position."
};

function buildPrompt(req: ExternalMoveRequest): string {
  const sideToMove = req.fen.split(" ")[1] === "w" ? "White" : "Black";
  const recentMoves = req.history.length ? req.history.slice(-16).join(" ") : "(opening position)";
  return [
    `You are playing chess as ${sideToMove}.`,
    DIFFICULTY_GUIDANCE[req.difficulty],
    `Current FEN: ${req.fen}`,
    `Recent moves (SAN): ${recentMoves}`,
    `Legal moves (UCI): ${req.legalMoves.join(" ")}`,
    `Choose exactly ONE move from the Legal moves list above.`,
    `Respond ONLY with valid JSON matching: {"move":"<uci>","note":"<short tactical reason under 14 words>"}.`
  ].join("\n");
}

function extractLegalMove(rawText: string, legalMoves: string[]): { uci: string; note: string } {
  const legalByLower = new Map<string, string>();
  for (const move of legalMoves) {
    legalByLower.set(move.toLowerCase(), move);
  }

  const trimmed = rawText.trim();
  const candidates: string[] = [trimmed];
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) candidates.push(fenced[1].trim());
  const braceMatch = trimmed.match(/\{[\s\S]*\}/);
  if (braceMatch?.[0]) candidates.push(braceMatch[0]);

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as { move?: unknown; uci?: unknown; note?: unknown; reason?: unknown };
      const rawMove = typeof parsed.move === "string" ? parsed.move : typeof parsed.uci === "string" ? parsed.uci : "";
      const matched = legalByLower.get(rawMove.trim().toLowerCase());
      if (matched) {
        const noteText =
          typeof parsed.note === "string"
            ? parsed.note.trim()
            : typeof parsed.reason === "string"
            ? parsed.reason.trim()
            : "";
        return { uci: matched, note: noteText };
      }
    } catch {
      // Fall back to token extraction below.
    }
  }

  const lowered = trimmed.toLowerCase();
  const sortedMoves = [...legalMoves].sort((a, b) => b.length - a.length);
  for (const move of sortedMoves) {
    const escaped = move.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`\\b${escaped}\\b`).test(lowered)) {
      return { uci: move, note: "" };
    }
  }

  throw new Error("External AI did not return a legal UCI move.");
}

async function parseErrorMessage(response: Response): Promise<string> {
  try {
    const data = (await response.json()) as { error?: { message?: string; status?: string; code?: string } };
    if (data?.error?.message) {
      return data.error.message;
    }
  } catch {
    // Ignore JSON parse error on error body.
  }
  return `HTTP ${response.status}`;
}

export async function requestExternalMove(req: ExternalMoveRequest): Promise<ExternalMoveResult> {
  const apiKey = req.apiKey.trim();
  if (!apiKey) {
    throw new Error(`Missing ${req.provider === "gemini" ? "Gemini" : "OpenAI"} API key.`);
  }
  if (!req.legalMoves.length) {
    throw new Error("No legal moves available.");
  }

  const prompt = buildPrompt(req);
  const temperature = req.difficulty === "easy" ? 0.75 : req.difficulty === "medium" ? 0.45 : 0.2;

  if (req.provider === "gemini") {
    const model = "gemini-2.5-flash";
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: req.signal,
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: {
          temperature,
          responseMimeType: "application/json"
        }
      })
    });

    if (!response.ok) {
      const msg = await parseErrorMessage(response);
      throw new Error(`Gemini API (${response.status}): ${msg}`);
    }

    const payload = (await response.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
    };
    const parts = payload.candidates?.[0]?.content?.parts ?? [];
    const text = parts
      .filter((part) => !part.thought && typeof part.text === "string")
      .map((part) => part.text ?? "")
      .join("\n")
      .trim() || parts.map((part) => part.text ?? "").join("\n").trim();

    if (!text) {
      throw new Error("Gemini returned an empty response.");
    }

    const extracted = extractLegalMove(text, req.legalMoves);
    return {
      uci: extracted.uci,
      note: extracted.note,
      model
    };
  }

  const model = "gpt-4o-mini";
  const response = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`
    },
    signal: req.signal,
    body: JSON.stringify({
      model,
      temperature,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: "You are a chess engine that outputs only valid JSON with a legal UCI move." },
        { role: "user", content: prompt }
      ]
    })
  });

  if (!response.ok) {
    const msg = await parseErrorMessage(response);
    throw new Error(`OpenAI API (${response.status}): ${msg}`);
  }

  const payload = (await response.json()) as {
    choices?: Array<{ message?: { content?: string | null } }>;
  };
  const text = payload.choices?.[0]?.message?.content?.trim() ?? "";
  if (!text) {
    throw new Error("OpenAI returned an empty response.");
  }

  const extracted = extractLegalMove(text, req.legalMoves);
  return {
    uci: extracted.uci,
    note: extracted.note,
    model
  };
}
