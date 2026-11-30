// Làng Mèo Pixel — module WS ghép vào server Nhà Làng Mèo (từ server v2, lõi RPG theo game chữ)
// Tài khoản riêng; nhân vật roll tộc (29 tộc, tỉ lệ đều); sức mạnh = TỔNG đồ sở hữu
// như game chữ (BASE 100 HP / 10 ATK / 9 SPD + tổng bậc đồ). Dungeon: vào tháp theo
// độ khó (Dễ x1 / Khó x1.5 / Ác mộng x4 / Địa ngục x8), đánh theo tầng 1-5, sau mỗi
// trận chọn Đi tiếp / Về làng; về làng mới giữ được đồ + vàng nhặt trong chuyến,
// gục giữa đường mất hết loot của chuyến. Dữ liệu: gamedata.json (trích từ game chữ).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const DB_FILE = path.join(__dirname, 'pixel-db.json');
const GD = JSON.parse(fs.readFileSync(path.join(__dirname, 'gamedata.json'), 'utf8'));
const MAP_W = 40, MAP_H = 30;
const SPAWN = { x: 6, y: 15 };
const SHOP = { x: 6, y: 9 };
const GATE = { x: 24, y: 15 };
const MAX_PLAYERS = 30;
const POTION_PRICE = 30, POTION_HEAL = 0.4;
const REROLL_COST = 100;
const DROP_CHANCE = 60; // % rơi đồ sau mỗi trận thắng thường
const BOSS5_NAMES = ['Blueneko', 'Hỗn Nguyên Thần Hổ', 'Loki'];

// ---------- passive tộc (bản rút gọn cho chơi đơn, giữ đúng tinh thần bản gốc) ----------
const PASSIVES = {
  nguoi:    { sell: 25, condHigh: { perHit: 5, heal: 2 }, condLow: { taken: 6 } },
  long:     { rage: true },
  lun:      { bonusHp: 10, dropHeal: 5 },
  elf:      { spd: 1, crit: 5, critBonus: 20, firstHit: 15 },
  goblin:   { gold: 50, sell: -50, firstHit: 10, doubleGold: 15 },
  holy:     { dodge: 8, charm: { start: 5, step: 5, max: 20 } },
  soi:      { perHit: 3, taken: 1 },
  macarong: { perHitHeal: 5, bat: true },
  nhanngu:  { song: true },
  mieu:     { spd: 1, dodge: 5, stealSpd: 20, firstTakenDown: 20 },
  thiansu:  { bossHeal: 20, bossPerHit: 8 },
  acquy:    { perHit: 20, selfCost: 5, bossPerHit: 30, bossSelfCost: 10, gamble: { pct: 5, dmg: 100, cost: 10 } },
  tienco:   { dodge: 15, dodgeHeal: 10, perHit: -10 },
  nguoida:  { taken: 10, takenStack: 1, takenStackMax: 30, spd: -1 },
  khoulau:  { roundBonus: { pct: 25, dmg: 8 } },
  slime:    { taken: 3, regen: 1, revive: { times: 1, frac: 0.5 } },
  xanhan:   { poison: { pct: 50, dmg: 5 } },
  cau:      { taken: 3, condLow: { taken: 8 } },
  gau:      { condHigh: { perHit: 4 }, hibernate: true },
  phuong:   { revive: { times: 2, flat: 50 } },
  linhhon:  { dodge: 10, runKillBonus: 2 },
  thunhan:  { spd: -5, perHit: -10, regen: 20, taken: 5 },
  cu:       { spd: 2, dodge: 5, bossSpd: 3 },
  qua:      { extraDrop: 15 },
  tieutoc:  { luck: 10 },
  chutoc:   { web: { pct: 40, dmgPer: 3, max: 3 } },
  cogioi:   { cycleBonus: { every: 2, dmg: 20 } },
  ho:       { execute: 8, taken: 5 },
  loc:      { regen: 5 }
};
const RACE_BY_ID = Object.fromEntries(GD.races.map(r => [r.id, r]));
const ITEM_BY_ID = Object.fromEntries(GD.items.map(i => [i.id, i]));

// ---------- lưu trữ ----------
let db = { accounts: {} };
try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch (e) { /* mới */ }
let saveTimer = null;
function saveDb() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const tmp = DB_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, DB_FILE);
  }, 300);
}
const hashPass = (pass, salt) => crypto.scryptSync(pass, salt, 32).toString('hex');
let uidSeq = Date.now() % 100000;
const nextUid = () => 'u' + (++uidSeq);

// ---------- nhân vật ----------
function rollRace() { return GD.races[Math.floor(Math.random() * GD.races.length)].id; }
function randomItem(tier) {
  const it = GD.items[Math.floor(Math.random() * GD.items.length)];
  return { uid: nextUid(), id: it.id, tier };
}
function newChar(name) {
  const ch = { name, race: rollRace(), gold: 200, potions: 2, kills: 0,
               items: [], clearF5Hard: false, x: SPAWN.x, y: SPAWN.y };
  const seen = new Set();
  while (ch.items.length < 4) { const it = randomItem(1); if (!seen.has(it.id)) { seen.add(it.id); ch.items.push(it); } }
  return ch;
}
function statsOf(ch) {
  let hp = GD.base.hp, atk = GD.base.atk, spd = GD.base.spd;
  for (const inst of ch.items) {
    const def = ITEM_BY_ID[inst.id]; if (!def) continue;
    const t = def.tiers[String(inst.tier)] || def.tiers['1'];
    hp += t.hp || 0; atk += t.atk || 0; spd += def.spd || 0;
  }
  const P = PASSIVES[ch.race] || {};
  if (P.bonusHp) hp += P.bonusHp;
  if (P.spd) spd += P.spd;
  return { maxHp: hp, atk, spd, P };
}
function itemPayload(inst) {
  const def = ITEM_BY_ID[inst.id]; if (!def) return null;
  const t = def.tiers[String(inst.tier)] || def.tiers['1'];
  const desc = def.desc.replace('{A}', t.a != null ? t.a : '');
  return { uid: inst.uid, id: inst.id, tier: inst.tier, name: def.name, tag: def.tag,
           effect: def.effect, hp: t.hp || 0, atk: t.atk || 0, spd: def.spd || 0, desc };
}
function charPayload(ch) {
  const st = statsOf(ch);
  const race = RACE_BY_ID[ch.race];
  return { name: ch.name, race: ch.race, raceName: race ? race.name : '?', raceEmoji: race ? race.emoji : '',
           raceBonus: race ? race.bonus : '', raceDesc: race ? race.desc : '',
           gold: ch.gold, potions: ch.potions, kills: ch.kills, clearF5Hard: ch.clearF5Hard,
           maxHp: st.maxHp, atk: st.atk, spd: st.spd,
           items: ch.items.map(itemPayload).filter(Boolean) };
}
function sellPrice(ch, tier) {
  let price = GD.npcPrice[tier] || 10;
  const P = PASSIVES[ch.race] || {};
  if (P.sell) price = Math.round(price * (1 + P.sell / 100));
  return Math.max(1, price);
}
function rollDropTier(floor, diff) {
  const band = GD.dropBands[String(floor)] || GD.dropBands['1'];
  let r = Math.random() * 100, acc = 0, tier = 1;
  for (let i = 0; i < band.length; i++) { acc += band[i]; if (r < acc) { tier = i + 1; break; } }
  const cap = GD.diffCap[diff] || 4;
  tier = Math.min(tier, cap);
  if ((diff === 'nightmare' || diff === 'hell') && Math.random() < 0.03) tier = 6;
  return tier;
}

// ---------- http + ws ----------
function createPixelWss() {
const wss = new WebSocketServer({ noServer: true });
const players = new Map();
function send(ws, obj) { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); }
function broadcast(obj, except) { for (const ws of players.keys()) if (ws !== except) send(ws, obj); }
function wsOf(p) { for (const [ws, pl] of players) if (pl === p) return ws; return null; }
function persist(p) { const acc = db.accounts[p.user]; if (acc && acc.char) { acc.char.x = Math.round(p.x); acc.char.y = Math.round(p.y); saveDb(); } }

wss.on('connection', (ws) => {
  let me = null;
  ws.on('message', (raw) => {
    let m; try { m = JSON.parse(raw); } catch (e) { return; }

    if (m.t === 'register' || m.t === 'login') {
      const user = String(m.user || '').toLowerCase().trim();
      const pass = String(m.pass || '');
      if (!/^[a-z0-9_]{3,16}$/.test(user)) return send(ws, { t: 'auth_err', msg: 'Tên đăng nhập 3–16 ký tự: chữ thường, số, dấu _' });
      if (pass.length < 4) return send(ws, { t: 'auth_err', msg: 'Mật khẩu ít nhất 4 ký tự' });
      let acc = db.accounts[user];
      if (m.t === 'register') {
        if (acc) return send(ws, { t: 'auth_err', msg: 'Tên đăng nhập đã có người dùng' });
        const salt = crypto.randomBytes(8).toString('hex');
        acc = db.accounts[user] = { salt, pass: hashPass(pass, salt), char: null };
        saveDb();
      } else if (!acc || acc.pass !== hashPass(pass, acc.salt)) {
        return send(ws, { t: 'auth_err', msg: 'Sai tên đăng nhập hoặc mật khẩu' });
      }
      if (players.size >= MAX_PLAYERS) return send(ws, { t: 'auth_err', msg: 'Làng đã đủ ' + MAX_PLAYERS + ' người, thử lại sau nhé' });
      for (const [ows, p] of players) if (p.user === user) { send(ows, { t: 'kicked', msg: 'Tài khoản đăng nhập ở nơi khác' }); ows.close(); }
      me = { user, ch: acc.char, x: (acc.char && acc.char.x) || SPAWN.x, y: (acc.char && acc.char.y) || SPAWN.y, run: null, battle: null };
      players.set(ws, me);
      send(ws, { t: 'auth_ok', needCreate: !acc.char, you: acc.char ? charPayload(acc.char) : null,
                 map: { w: MAP_W, h: MAP_H, shop: SHOP, gate: GATE, spawn: SPAWN } });
      if (acc.char) broadcast({ t: 'sys', msg: '🌟 ' + acc.char.name + ' (' + (RACE_BY_ID[acc.char.race] || {}).name + ') vừa vào làng' }, ws);
      return;
    }
    if (!me) return;

    if (m.t === 'create') {
      if (me.ch) return;
      const name = String(m.charName || '').trim().slice(0, 14);
      if (name.length < 2) return send(ws, { t: 'auth_err', msg: 'Tên nhân vật ít nhất 2 ký tự' });
      me.ch = newChar(name);
      db.accounts[me.user].char = me.ch; saveDb();
      send(ws, { t: 'created', you: charPayload(me.ch) });
      broadcast({ t: 'sys', msg: '🌟 ' + me.ch.name + ' (' + RACE_BY_ID[me.ch.race].name + ') vừa vào làng' }, ws);
      return;
    }
    if (!me.ch) return;
    const ch = me.ch;

    if (m.t === 'move') {
      if (me.run) return;
      const nx = +m.x, ny = +m.y;
      if (!isFinite(nx) || !isFinite(ny)) return;
      if (Math.hypot(nx - me.x, ny - me.y) > 1.2) return;
      me.x = Math.max(0.5, Math.min(MAP_W - 0.5, nx));
      me.y = Math.max(0.5, Math.min(MAP_H - 0.5, ny));
    }
    else if (m.t === 'chat') {
      const text = String(m.text || '').trim().slice(0, 200);
      if (text) broadcast({ t: 'chat', from: ch.name, text });
    }
    else if (m.t === 'reroll_race') {
      if (me.run) return send(ws, { t: 'sys', msg: 'Đang trong dungeon, về làng mới đổi tộc được' });
      if (ch.gold < REROLL_COST) return send(ws, { t: 'sys', msg: 'Đổi tộc cần ' + REROLL_COST + ' vàng' });
      ch.gold -= REROLL_COST; ch.race = rollRace(); saveDb();
      send(ws, { t: 'you', you: charPayload(ch) });
      send(ws, { t: 'sys', msg: '🎲 Đã đổi sang tộc ' + RACE_BY_ID[ch.race].emoji + ' ' + RACE_BY_ID[ch.race].name });
    }
    else if (m.t === 'sell') {
      if (me.run) return send(ws, { t: 'sys', msg: 'Đang trong dungeon, về làng mới bán được' });
      const idx = ch.items.findIndex(i => i.uid === m.uid);
      if (idx < 0) return;
      const inst = ch.items[idx];
      const price = sellPrice(ch, inst.tier);
      ch.items.splice(idx, 1); ch.gold += price; saveDb();
      send(ws, { t: 'you', you: charPayload(ch) });
      send(ws, { t: 'sys', msg: '💰 Bán ' + (ITEM_BY_ID[inst.id] || {}).name + ' bậc ' + inst.tier + ' được ' + price + ' vàng' });
    }
    else if (m.t === 'buy_potion') {
      if (Math.hypot(me.x - SHOP.x, me.y - SHOP.y) > 2.2) return send(ws, { t: 'sys', msg: 'Tới cửa hàng ở giữa làng mới mua được thuốc' });
      if (ch.gold < POTION_PRICE) return send(ws, { t: 'sys', msg: 'Không đủ vàng (thuốc ' + POTION_PRICE + ' vàng)' });
      ch.gold -= POTION_PRICE; ch.potions += 1; saveDb();
      send(ws, { t: 'you', you: charPayload(ch) });
      send(ws, { t: 'sys', msg: '🧪 Đã mua 1 bình thuốc (' + POTION_PRICE + ' vàng)' });
    }
    else if (m.t === 'enter_run') startRun(me, String(m.diff || 'easy'));
    else if (m.t === 'attack') battleRound(me, 'attack');
    else if (m.t === 'potion') battleRound(me, 'potion');
    else if (m.t === 'continue') nextFight(me);
    else if (m.t === 'home') goHome(me);
  });
  ws.on('close', () => {
    if (!me) return;
    persist(me); players.delete(ws);
    if (me.ch) broadcast({ t: 'sys', msg: '👋 ' + me.ch.name + ' rời làng' });
  });
});

// ---------- dungeon ----------
function genMonster(run) {
  const floor = run.floor, line = GD.monsters[String(floor)];
  const mult = GD.diffMult[run.diff] || 1;
  const kind = run.fight === 3 ? (floor === 5 ? 'boss' : 'miniboss') : (Math.random() < 0.15 ? 'elite' : 'normal');
  let hp, dmg, spd = 10, name;
  const names = GD.monsterNames[String(floor)];
  if (kind === 'boss') {
    name = BOSS5_NAMES[Math.floor(Math.random() * BOSS5_NAMES.length)];
    hp = Math.round(line.boss_hp * 0.5 / 3 * mult); dmg = Math.round(line.boss_dmg * 0.7875 * 0.45 * mult); spd = 18;
  } else if (kind === 'miniboss') {
    name = 'Trùm phụ ' + names[Math.floor(Math.random() * names.length)];
    hp = Math.round(line.boss_hp * 0.68 / 3 * mult); dmg = Math.round(line.boss_dmg * 0.85 * 0.45 * mult); spd = 15;
  } else if (kind === 'elite') {
    name = 'Tinh anh ' + names[Math.floor(Math.random() * names.length)];
    hp = Math.round(line.normal_hp / 3 * 1.9 * mult); dmg = Math.round(line.normal_dmg * 0.45 * 1.45 * mult); spd = 11;
  } else {
    name = names[Math.floor(Math.random() * names.length)];
    hp = Math.round(line.normal_hp / 3 * mult); dmg = Math.round(line.normal_dmg * 0.45 * mult);
  }
  return { name, kind, hp, maxHp: hp, dmg, spd, floor };
}
function battleState(p) {
  const st = statsOf(p.ch), b = p.battle, run = p.run;
  const P = st.P;
  let spd = st.spd + (b.stolenSpd || 0) + (b.song ? b.song.spd : 0);
  if (P.bossSpd && (b.mob.kind === 'boss' || b.mob.kind === 'miniboss')) spd += P.bossSpd;
  return { st, spd };
}
function startRun(p, diff) {
  if (p.run) return;
  if (!GD.diffMult[diff]) diff = 'easy';
  const st = statsOf(p.ch);
  p.run = { diff, floor: 1, fight: 0, lootGold: 0, lootItems: [], hp: st.maxHp, revives: 0, killsBonus: 0 };
  send(wsOf(p), { t: 'run_start', diff, you: charPayload(p.ch) });
  spawnFight(p);
}
function spawnFight(p) {
  const run = p.run, st = statsOf(p.ch), P = st.P;
  const mob = genMonster(run);
  p.battle = { mob, round: 0, firstHit: true, firstTaken: true, rage: 0, rageBuff: 0, charmPct: P.charm ? P.charm.start : 0,
               webs: 0, poisonLayers: 0, poisonRounds: 0, stolenSpd: 0, takenStack: 0,
               song: { atk: 0, spd: 0, taken: 0 }, batUsed: false, awaiting: false };
  const log = [];
  if (P.bossHeal && (mob.kind === 'boss' || mob.kind === 'miniboss')) { run.hp = Math.min(st.maxHp, run.hp + P.bossHeal); log.push('😇 Thiên sứ: hồi ' + P.bossHeal + ' HP đầu trận boss'); }
  send(wsOf(p), { t: 'fight_start', floor: run.floor, fight: run.fight, mob: { name: mob.name, kind: mob.kind, hp: mob.hp, maxHp: mob.maxHp, spd: mob.spd },
                  php: run.hp, maxHp: st.maxHp, lootGold: run.lootGold, lootItems: run.lootItems.map(itemPayload).filter(Boolean), log });
}
function playerHit(p, log) {
  const b = p.battle, run = p.run, { st, spd } = battleState(p), P = st.P;
  const mob = b.mob;
  // quái né theo chênh SPD
  const mobDodge = Math.max(0, Math.min(40, (mob.spd - (b.webs || 0) - spd) * 1));
  if (Math.random() * 100 < mobDodge) { log.push('💨 ' + mob.name + ' né được đòn của bạn'); return false; }
  let dmg = st.atk + run.killsBonus + (b.song ? b.song.atk : 0) + b.rageBuff;
  if (P.perHit) dmg += P.perHit;
  if (b.firstHit && P.firstHit) dmg += P.firstHit;
  if (P.condHigh && run.hp > st.maxHp / 2) dmg += P.condHigh.perHit || 0;
  if (P.execute && mob.hp <= mob.maxHp * 0.4) dmg += P.execute;
  if (P.bossPerHit && (mob.kind === 'boss' || mob.kind === 'miniboss')) dmg += P.bossPerHit;
  if (b.webs) dmg += b.webs * ((P.web || {}).dmgPer || 0);
  if (P.cycleBonus && (b.round + 1) % P.cycleBonus.every === 0) { dmg += P.cycleBonus.dmg; log.push('🤖 Robot hỗ trợ: +' + P.cycleBonus.dmg + ' dame'); }
  let crit = false;
  const critChance = 5 + (P.crit || 0) + (P.luck || 0);
  if (Math.random() * 100 < critChance) { crit = true; dmg = Math.round(dmg * 1.5) + (P.critBonus || 0); }
  if (P.gamble && Math.random() * 100 < P.gamble.pct + (P.luck || 0)) {
    dmg += P.gamble.dmg; run.hp -= P.gamble.cost;
    log.push('🎰 Đánh cược trúng! +' + P.gamble.dmg + ' dame, tự mất ' + P.gamble.cost + ' HP');
  }
  dmg = Math.max(1, Math.round(dmg * (0.85 + Math.random() * 0.3)));
  mob.hp -= dmg;
  log.push((crit ? '💢 CHÍ MẠNG! ' : '⚔️ ') + 'Bạn đánh ' + mob.name + ' mất ' + dmg + ' HP');
  // hiệu ứng theo đòn trúng
  if (P.perHitHeal) { run.hp = Math.min(st.maxHp, run.hp + P.perHitHeal); }
  if (P.condHigh && P.condHigh.heal && run.hp > st.maxHp / 2) run.hp = Math.min(st.maxHp, run.hp + P.condHigh.heal);
  if (P.selfCost) run.hp -= (mob.kind === 'boss' || mob.kind === 'miniboss') && P.bossSelfCost ? P.bossSelfCost : P.selfCost;
  if (P.stealSpd && Math.random() * 100 < P.stealSpd && b.stolenSpd < 5) { b.stolenSpd += 1; log.push('🐱 Cướp 1 SPD của quái!'); }
  if (P.web && Math.random() * 100 < P.web.pct + (P.luck || 0) && b.webs < P.web.max) { b.webs += 1; log.push('🕸️ Giăng tơ! Quái chậm lại, nhận thêm dame'); }
  if (P.poison && Math.random() * 100 < P.poison.pct + (P.luck || 0)) { b.poisonLayers = Math.min(10, b.poisonLayers + 1); b.poisonRounds = 3; log.push('☠️ ' + mob.name + ' trúng độc (' + b.poisonLayers + ' lớp)'); }
  if (P.charm) b.charmPct = Math.min(P.charm.max, b.charmPct + P.charm.step);
  b.firstHit = false;
  return true;
}
function mobHit(p, log) {
  const b = p.battle, run = p.run, { st, spd } = battleState(p), P = st.P;
  const mob = b.mob;
  // quyến rũ: quái mất lượt
  if (P.charm) {
    const maxC = (mob.kind === 'boss' || mob.kind === 'miniboss') ? P.charm.max / 2 : P.charm.max;
    const pct = Math.min(maxC, b.charmPct) + (P.luck || 0);
    if (Math.random() * 100 < pct) { log.push('🦊 ' + mob.name + ' bị quyến rũ, mất lượt!'); return; }
  }
  let dodge = Math.max(0, Math.min(40, (spd - mob.spd) * 1 + (P.dodge || 0)));
  if (Math.random() * 100 < dodge) {
    log.push('💨 Bạn né được đòn!');
    if (P.dodgeHeal) run.hp = Math.min(st.maxHp, run.hp + P.dodgeHeal);
    return;
  }
  let taken = mob.dmg;
  let flat = (P.taken || 0) + (b.song ? b.song.taken : 0) + (b.takenStack || 0);
  if (P.condLow && run.hp <= st.maxHp / 2) flat = Math.max(flat, P.condLow.taken || 0);
  if (b.firstTaken && P.firstTakenDown) { taken -= P.firstTakenDown; }
  if (P.rage && b.rage >= 10) flat += 2;
  taken = Math.max(1, Math.round(taken * (0.85 + Math.random() * 0.3)) - flat);
  run.hp -= taken;
  log.push('💥 ' + mob.name + ' đánh bạn mất ' + taken + ' HP');
  b.firstTaken = false;
  if (P.takenStack) b.takenStack = Math.min(P.takenStackMax || 30, (b.takenStack || 0) + P.takenStack);
  if (P.rage) {
    b.rage = Math.min(30, b.rage + 1);
    if (b.rage >= 30) { b.rage = 0; b.rageBuff += 10; run.hp = Math.min(st.maxHp, run.hp + 50); log.push('🐉 HOÁ RỒNG! Hồi 50 HP, +10 dame mỗi đòn tới hết trận'); }
  }
  // ma cà rồng hoá dơi
  if (P.bat && !b.batUsed && run.hp > 0 && run.hp < st.maxHp * 0.1) {
    b.batUsed = true; run.hp = Math.min(st.maxHp, run.hp + 50);
    log.push('🦇 Hoá dơi! Hồi 50 HP');
  }
}

function battleRound(p, act) {
  const b = p.battle, run = p.run;
  if (!b || b.awaiting) return;
  const st = statsOf(p.ch), P = st.P;
  const log = [];
  b.round += 1;

  if (act === 'potion') {
    if (p.ch.potions <= 0) { send(wsOf(p), { t: 'fight', php: run.hp, mhp: b.mob.hp, log: ['Hết thuốc rồi!'] }); return; }
    p.ch.potions -= 1;
    const heal = Math.round(st.maxHp * POTION_HEAL);
    run.hp = Math.min(st.maxHp, run.hp + heal);
    log.push('🧪 Uống thuốc, hồi ' + heal + ' HP');
    mobHit(p, log);
    return finishRound(p, log);
  }

  // gấu ngủ đông: HP <= 50% thì ngủ hồi 50, không đánh
  const hibernating = P.hibernate && run.hp <= st.maxHp / 2;
  const { spd } = battleState(p);
  const playerFirst = spd >= b.mob.spd;
  if (hibernating) {
    run.hp = Math.min(st.maxHp, run.hp + 50);
    log.push('🐻 Ngủ đông: hồi 50 HP, không tấn công vòng này');
    mobHit(p, log);
  } else if (playerFirst) {
    playerHit(p, log);
    if (b.mob.hp > 0 && run.hp > 0) mobHit(p, log);
  } else {
    mobHit(p, log);
    if (run.hp > 0 && b.mob.hp > 0) playerHit(p, log);
  }
  // độc cuối vòng
  if (b.poisonLayers > 0 && b.mob.hp > 0) {
    const tick = b.poisonLayers * ((P.poison || {}).dmg || 5) * (b.mob.hp < b.mob.maxHp * 0.2 ? 1.4 : 1);
    b.mob.hp -= Math.round(tick);
    log.push('☠️ Độc gây ' + Math.round(tick) + ' dame');
    if (--b.poisonRounds <= 0) b.poisonLayers = 0;
  }
  // hồi phục theo vòng + robot/xương phụ
  if (P.regen && run.hp > 0) run.hp = Math.min(st.maxHp, run.hp + P.regen);
  if (P.song) {
    const songs = [['atk', 3, 'tăng 3 ATK'], ['spd', 1, 'tăng 1 SPD'], ['taken', 1, 'giảm 1 dame nhận vào']];
    const s = songs[Math.floor(Math.random() * songs.length)];
    b.song[s[0]] += s[1];
    log.push('🎵 Nhân ngư ngân ca: cả trận ' + s[2] + ' (cộng dồn)');
  }
  if (P.roundBonus && b.mob.hp > 0 && Math.random() * 100 < P.roundBonus.pct + (P.luck || 0)) {
    b.mob.hp -= P.roundBonus.dmg;
    log.push('💀 Bộ xương phụ đòn: ' + P.roundBonus.dmg + ' dame');
  }
  finishRound(p, log);
}
function finishRound(p, log) {
  const b = p.battle, run = p.run, st = statsOf(p.ch), P = st.P;
  if (b.mob.hp <= 0) return winFight(p, log);
  if (run.hp <= 0) {
    // hồi sinh theo tộc
    if (P.revive && run.revives < P.revive.times) {
      run.revives += 1;
      run.hp = P.revive.flat || Math.round(st.maxHp * (P.revive.frac || 0.5));
      log.push('🔥 HỒI SINH! Bạn đứng dậy với ' + run.hp + ' HP');
      send(wsOf(p), { t: 'fight', php: run.hp, mhp: Math.max(0, b.mob.hp), log });
      return;
    }
    const lostGold = run.lootGold, lostItems = run.lootItems.length;
    p.run = null; p.battle = null;
    send(wsOf(p), { t: 'run_end', result: 'lose', msg: 'Bạn gục ngã ở tầng ' + run.floor + '… mất hết ' + lostGold + ' vàng và ' + lostItems + ' món nhặt trong chuyến này.', you: charPayload(p.ch) });
    saveDb();
    return;
  }
  send(wsOf(p), { t: 'fight', php: run.hp, mhp: Math.max(0, b.mob.hp), log });
}
function winFight(p, log) {
  const b = p.battle, run = p.run, st = statsOf(p.ch), P = st.P;
  const mob = b.mob;
  p.ch.kills += 1;
  if (P.runKillBonus) run.killsBonus += P.runKillBonus;
  let gold = mob.kind === 'miniboss' || mob.kind === 'boss' ? 50 + 20 * run.floor : 15 + 5 * run.floor;
  if (mob.kind === 'boss') gold = 300;
  if (P.gold) gold = Math.round(gold * (1 + P.gold / 100));
  if (P.doubleGold && Math.random() * 100 < P.doubleGold) { gold *= 2; log.push('🪙 Goblin may mắn: vàng trận này x2!'); }
  run.lootGold += gold;
  log.push('🏆 Thắng ' + mob.name + '! +' + gold + ' vàng (loot chuyến: ' + run.lootGold + ')');
  // rơi đồ
  const drops = [];
  const dropRolls = mob.kind === 'boss' ? 2 : 1;
  for (let i = 0; i < dropRolls; i++) {
    if (Math.random() * 100 < DROP_CHANCE || mob.kind === 'boss') {
      const inst = randomItem(rollDropTier(run.floor, run.diff));
      run.lootItems.push(inst); drops.push(inst);
      if (P.dropHeal) { run.hp = Math.min(st.maxHp, run.hp + P.dropHeal); log.push('⛏️ Người lùn: nhận đồ rơi, hồi ' + P.dropHeal + ' HP'); }
      if (P.extraDrop && Math.random() * 100 < P.extraDrop + (P.luck || 0)) {
        const extra = randomItem(rollDropTier(run.floor, run.diff));
        run.lootItems.push(extra); drops.push(extra);
        log.push('🪶 Quạ mắt lấp lánh: thêm 1 món nữa!');
      }
    }
  }
  const restHeal = Math.round(st.maxHp * 0.45);
  if (run.hp < st.maxHp) { run.hp = Math.min(st.maxHp, run.hp + restHeal); log.push('😴 Nghỉ ngắn sau trận: hồi ' + restHeal + ' HP'); }
  for (const d of drops) { const dp = itemPayload(d); log.push('🎁 Rơi: ' + dp.name + ' bậc ' + dp.tier + ' (+' + dp.atk + ' ATK, +' + dp.hp + ' HP)'); }
  b.awaiting = true;
  const isBoss = mob.kind === 'boss';
  send(wsOf(p), { t: 'fight_won', php: run.hp, maxHp: st.maxHp, gold, drops: drops.map(itemPayload).filter(Boolean),
                  lootGold: run.lootGold, lootItems: run.lootItems.map(itemPayload).filter(Boolean),
                  floor: run.floor, fight: run.fight, bossClear: isBoss, log, you: charPayload(p.ch) });
  if (isBoss) {
    if (run.diff === 'hard' || run.diff === 'nightmare' || run.diff === 'hell') p.ch.clearF5Hard = true;
  }
  saveDb();
}
function nextFight(p) {
  const run = p.run, b = p.battle;
  if (!run || !b || !b.awaiting) return;
  if (b.mob.kind === 'boss') { // dọn xong tầng 5: tự động ngân loot, kết thúc chuyến
    bankLoot(p);
    send(wsOf(p), { t: 'run_end', result: 'clear5', msg: '🎉 DỌN SẠCH TẦNG 5! Loot đã ngân vào túi. Tầng 6–10 sẽ mở ở đợt sau' + (p.ch.clearF5Hard ? ' (đã ghi nhận mở khóa Khó+)' : '') + '.', you: charPayload(p.ch) });
    p.run = null; p.battle = null; saveDb();
    return;
  }
  if (run.fight >= 3) { run.floor += 1; run.fight = 0; } else run.fight += 1;
  spawnFight(p);
}
function bankLoot(p) {
  const run = p.run;
  p.ch.gold += run.lootGold;
  for (const inst of run.lootItems) p.ch.items.push(inst);
}
function goHome(p) {
  const run = p.run, b = p.battle;
  if (!run || !b || !b.awaiting) return;
  bankLoot(p);
  send(wsOf(p), { t: 'run_end', result: 'home', msg: '🏠 Về làng an toàn! Đã ngân ' + run.lootGold + ' vàng và ' + run.lootItems.length + ' món đồ.', you: charPayload(p.ch) });
  p.run = null; p.battle = null; saveDb();
}

// ---------- đồng bộ làng ----------
setInterval(() => {
  if (!players.size) return;
  const snap = { t: 'state', players: [...players.values()].filter(p => p.ch).map(p => ({
    name: p.ch.name, race: p.ch.race, raceEmoji: (RACE_BY_ID[p.ch.race] || {}).emoji || '',
    x: +p.x.toFixed(2), y: +p.y.toFixed(2), inRun: !!p.run })) };
  broadcast(snap);
}, 100);

return wss;
}
module.exports = { createPixelWss };
