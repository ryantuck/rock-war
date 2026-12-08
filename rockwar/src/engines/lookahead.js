// Lookahead engine: one-ply search over a position evaluator.
//
// For every legal action it clones the state, actually applies the action
// (using the real rules engine, including combat), evaluates the resulting
// position, and subtracts the opponent's best immediate attack threat.
// This fixes greedy's two blind spots: walking into next-turn attacks, and
// not noticing when an action swings obelisk control.

import {
  legalPlacements, legalActions, applyAction, contingents, neighbors,
  other, armyPieceCount, armyStrengthOnBoard, canAddPiece, obeliskBonuses,
  obeliskStatus, obeliskElementBonus, combatRuleOf,
  cellDistance, turnLimits, withinLimits, mechanicOf,
} from '../game.js';
import { obeliskReach } from './obelisk-threat.js';
import { choosePlacement } from './placement.js';

const DEFAULT_WEIGHTS = {
  material: 10,     // per point of deployable strength difference
  pieces: 3,        // per board piece difference
  fighting: 4,      // per point of attack-capable board material (>= minAttackValue)
  territory: 1.5,   // per occupied territory difference
  obeliskHold: 5,   // per point of held bonus — control is an annuity, it
                    // pays bonus actions every turn it's held
  obeliskProgress: 0.5, // per point of adjacency-margin toward each obelisk,
                    // so partial progress (first cell, more value) pays too
  obeliskFoothold: 2,   // having the 2-territory foothold at an obelisk
  obeliskCount: 5,      // quadratic pressure toward the control-all victory
  obeliskFadeAt: 12, // OUR obelisk terms reach full value only while the
                    // enemy has at least this much deployable strength —
                    // bonus-action annuities are worthless against a
                    // nearly-dead opponent (the enemy's terms never fade)
  obeliskLethal: 300, // the enemy can complete an obelisk victory on its next
                    // turn (scaled down when it's a few units short — reachCurve)
  obeliskSetup: 60, // we could complete an obelisk victory on our next turn
  reachCurve: [1, 0.5, 0.25, 0.1], // share of lethal/setup paid at reach
                    // deficit 0, 1, 2, 3 units short (0 beyond) — the early
                    // warning that pushes a threat back before it's lethal
  obeliskBrink: 0,  // flat cost of the enemy sitting one obelisk from victory
                    // (off by default: in sweeps it bought over-defense)
  hunt: 2,          // extra advance pressure per point of material dominance
  huntCap: 4,       // ...capped, so the hunt drive can't dwarf everything
  potential: 2,     // per point of evolve-ready pairs (sum in sideboard)
  threat: 3,        // per point the enemy's best reply attack would win
  myThreat: 6,      // per point our own best attack would win (keep pressure on)
  advance: 1.2,     // pull toward the enemy (avg distance, negated)
  spawnLock: 15,    // penalty for scouts being permanently entombed
  spawnTempo: 6,    // milder penalty when spawning is one unlocking move away
  costPenalty: 0.3, // per action spent (a coordinated attack spends two)
  passMarginActions: 2, // ...but only for a contingent's first this-many
                    // actions each turn; past them an action must genuinely
                    // improve the position. A contingent gets one action per
                    // territory, and a per-action allowance compounds: an
                    // army could slide downhill one tolerable step at a time.
  passMargin: -3,   // act unless clearly harmful — passing doesn't freeze the
                    // game, the opponent moves next, so idling has real cost
  jitter: 0.05,     // random tiebreak
  placement: 'split', // scout placement style: single | split, optionally -stack
};

// Deployable strength: board material plus sideboard scouts (bigger sideboard
// pieces are frozen assets without scouts to evolve from). Permanently
// spawn-locked armies count their sideboard scouts as ZERO — a lone 3 can
// never re-open spawning; moving its only piece just relocates the lock.
function deployable(state, army) {
  const scouts = spawnAccess(state, army) === 2 ? 0 : (state.sideboard[army][1] || 0);
  return armyStrengthOnBoard(state, army) + scouts;
}

function territoryCount(state, army) {
  return state.cells.filter((c) => c.army === army).length;
}

// Attack-capable board material — scouts can't attack, so an army of scouts
// has zero fighting strength no matter its total value.
function fightingStrength(state, army) {
  const minAtk = state.config.minAttackValue ?? 1;
  let s = 0;
  for (const c of state.cells) {
    if (c.army === army) for (const p of c.pieces) if (p >= minAtk) s += p;
  }
  return s;
}

// Graded obelisk score: held control pays as an annuity, and progress toward
// control (adjacent value margin, the 2-territory foothold) pays on the way —
// a one-ply searcher can't chase a reward that only exists at the finish line.
// Returned as { mine, theirs } (both >= 0) so evaluate() can fade only our
// side: the enemy's obelisks stay a full threat however weak its army looks.
function obeliskGradient(state, me, W) {
  const enemy = other(me);
  const topTier = (state.config.obeliskTiers ?? [3, 5, 8, 13])[3] ?? 13;
  let mineS = 0;
  let theirsS = 0;
  let mine = 0;
  let theirs = 0;
  for (const ob of state.config.obelisks ?? []) {
    const st = obeliskStatus(state, ob);
    if (st.controller === me) mine++;
    else if (st.controller === enemy) theirs++;
    mineS += W.obeliskProgress * Math.min(st.score[me], topTier);
    theirsS += W.obeliskProgress * Math.min(st.score[enemy], topTier);
    if (st.count[me] >= 2) mineS += W.obeliskFoothold;
    if (st.count[enemy] >= 2) theirsS += W.obeliskFoothold;
    if (st.controller === me) mineS += W.obeliskHold * st.bonus;
    else if (st.controller === enemy) theirsS += W.obeliskHold * st.bonus;
  }
  // Control-all victory pressure: each additional simultaneous hold matters
  // more than the last (the win itself is handled in evaluate()).
  if (state.config.obeliskVictory !== false) {
    mineS += W.obeliskCount * mine * mine;
    theirsS += W.obeliskCount * theirs * theirs;
  }
  return { mine: mineS, theirs: theirsS };
}

// Does `army` control enough obelisks for the instant win?
function controlsEnough(state, army) {
  if (state.config.obeliskVictory === false) return false;
  const obs = state.config.obelisks ?? [];
  const need = state.config.obeliskVictoryCount ?? obs.length;
  if (obs.length === 0 || need <= 0) return false;
  let held = 0;
  for (const ob of obs) if (obeliskStatus(state, ob).controller === army) held++;
  return held >= need;
}

// Evolve-ready pairs: cells whose two pieces could combine right now (the
// result is in the sideboard). This is how a one-ply evaluator learns that
// spawning next to a scout is a step toward building an attacker.
function evolvePotential(state, army) {
  let s = 0;
  for (const c of state.cells) {
    if (c.army !== army || c.pieces.length !== 2) continue;
    const sum = c.pieces[0] + c.pieces[1];
    if ((state.sideboard[army][sum] || 0) > 0) s += sum;
  }
  return s;
}

function avgDistToEnemy(state, army) {
  const mine = [];
  const theirs = [];
  state.cells.forEach((c, i) => {
    if (c.army === army) mine.push(i);
    else if (c.army === other(army)) theirs.push(i);
  });
  if (!mine.length || !theirs.length) return 0;
  let sum = 0;
  for (const m of mine) {
    let best = Infinity;
    for (const t of theirs) best = Math.min(best, cellDistance(state.config, m, t));
    sum += best;
  }
  return sum / mine.length;
}

// How reachable is spawning? Scouts only stack with 1s and 2s, so:
//   0 — some cell accepts a scout right now
//   1 — one move away: a small piece (<=2) can step to an empty neighbor
//       (landing alone it hosts scouts, and leaving a stack frees a slot),
//       or a (1,1) can evolve into a scout-friendly 2
//   2 — permanently entombed: an army of lone 3s/5s/8s can shuffle forever
//       without ever creating a cell a scout may enter
// Transient fullness costs a move of tempo; permanence kills the sideboard.
function spawnAccess(state, army) {
  if ((state.sideboard[army][1] || 0) === 0) return 0; // nothing to deploy
  let oneMove = false;
  for (let i = 0; i < state.cells.length; i++) {
    const c = state.cells[i];
    if (c.army !== army) continue;
    if (canAddPiece(state.config, c, 1)) return 0;
    if (oneMove) continue;
    if (c.pieces.length === 2 && c.pieces[0] === 1 && c.pieces[1] === 1 &&
        (state.sideboard[army][2] || 0) > 0) {
      oneMove = true;
    } else if (c.pieces.some((p) => p <= 2) &&
               neighbors(state.config, i).some((n) => state.cells[n].army === null)) {
      oneMove = true;
    }
  }
  return oneMove ? 1 : 2;
}

// Best material swing the enemy could get with a single attack right now
// (no-retreat approximation; under margin rules an exact tie is an even
// trade, so only strict up-attacks count as threats).
function maxAttackThreat(state, enemy, W) {
  const { config } = state;
  const rule = combatRuleOf(config);
  const minAtk = config.minAttackValue ?? 1;
  const pool = obeliskBonuses(state, enemy);
  // Earth taxes the enemy's strikes on the defender (extra actions per
  // strike); water halves what a loss costs (fallen pieces return to the
  // sideboard instead of dying).
  const strike = 1 + obeliskElementBonus(state, other(enemy), 'earth');
  const waterScale = obeliskElementBonus(state, other(enemy), 'water') > 0 ? 0.5 : 1;
  let best = 0;
  for (const cont of contingents(state, enemy)) {
    // Next turn's actions: one per territory, plus the fire bonus.
    if (strike > cont.terrs.size + (pool.attack || 0)) continue;
    for (const t of cont.terrs) {
      const cell = state.cells[t];
      if (cell.army !== enemy) continue;
      for (const p of new Set(cell.pieces)) {
        if (p < minAtk) continue;
        for (const n of neighbors(config, t)) {
          const nc = state.cells[n];
          if (!nc.army || nc.army === enemy) continue;
          const defSum = nc.pieces.reduce((s, x) => s + x, 0);
          if (p > defSum) best = Math.max(best, defSum * waterScale);
          else if (p === defSum && rule === 'attacker-survives') {
            best = Math.max(best, defSum * waterScale);
          }
        }
      }
    }
  }
  return best;
}

// Share of the obelisk lethal/setup weight paid at a given reach deficit.
function reach(W, deficit) {
  return W.reachCurve[deficit] ?? 0;
}

function evaluate(state, me, W) {
  const enemy = other(me);
  const myPieces = armyPieceCount(state, me);
  const theirPieces = armyPieceCount(state, enemy);
  if (theirPieces === 0 && myPieces > 0) return 1e6;
  if (myPieces === 0 && theirPieces > 0) return -1e6;
  if (myPieces === 0 && theirPieces === 0) return 0;
  if (controlsEnough(state, me)) return 1e6;
  if (controlsEnough(state, enemy)) return -1e6;
  const myDep = deployable(state, me);
  const enemyDep = deployable(state, enemy);
  let score = 0;
  score += W.material * (myDep - enemyDep);
  score += W.pieces * (myPieces - theirPieces);
  score += W.fighting * (fightingStrength(state, me) - fightingStrength(state, enemy));
  score += W.territory * (territoryCount(state, me) - territoryCount(state, enemy));
  // Our obelisk annuities fade as the enemy fades — against a nearly-dead
  // opponent, holding obelisk bonuses must never outbid finishing the game.
  // The enemy's never fade: a thin army can still win on obelisks.
  const og = obeliskGradient(state, me, W);
  score += Math.min(1, enemyDep / W.obeliskFadeAt) * og.mine - og.theirs;
  // Obelisk victory is a turn away, not an action away: the enemy moves
  // next, and with two obelisks its bonus moves/spawns and abilities can
  // seize a third from a distance. Neither one-ply nor own-turn search sees
  // that, so estimate both armies' next-turn reach directly.
  const er = obeliskReach(state, enemy);
  if (er.held >= er.need - 1) score -= W.obeliskBrink + W.obeliskLethal * reach(W, er.deficit);
  score += W.obeliskSetup * reach(W, obeliskReach(state, me).deficit);
  score += W.potential * (evolvePotential(state, me) - evolvePotential(state, enemy));
  // Hunt drive: material dominance converts into pressure to close distance
  // and finish, so a won game gets won instead of drifting to the turn cap.
  const hunt = W.hunt * Math.min(W.huntCap, Math.max(0, myDep / Math.max(1, enemyDep) - 1));
  score -= (W.advance + hunt) * avgDistToEnemy(state, me);
  const accessMe = spawnAccess(state, me);
  const accessEnemy = spawnAccess(state, enemy);
  if (accessMe === 1) score -= W.spawnTempo;
  else if (accessMe === 2) score -= W.spawnLock;
  if (accessEnemy === 1) score += W.spawnTempo;
  else if (accessEnemy === 2) score += W.spawnLock;
  score -= W.threat * maxAttackThreat(state, enemy, W);
  score += W.myThreat * maxAttackThreat(state, me, W);
  return score;
}

// Pass threshold for the next action of a contingent: lenient for its first
// few actions this turn, a real gain after that.
function passBaseline(state, ctx, W) {
  const margin = (ctx.actionsTaken ?? 0) < W.passMarginActions ? W.passMargin : 0;
  return evaluate(state, ctx.army, W) + margin;
}

// Undo guard. Turns aren't capped at two actions, and a one-ply score can
// rank a step and its reversal both acceptable — the engine then spends its
// actions walking a piece out and back. Track this turn's moves per engine
// and drop candidates that exactly reverse one (same piece value, swapped
// ends). Keyed by game state + turn, so it resets every turn.
function makeUndoGuard() {
  let key = null;
  let moves = [];
  const sync = (state) => {
    if (!key || key.state !== state || key.turn !== state.turn) {
      key = { state, turn: state.turn };
      moves = [];
    }
  };
  return {
    filter(state, acts) {
      sync(state);
      if (!moves.length) return acts;
      const kept = acts.filter((a) => a.type !== 'move' ||
        !moves.some((m) => m.from === a.to && m.to === a.from && m.piece === a.piece));
      return kept;
    },
    record(state, a) {
      sync(state);
      if (a && a.type === 'move') moves.push({ from: a.from, to: a.to, piece: a.piece });
    },
  };
}

// Principled defender policy used both when this engine defends for real and
// for the defenders inside simulations: stand when the attack fails or is an
// exact-tie trade (margin rule), otherwise save what can be saved — under
// 'mutual', leave the smallest piece to take the attacker down; under
// 'devolve' the attacker survives regardless, so material comes first.
function retreatPolicy(state, attackInfo, options) {
  const total = options.reduce((s, o) => s + o.piece, 0);
  if (attackInfo.piece < total) return [];
  const rule = combatRuleOf(state.config);
  if ((rule === 'margin' || rule === 'devolve') && attackInfo.piece === total) return [];
  const sorted = [...options].sort((a, b) => b.piece - a.piece);
  const retreaters = rule === 'mutual' ? sorted.slice(0, -1) : sorted;
  const plan = [];
  for (const opt of retreaters) {
    const dest = opt.dests[0] ?? opt.emptyDests[0];
    if (dest !== undefined) plan.push({ piece: opt.piece, dest });
  }
  return plan;
}

// Full-turn planner: the same evaluator, but instead of scoring single
// actions it beam-searches SEQUENCES of the contingent's remaining actions
// (spawn → evolve → attack-on-the-kicker, swap → strike, ...) and plays the
// first action of the best line. It replans from scratch at every decision
// (receding horizon), so enemy reactions and mid-turn surprises are
// absorbed naturally.
export function makePlannerEngine(opts = {}) {
  // The beam search covers only THIS turn, so the evaluator's own-reach bonus
  // (obeliskSetup) is the planner's only reason to set up an obelisk finish
  // for its NEXT turn — without it, a planner holding two obelisks against a
  // helpless opponent shuffled pieces instead of walking into the win.
  const { depth = 3, beam = 6, expand = 40, ...weightOpts } = opts;
  const W = { ...DEFAULT_WEIGHTS, ...weightOpts };
  const base = makeLookaheadEngine(weightOpts);
  const guard = makeUndoGuard();
  const simStub = { planRetreats: (s, info, options) => retreatPolicy(s, info, options) };
  const simEngines = { A: simStub, B: simStub };

  return {
    ...base,
    name: 'planner',

    chooseAction(state, ctx, acts, rng) {
      const { army, contingent, remainingActions, actionsTaken, typesUsed, bonusPool } = ctx;
      const limits = turnLimits(state);
      const baseline = passBaseline(state, ctx, W);
      acts = guard.filter(state, acts);

      const step = (fromState, terrs, remaining, taken, types, pool, action, spentSoFar, first) => {
        const clone = structuredClone({ ...fromState, log: [], events: null, captureSnapshots: false });
        const res = applyAction(clone, army, action, simEngines, rng);
        const nextTerrs = new Set(terrs);
        if (res.capturedTerritory !== undefined) nextTerrs.add(res.capturedTerritory);
        if (res.captured) for (const c of res.captured) nextTerrs.add(c);
        // An air swap plants our piece in the enemy's old cell — treat it as
        // part of the contingent so follow-up actions can come from there.
        if (action.type === 'ability' && action.element === 'air') nextTerrs.add(action.theirs);
        // Same payment as payForAction: own actions first, then the
        // mechanic's bonus pool; beyond the limits, all from the pool.
        // (A cross-contingent strike is billed whole to this contingent —
        // a conservative approximation.)
        const nextPool = { ...pool };
        const mech = mechanicOf(action);
        const beyond = !withinLimits({ remaining, taken, types }, mech, limits);
        const drawn = beyond ? action.cost : Math.max(0, action.cost - remaining);
        if (drawn > 0) nextPool[mech] = (nextPool[mech] || 0) - drawn;
        const spent = spentSoFar + action.cost;
        return {
          state: clone,
          terrs: nextTerrs,
          remaining: Math.max(0, remaining - (action.cost - drawn)),
          taken: taken + 1,
          types: beyond || types.has(mech) ? types : new Set([...types, mech]),
          pool: nextPool,
          spent,
          first: first ?? action,
          score: evaluate(clone, army, W) - W.costPenalty * spent + rng() * W.jitter,
        };
      };

      let beamStates = acts.map((a) =>
        step(state, contingent.terrs, remainingActions, actionsTaken, typesUsed ?? new Set(), bonusPool, a, 0, null)
      );
      if (beamStates.length === 0) return null;
      beamStates.sort((x, y) => y.score - x.score);
      let best = beamStates[0];
      beamStates = beamStates.slice(0, beam);

      for (let d = 1; d < depth; d++) {
        const next = [];
        for (const b of beamStates) {
          if (b.state.phase !== 'play') continue;
          const contLike = { army, terrs: b.terrs };
          const followups = legalActions(b.state, contLike, { remaining: b.remaining, taken: b.taken, types: b.types }, b.pool);
          for (const a of followups.slice(0, expand)) {
            next.push(step(b.state, b.terrs, b.remaining, b.taken, b.types, b.pool, a, b.spent, b.first));
          }
        }
        if (next.length === 0) break;
        next.sort((x, y) => y.score - x.score);
        if (next[0].score > best.score) best = next[0];
        beamStates = next.slice(0, beam);
      }

      const choice = best.score > baseline ? best.first : null;
      guard.record(state, choice);
      return choice;
    },
  };
}

export function makeLookaheadEngine(opts = {}) {
  const W = { ...DEFAULT_WEIGHTS, ...opts };
  const guard = makeUndoGuard();
  const simStub = { planRetreats: (s, info, options) => retreatPolicy(s, info, options) };
  const simEngines = { A: simStub, B: simStub };

  return {
    name: 'lookahead',

    // Placement style (see placement.js): one central cluster by default.
    placeScout(state, army, rng) {
      return choosePlacement(state, army, rng, W.placement);
    },

    chooseAction(state, ctx, acts, rng) {
      const me = ctx.army;
      const baseline = passBaseline(state, ctx, W);
      let best = null;
      let bestScore = baseline;
      for (const a of guard.filter(state, acts)) {
        const clone = structuredClone({ ...state, log: [], events: null, captureSnapshots: false });
        applyAction(clone, me, a, simEngines, rng);
        const s = evaluate(clone, me, W) - W.costPenalty * a.cost + rng() * W.jitter;
        if (W.debug) console.log('  cand', JSON.stringify(a), '->', s.toFixed(2), '(baseline', baseline.toFixed(2) + ')');
        if (s > bestScore) { bestScore = s; best = a; }
      }
      guard.record(state, best);
      return best;
    },

    planRetreats(state, attackInfo, options, rng) {
      return retreatPolicy(state, attackInfo, options);
    },

    // Group advance overflow: the attacker's leftover piece is ours to place.
    // Try each landing spot and keep the one that leaves our position best.
    planDisplacement(state, info, dests, rng) {
      const me = other(info.army);
      let best = dests[0];
      let bestScore = -Infinity;
      for (const d of dests) {
        const clone = structuredClone({ ...state, log: [], events: null, captureSnapshots: false });
        const cell = clone.cells[d];
        cell.army = info.army;
        cell.pieces.push(info.piece);
        cell.pieces.sort((a, b) => b - a);
        const s = evaluate(clone, me, W) + rng() * W.jitter;
        if (s > bestScore) { bestScore = s; best = d; }
      }
      return best;
    },

    // On the opponent's turn: simulate each available ability and fire the
    // best one if it genuinely improves our position (reactions are free, but
    // the fuel scout isn't — demand a real gain, not jitter).
    chooseReaction(state, army, opts, rng) {
      const baseline = evaluate(state, army, W) + 1;
      let best = null;
      let bestScore = baseline;
      for (const o of opts) {
        const clone = structuredClone({ ...state, log: [], events: null, captureSnapshots: false });
        applyAction(clone, army, o, simEngines, rng);
        const s = evaluate(clone, army, W) + rng() * W.jitter;
        if (s > bestScore) { bestScore = s; best = o; }
      }
      return best;
    },

    // First-turn handicap: act with the contingent(s) holding the most
    // actions (territories), then the strongest.
    chooseContingents(state, conts, limit, rng) {
      return [...conts].sort((a, b) => b.terrs.size - a.terrs.size || b.strength - a.strength).slice(0, limit);
    },
  };
}
