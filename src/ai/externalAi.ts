export type EngineMode = "standard" | "key";
export type DifficultyLevel = "easy" | "medium" | "hard" | "master";

export interface ExternalMoveRequest {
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
}

const DIFFICULTY_GUIDANCE: Record<DifficultyLevel, string> = {
  easy: "Play solid, natural club moves (~1300 Elo). Develop pieces, castle early, and never drop pieces for free.",
  medium: "Play strong tactical chess (~1750 Elo). Fight for the center, spot 2-move forks/pins/skewers, and protect weak pawns like f2/f7.",
  hard: "Play like a FIDE Master (~2200 Elo). Calculate forcing lines (checks, captures, threats), punish overextended pawns, and prioritize king safety.",
  master: "Play at Grandmaster strength (~2600+ Elo). Evaluate candidate moves concretely, spot deep tactical refutations, and choose the objectively strongest continuation."
};

const THINKING_BUDGET: Record<DifficultyLevel, number> = {
  easy: 0,
  medium: 512,
  hard: 1536,
  master: 3072
};

function buildPrompt(req: ExternalMoveRequest): string {
  const parts = req.fen.split(" ");
  const sideToMove = parts[1] === "w" ? "White" : "Black";
  const castling = parts[2] || "-";
  const moveNumber = parts[5] || "1";
  const recentMoves = req.history.length ? req.history.slice(-24).join(" ") : "(starting position)";

  return [
    `You are Fennec playing ${sideToMove} on move ${moveNumber}.`,
    DIFFICULTY_GUIDANCE[req.difficulty],
    `FEN: ${req.fen}`,
    `Castling rights: ${castling}`,
    `Game history (SAN): ${recentMoves}`,
    `Legal moves (UCI): ${req.legalMoves.join(" ")}`,
    `Before picking a move: inspect checks, captures, hanging pieces, and immediate mate threats.`,
    `Pick strictly ONE move from Legal moves above.`,
    `Return ONLY JSON: {"move":"<exact uci>","note":"<concise chess explanation, max 12 words>"}`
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

  throw new Error("Invalid move response.");
}

async function parseErrorMessage(response: Response): Promise<string> {
  try {
    const data = (await response.json()) as { error?: { message?: string } | string };
    if (typeof data?.error === "string") return data.error;
    if (data?.error?.message) return data.error.message;
  } catch {
    // Ignore non-JSON error payloads.
  }
  return `HTTP ${response.status}`;
}

async function fetchWithRetry(
  url: string,
  init: RequestInit,
  signal?: AbortSignal,
  retries = 1
): Promise<Response> {
  let attempt = 0;
  while (true) {
    const res = await fetch(url, { ...init, signal });
    if (res.ok || attempt >= retries || ![429, 500, 502, 503, 504].includes(res.status)) {
      return res;
    }
    attempt += 1;
    await new Promise((resolve) => setTimeout(resolve, 700 * attempt));
  }
}

function detectKeyRoute(apiKey: string): "hf" | "openai" | "google" {
  if (apiKey.startsWith("hf_")) return "hf";
  if (apiKey.startsWith("sk-")) return "openai";
  return "google";
}

export async function requestExternalMove(req: ExternalMoveRequest): Promise<ExternalMoveResult> {
  const apiKey = req.apiKey.trim();
  if (!apiKey) {
    throw new Error("Access key is empty.");
  }
  if (!req.legalMoves.length) {
    throw new Error("No legal moves available.");
  }

  const prompt = buildPrompt(req);
  const temperature = req.difficulty === "easy" ? 0.55 : req.difficulty === "medium" ? 0.3 : 0.12;
  const route = detectKeyRoute(apiKey);

  if (route === "google") {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`;
    const response = await fetchWithRetry(
      url,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: {
            temperature,
            maxOutputTokens: 2048,
            responseMimeType: "application/json",
            thinkingConfig: {
              thinkingBudget: THINKING_BUDGET[req.difficulty]
            }
          }
        })
      },
      req.signal,
      1
    );

    if (!response.ok) {
      const msg = await parseErrorMessage(response);
      throw new Error(`Remote error (${response.status}): ${msg}`);
    }

    const payload = (await response.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
    };
    const parts = payload.candidates?.[0]?.content?.parts ?? [];
    const text =
      parts
        .filter((part) => !part.thought && typeof part.text === "string")
        .map((part) => part.text ?? "")
        .join("\n")
        .trim() || parts.map((part) => part.text ?? "").join("\n").trim();

    if (!text) {
      throw new Error("Empty response from remote engine.");
    }

    return extractLegalMove(text, req.legalMoves);
  }

  if (route === "hf") {
    const response = await fetchWithRetry(
      "https://router.huggingface.co/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`
        },
        body: JSON.stringify({
          model: "Qwen/Qwen2.5-72B-Instruct",
          temperature,
          max_tokens: 220,
          messages: [
            {
              role: "system",
              content: "You are a strong chess master. Analyze tactics carefully and reply only with valid JSON containing one legal UCI move."
            },
            { role: "user", content: prompt }
          ]
        })
      },
      req.signal,
      1
    );

    if (!response.ok) {
      const msg = await parseErrorMessage(response);
      throw new Error(`Remote error (${response.status}): ${msg}`);
    }

    const payload = (await response.json()) as {
      choices?: Array<{ message?: { content?: string | null } }>;
    };
    const text = payload.choices?.[0]?.message?.content?.trim() ?? "";
    if (!text) {
      throw new Error("Empty response from remote engine.");
    }

    return extractLegalMove(text, req.legalMoves);
  }

  const model = req.difficulty === "hard" || req.difficulty === "master" ? "gpt-4o" : "gpt-4o-mini";
  const response = await fetchWithRetry(
    "https://api.openai.com/v1/chat/completions",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model,
        temperature,
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content: "You are a strong chess master. Analyze tactics deeply and output only valid JSON with one legal UCI move."
          },
          { role: "user", content: prompt }
        ]
      })
    },
    req.signal,
    0
  );

  if (!response.ok) {
    const msg = await parseErrorMessage(response);
    throw new Error(`Remote error (${response.status}): ${msg}`);
  }

  const payload = (await response.json()) as {
    choices?: Array<{ message?: { content?: string | null } }>;
  };
  const text = payload.choices?.[0]?.message?.content?.trim() ?? "";
  if (!text) {
    throw new Error("Empty response from remote engine.");
  }

  return extractLegalMove(text, req.legalMoves);
}
