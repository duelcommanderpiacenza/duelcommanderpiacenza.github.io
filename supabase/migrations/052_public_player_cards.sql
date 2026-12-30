-- 052: every linked player's card in one request (Giocatori), instead of one
-- public_player_card() call each. Same rows and same visibility rules: it
-- calls that function for each linked player. Ordered, so an unchanged
-- answer is byte for byte the same (sw.js compares it with its stored copy).

create or replace function public_player_cards()
returns table (
  player_id uuid,
  description text,
  fav_colors text,
  show_avatar boolean,
  has_picture boolean,
  avatar_url text,
  commander_name text,
  card_print uuid,
  instagram text,
  moxfield text,
  archidekt text,
  endstep text
)
language sql stable set search_path = public as $$
  select p.id, c.*
  from players p
  cross join lateral public_player_card(p.id) c
  where p.user_id is not null
  order by p.id;
$$;

grant execute on function public_player_cards() to anon, authenticated;
