import type { DifficultyLevel } from "../ai/externalAi";

export type FennecMood = "idle" | "smug" | "shocked" | "laughing" | "hyped" | "sweating" | "sleeping";

export interface BotPersona {
  name: string;
  tagline: string;
  avatar: string;
  rating: string;
  label: string;
}

export const BOT_PERSONAS: Record<DifficultyLevel, BotPersona> = {
  easy: {
    name: "Sleepy Pup",
    tagline: "Wait... how does the horsey move again?",
    avatar: "🐶",
    rating: "1300",
    label: "Casual"
  },
  medium: {
    name: "Chaotic Fennec",
    tagline: "I play pure vibes, zero theory.",
    avatar: "🦊",
    rating: "1750",
    label: "Club"
  },
  hard: {
    name: "Salty Coach",
    tagline: "That opening physically hurt my eyes.",
    avatar: "🧐",
    rating: "2200",
    label: "Master"
  },
  master: {
    name: "Final Boss",
    tagline: "I already calculated your next 14 mistakes.",
    avatar: "👑",
    rating: "2600+",
    label: "Grandmaster"
  }
};

export type QuipEvent =
  | "start"
  | "player_capture"
  | "player_check"
  | "player_castle"
  | "player_blunder"
  | "ai_capture"
  | "ai_check"
  | "slow_move"
  | "win"
  | "loss"
  | "draw";

const QUIPS: Record<QuipEvent, Array<{ mood: FennecMood; text: string }>> = {
  start: [
    { mood: "smug", text: "Alright, show me what you've got. No crying if you hang your Queen." },
    { mood: "hyped", text: "New game! Try not to blunder on move 4 this time." },
    { mood: "idle", text: "E4? D4? Or are we freestyling today?" }
  ],
  player_capture: [
    { mood: "hyped", text: "YOINK! Clean capture. Someone's cooking!" },
    { mood: "smug", text: "Free snacks on the board. Respect." },
    { mood: "shocked", text: "Wait, was that actually a good move?!" }
  ],
  player_check: [
    { mood: "hyped", text: "CHECK! Make 'em sweat!" },
    { mood: "smug", text: "Knock knock, your King's in trouble." }
  ],
  player_castle: [
    { mood: "idle", text: "Tucking the King into bed. Smart." },
    { mood: "smug", text: "Bunker mode activated. Respectable." }
  ],
  player_blunder: [
    { mood: "laughing", text: "Bro... you just donated a whole piece for free. Charity?" },
    { mood: "shocked", text: "MY EYES! Did you really just leave that hanging?!" },
    { mood: "laughing", text: "Grandmaster? More like Grand-disaster." }
  ],
  ai_capture: [
    { mood: "laughing", text: "Nom nom. Thanks for the piece, bestie." },
    { mood: "smug", text: "I'll just take that off your hands..." },
    { mood: "sweating", text: "Oof, that's gonna leave a mark." }
  ],
  ai_check: [
    { mood: "smug", text: "CHECK! Nowhere to run." },
    { mood: "laughing", text: "Your King looks a little nervous." }
  ],
  slow_move: [
    { mood: "sleeping", text: "Hello? Earth to Grandmaster? Even Stockfish fell asleep." },
    { mood: "idle", text: "Thinking for 10 seconds just to move a pawn?" }
  ],
  win: [
    { mood: "hyped", text: "CHECKMATE! Absolute cinema. Clip that!" },
    { mood: "shocked", text: "WAIT YOU ACTUALLY WON?! Respect, legend." }
  ],
  loss: [
    { mood: "laughing", text: "Checkmate! Don't worry, even Magnus loses... just not like that." },
    { mood: "smug", text: "GG! Rematch? I promise I'll go easy... maybe." }
  ],
  draw: [
    { mood: "idle", text: "A draw! Nobody wins, nobody cries." },
    { mood: "sweating", text: "Stalemate?! That was way too close." }
  ]
};

export function pickQuip(event: QuipEvent): { mood: FennecMood; text: string } {
  const list = QUIPS[event];
  return list[Math.floor(Math.random() * list.length)];
}
