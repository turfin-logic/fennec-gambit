# Fennec Gambit

A focused **Human vs AI** chess game. No multiplayer, tournaments, social layer, or unrelated modes.

## Stack

- React + TypeScript + Vite for the interface.
- chess.js for the interactive game state and SAN history.
- Rust `chess` crate compiled to WebAssembly for independent legal-move verification.
- Stockfish.js 19 WASM (lite, single-threaded) in a Web Worker for the AI opponent.

The AI never invents moves through an LLM. Stockfish searches the actual position using UCI; Rust independently checks the move against the current FEN before it is applied.

## Requirements

- Node.js 20+
- Rust stable toolchain
- `wasm-pack` (`cargo install wasm-pack`)
- A modern browser with WebAssembly and Web Workers

## Run locally

```bash
npm install
npm run dev
```

The dev script compiles the Rust core to `src/wasm` before starting Vite. The postinstall script copies the Stockfish JS and matching WASM files into `public/engine`.

## Tests and production build

```bash
npm run test:rust
npm run build
npm run preview
```

## Current game contract

- Human plays White; Fennec AI plays Black.
- Legal moves are independently checked by the Rust WASM core.
- Stockfish runs off the UI thread at search depth 18.
- Castling, en passant, promotion, check, checkmate, stalemate and draw handling are delegated to the chess rules libraries.
- Promotion UI currently offers queen, rook, bishop and knight.
- Undo takes back the last complete turn.
- No claim of a guaranteed 100% win rate: chess has no practical guarantee against every possible human position, and device performance affects search time.

## Engine licensing

Stockfish.js is GPL-3.0. Review and satisfy its source-distribution and license obligations before distributing a production build. The Rust chess crate is MIT-licensed. Keep the relevant license notices with any distributed build.

## Design principle

**Play the position, not the emotion.** The interface uses calm, direct feedback: no insults, fake praise, or claims that a position is won before the engine proves it.

## Match setup

- Choose White or Black before starting; the board flips automatically for Black.
- Choose Easy (depth 8), Medium (depth 12), Hard (depth 16), or Master (depth 18).
- The AI uses the bundled Stockfish 19 Lite WASM worker. Rust/WASM validates legal UCI moves.
- The 10-minute clock is side-aware and ends the match on timeout.
