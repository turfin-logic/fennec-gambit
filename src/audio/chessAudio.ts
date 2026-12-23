type SoundKind = "move" | "capture" | "check" | "castle" | "win" | "loss" | "draw";

let audioCtx: AudioContext | null = null;
let muted = false;

function getContext(): AudioContext | null {
  if (muted || typeof window === "undefined") return null;
  const Ctor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  if (!audioCtx) {
    audioCtx = new Ctor();
  }
  if (audioCtx.state === "suspended") {
    void audioCtx.resume();
  }
  return audioCtx;
}

export function setSoundMuted(nextMuted: boolean): void {
  muted = nextMuted;
}

function playTone(
  ctx: AudioContext,
  freq: number,
  startOffset: number,
  duration: number,
  type: OscillatorType,
  gainPeak: number,
  endFreq?: number
): void {
  const now = ctx.currentTime + startOffset;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, now);
  if (endFreq !== undefined) {
    osc.frequency.exponentialRampToValueAtTime(Math.max(20, endFreq), now + duration);
  }
  gain.gain.setValueAtTime(0.0001, now);
  gain.gain.exponentialRampToValueAtTime(gainPeak, now + 0.012);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(now);
  osc.stop(now + duration + 0.02);
}

function playWoodClick(ctx: AudioContext, startOffset: number, pitch = 190, gainPeak = 0.24): void {
  playTone(ctx, pitch, startOffset, 0.065, "triangle", gainPeak, pitch * 0.42);
  playTone(ctx, pitch * 2.3, startOffset, 0.03, "sine", gainPeak * 0.45, pitch * 0.9);
}

export function playChessSound(kind: SoundKind): void {
  try {
    const ctx = getContext();
    if (!ctx) return;

    if (kind === "move") {
      playWoodClick(ctx, 0, 185, 0.22);
    } else if (kind === "capture") {
      playWoodClick(ctx, 0, 250, 0.28);
      playWoodClick(ctx, 0.045, 145, 0.22);
    } else if (kind === "castle") {
      playWoodClick(ctx, 0, 180, 0.2);
      playWoodClick(ctx, 0.07, 210, 0.2);
    } else if (kind === "check") {
      playWoodClick(ctx, 0, 220, 0.25);
      playTone(ctx, 660, 0.02, 0.22, "triangle", 0.16, 440);
    } else if (kind === "win") {
      playTone(ctx, 523.25, 0.0, 0.22, "triangle", 0.18);
      playTone(ctx, 659.25, 0.11, 0.22, "triangle", 0.18);
      playTone(ctx, 783.99, 0.22, 0.24, "triangle", 0.2);
      playTone(ctx, 1046.5, 0.34, 0.55, "sine", 0.22);
    } else if (kind === "loss") {
      playTone(ctx, 392.0, 0.0, 0.22, "triangle", 0.18);
      playTone(ctx, 311.13, 0.16, 0.24, "triangle", 0.18);
      playTone(ctx, 261.63, 0.32, 0.55, "sawtooth", 0.12, 196.0);
    } else if (kind === "draw") {
      playTone(ctx, 440, 0.0, 0.18, "triangle", 0.14);
      playTone(ctx, 440, 0.18, 0.28, "triangle", 0.14);
    }
  } catch {
    // Ignore Web Audio autoplay/device restrictions.
  }
}
