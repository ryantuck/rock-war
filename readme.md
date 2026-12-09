# Rock War

Something like risk and chess and settlers and warhammer and go.

A two-player territory war on a small grid — 4×4 by default, with several
board layouts to choose from — built as a sandbox for rapid
rules iteration: a pure-JS rules engine, three AI engines that play it, a
CLI simulator for batch-running hundreds of games per rules tweak, and an
animated browser frontend.

## Play / watch

```sh
python3 -m http.server 8000   # from the repo root
# open http://localhost:8000
```

The frontend ([index.html](index.html)) opens in **human vs model** mode:
pick your army and an opponent model (a short summary of each model shows
under the picker) and play against it. The **mode** selector switches to
**model vs model (auto)**, which animates any two engines playing each other
action-by-action. You can also edit the rules config live as JSON and
batch-run hundreds of games in-browser.

```sh
cd rockwar
node src/sim.js --games 500 --a lookahead --b greedy --seed 42
node src/sim.js --games 500 --a lookahead --b greedy --layout 5x5-classic
node src/sim.js --layouts   # list board layouts
```

**Board layouts** bundle a board size, obelisk positions and the rule
variants that suit it: `4x4-partition` (default — every territory touches
exactly one obelisk; five scouts, which may double up), `5x5-classic` (the
earlier 5×5 board), experimental `4x4-diamond`, and `hex13` (13 hexagons,
obelisks on hex corners touching three territories each). Pick one in the
frontend's layout menu or with `--layout`.

## Rules in brief

- **Armies**: 8×1 scouts, 5×2 soldiers, 3×3 chieftains, 2×5 warlords, 1×8
  behemoth — fibonacci counts of fibonacci values, 45 points per side. Five
  scouts each start on the board (snake placement, A B B A A B B A A B; on
  4×4 partition a scout may double up on your own); the rest deploy by
  spawning and evolving.
- **Territories** hold at most 2 pieces, which must be fibonacci-adjacent:
  (1,1) (1,2) (2,3) (3,5) (5,8).
- **Contingents**: contiguous groups of one army's territories act as units.
  Each turn one gets **one action per territory** it holds, of at most
  **two mechanics** (3 territories: spawn, spawn, evolve — but not spawn,
  evolve, attack).
- **Costs**: every spawn, move, evolve, attack and ability costs one
  action; a coordinated attack costs one per striker. A territory evolves
  at most once per turn.
- **Actions**: *spawn* a scout · *move* · *evolve* a pair into its
  fibonacci sum (1+2→3, 2+3→5, 3+5→8) · *attack* an adjacent enemy
  territory (scouts can't attack; attacker must be ≥ the territory's
  total) · *coordinated
  attack*: several pieces strike simultaneously, denying retreats into any
  attacked territory. A pair that breaks a territory together moves in
  together: two 2s land as (2,1), the enemy pushing the spare scout one
  step.
- **Combat**: defenders retreat free into adjacent friendly territories or
  die. Exact-value ties are mutual destruction. A stronger attacker breaking
  a defense worth more than half its value **devolves** into its fibonacci
  constituents (3→2+1, 5→3+2, 8→5+3) as it advances — value conserved,
  concentration the price; weaker defense dies cleanly.
- **Obelisks**: four elemental obelisks on corner intersections (fire→attack,
  earth→evolve, air→move, water→spawn). Occupying ≥2 adjacent territories
  with the greatest adjacent value ≥3 grants bonus actions of that mechanic
  (fibonacci-scaled, usable past both limits) and a once-per-turn
  active ability — castable on either player's turn, fueled by sacrificing
  any one of your pieces, and reaching only the territories next to it.
- **Winning**: eliminate the enemy's board pieces, leave them unable to
  act, or control every obelisk simultaneously. At the turn limit,
  most board strength wins (obelisks break ties).

Full rules, every tunable knob, engine internals, and simulation findings:
[rockwar/README.md](rockwar/README.md).

## Engines

- **random** — uniform legal choices; the baseline.
- **greedy** — one-shot weighted scoring of every legal action.
- **lookahead** — one-ply search: applies each candidate through the real
  rules engine and evaluates the resulting position.

## Older prototypes

`game.py`, `engine.py`, and friends at the repo root are earlier Python
prototypes (`make` to run); the current game lives in `rockwar/`.
