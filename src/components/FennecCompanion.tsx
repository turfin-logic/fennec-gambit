import type { FennecMood } from "../data/fennecQuips";

const MOOD_EMOJI: Record<FennecMood, string> = {
  idle: "🦊",
  smug: "😏",
  shocked: "😱",
  laughing: "😂",
  hyped: "🔥",
  sweating: "😅",
  sleeping: "😴"
};

interface FennecCompanionProps {
  mood: FennecMood;
  quip: string;
  botName: string;
  botAvatar: string;
}

export function FennecCompanion({ mood, quip, botName, botAvatar }: FennecCompanionProps) {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: "12px",
        padding: "10px 14px",
        borderRadius: "14px",
        background: "linear-gradient(135deg, rgba(255,146,43,0.14), rgba(255,212,59,0.08))",
        border: "1px solid rgba(255,169,77,0.35)",
        marginBottom: "10px"
      }}
    >
      <div
        style={{
          fontSize: "28px",
          lineHeight: 1,
          width: "44px",
          height: "44px",
          borderRadius: "12px",
          background: "rgba(0,0,0,0.28)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          flexShrink: 0
        }}
        title={botName}
      >
        {mood === "idle" ? botAvatar : MOOD_EMOJI[mood]}
      </div>
      <div style={{ minWidth: 0, flex: 1 }}>
        <div style={{ fontSize: "11px", fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.06em", color: "#FFA94D" }}>
          {botName}
        </div>
        <div style={{ fontSize: "13px", fontWeight: 500, color: "#F8F9FA", lineHeight: 1.35, marginTop: "2px" }}>
          “{quip}”
        </div>
      </div>
    </div>
  );
}
