/// <reference types="vite/client" />

declare module "./wasm/fennec_core.js" {
  export default function init(): Promise<unknown>;
  export function legal_moves(fen: string): string;
  export function is_legal(fen: string, uci: string): boolean;
}