-- Rollback of 052. Giocatori goes back to one call per linked player.
drop function if exists public_player_cards();
