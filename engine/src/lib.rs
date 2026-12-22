use chess::{Board, ChessMove, MoveGen};
use std::str::FromStr;
use wasm_bindgen::prelude::*;

fn parse_board(fen: &str) -> Result<Board, JsValue> {
    Board::from_str(fen).map_err(|_| JsValue::from_str("Invalid FEN position"))
}

/// Returns every legal move in UCI notation, separated by spaces.
#[wasm_bindgen]
pub fn legal_moves(fen: &str) -> Result<String, JsValue> {
    let board = parse_board(fen)?;
    let moves = MoveGen::new_legal(&board)
        .map(|chess_move| chess_move.to_string())
        .collect::<Vec<_>>();
    Ok(moves.join(" "))
}

/// Validates an untrusted UCI move against the supplied FEN.
#[wasm_bindgen]
pub fn is_legal(fen: &str, uci: &str) -> bool {
    let Ok(board) = Board::from_str(fen) else {
        return false;
    };
    let Ok(chess_move) = ChessMove::from_str(uci) else {
        return false;
    };
    board.legal(chess_move)
}

#[cfg(test)]
mod tests {
    use super::*;

    const START: &str = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";

    #[test]
    fn starting_position_has_twenty_legal_moves() {
        assert_eq!(legal_moves(START).unwrap().split_whitespace().count(), 20);
    }

    #[test]
    fn rejects_illegal_and_malformed_moves() {
        assert!(!is_legal(START, "e2e5"));
        assert!(!is_legal(START, "not-a-move"));
    }

    #[test]
    fn accepts_normal_uci_move() {
        assert!(is_legal(START, "e2e4"));
    }

    #[test]
    fn validates_castling_when_rights_are_present() {
        let fen = "r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1";
        assert!(is_legal(fen, "e1g1"));
        assert!(is_legal(fen, "e1c1"));
    }

    #[test]
    fn rejects_castling_through_check() {
        let fen = "r3k2r/8/8/8/8/5r2/8/R3K2R w KQkq - 0 1";
        assert!(!is_legal(fen, "e1g1"));
    }
}