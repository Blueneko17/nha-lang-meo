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

// ---------- party ----------
const parties = new Map();   // id -> { id, leader(user), members:[user], runId }
const partyOf = new Map();   // user -> partyId
const runs = new Map();      // id -> run
let partySeq = 1, runSeq = 1;
function partyByUser(user) { const id = partyOf.get(user); return id ? parties.get(id) : null; }
function onlinePlayer(user) { for (const p of players.values()) if (p.user === user) return p; return null; }
function charNameOf(user) { const acc = db.accounts[user]; return acc && acc.char ? acc.char.name : user; }
function partyPayload(party) {
  if (!party) return null;
  return { leader: charNameOf(party.leader), inRun: !!party.runId,
           members: party.members.map(u => ({ name: charNameOf(u), online: !!onlinePlayer(u), leader: u === party.leader })) };
}
function sendParty(party) {
  if (!party) return;
  const pl = partyPayload(party);
  for (const u of party.members) { const p = onlinePlayer(u); if (p) send(wsOf(p), { t: 'party', party: pl }); }
}
function partiesList() {
  return [...parties.values()].map(pt => ({ leader: charNameOf(pt.leader), size: pt.members.length, inRun: !!pt.runId }));
}
function partyCreate(p) {
  if (partyByUser(p.user)) return send(wsOf(p), { t: 'sys', msg: 'Bạn đã ở trong một party rồi' });
  if (p.run) return send(wsOf(p), { t: 'sys', msg: 'Đang trong tháp, không tạo party được' });
  const party = { id: 'pt' + (partySeq++), leader: p.user, members: [p.user], runId: null };
  parties.set(party.id, party); partyOf.set(p.user, party.id);
  sendParty(party);
  send(wsOf(p), { t: 'sys', msg: '👥 Đã tạo party! Rủ bạn bấm nút 👥 Party rồi chọn "Vào party của ' + p.ch.name + '" nhé' });
  broadcast({ t: 'sys', msg: '👥 ' + p.ch.name + ' vừa tạo party — ai muốn đi tháp cùng thì vào nhé!' }, wsOf(p));
}
function partyJoin(p, leaderName) {
  if (partyByUser(p.user)) return send(wsOf(p), { t: 'sys', msg: 'Bạn đang ở trong party khác — rời party cũ trước đã' });
  if (p.run) return send(wsOf(p), { t: 'sys', msg: 'Đang trong tháp, không vào party được' });
  let target = null;
  for (const pt of parties.values()) if (charNameOf(pt.leader).toLowerCase() === String(leaderName || '').toLowerCase()) { target = pt; break; }
  if (!target) return send(wsOf(p), { t: 'sys', msg: 'Không thấy party của "' + leaderName + '"' });
  if (target.runId) return send(wsOf(p), { t: 'sys', msg: 'Party đó đang trong tháp — đợi họ về làng đã' });
  if (target.members.length >= 4) return send(wsOf(p), { t: 'sys', msg: 'Party đã đủ 4 người' });
  target.members.push(p.user); partyOf.set(p.user, target.id);
  sendParty(target);
  for (const u of target.members) { const mp = onlinePlayer(u); if (mp) send(wsOf(mp), { t: 'sys', msg: '👥 ' + p.ch.name + ' đã vào party!' }); }
}
function partyLeave(p) {
  const party = partyByUser(p.user); if (!party) return;
  if (party.runId) return send(wsOf(p), { t: 'sys', msg: 'Party đang trong tháp — về làng mới rời được' });
  party.members = party.members.filter(u => u !== p.user);
  partyOf.delete(p.user);
  send(wsOf(p), { t: 'party', party: null });
  send(wsOf(p), { t: 'sys', msg: 'Đã rời party' });
  if (!party.members.length) { parties.delete(party.id); return; }
  if (party.leader === p.user) party.leader = party.members[0];
  sendParty(party);
}
function partyKick(p, name) {
  const party = partyByUser(p.user);
  if (!party || party.leader !== p.user || party.runId) return;
  const targetUser = party.members.find(u => u !== p.user && charNameOf(u).toLowerCase() === String(name || '').toLowerCase());
  if (!targetUser) return;
  party.members = party.members.filter(u => u !== targetUser);
  partyOf.delete(targetUser);
  const tp = onlinePlayer(targetUser);
  if (tp) { send(wsOf(tp), { t: 'party', party: null }); send(wsOf(tp), { t: 'sys', msg: '👥 Bạn đã rời khỏi party (trưởng nhóm mời ra)' }); }
  sendParty(party);
}

wss.on('connection', (ws) => {
  let me = null;
  ws.on('message', (raw) => {
    let m; try { m = JSON.parse(raw); } catch (e) { return; }
    try { onMessage(m); }
    catch (e) { console.error('[pixel] msg error:', e && e.message); if (me) send(ws, { t: 'sys', msg: '⚠️ Máy chủ gặp lỗi khi xử lý — thử lại nhé' }); }
  });
  function onMessage(m) {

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
      me = { user, ch: acc.char, x: (acc.char && acc.char.x) || SPAWN.x, y: (acc.char && acc.char.y) || SPAWN.y, run: null, member: null };
      players.set(ws, me);
      // nối lại party + chuyến đi tháp đang dở (rớt mạng quay lại trong 120 giây)
      const myParty = partyByUser(user);
      let reattached = null;
      for (const r of runs.values()) { const M = r.members.get(user); if (M) { M.p = me; me.run = r; me.member = M; r.deadAt = null; reattached = r; break; } }
      send(ws, { t: 'auth_ok', needCreate: !acc.char, inRun: !!reattached, pos: { x: me.x, y: me.y }, you: acc.char ? charPayload(acc.char) : null,
                 map: { w: MAP_W, h: MAP_H, shop: SHOP, gate: GATE, spawn: SPAWN } });
      if (myParty) send(ws, { t: 'party', party: partyPayload(myParty) });
      if (reattached) resyncRun(me);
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
    else if (m.t === 'party_create') partyCreate(me);
    else if (m.t === 'party_join') partyJoin(me, m.leader);
    else if (m.t === 'party_leave') partyLeave(me);
    else if (m.t === 'party_kick') partyKick(me, m.name);
    else if (m.t === 'enter_run') startRun(me, String(m.diff || 'easy'));
    else if (m.t === 'attack') battleRound(me, 'attack');
    else if (m.t === 'potion') battleRound(me, 'potion');
    else if (m.t === 'continue') nextFight(me);
    else if (m.t === 'home') goHome(me);
    else if (m.t === 'leave_run') leaveRun(me);
  }
  ws.on('close', () => {
    if (!me) return;
    persist(me); players.delete(ws);
    if (me.run) {
      const run = me.run;
      const others = [...run.members.values()].filter(x => { const op = onlinePlayer(x.user); return x.user !== me.user && op && op.run === run; });
      if (!others.length) run.deadAt = Date.now();
      else if (run.leaderUser === me.user) {
        run.leaderUser = others[0].user;
        if (run.phase === 'fight') sendFightState(run, ['👑 Trưởng nhóm mất kết nối — ' + others[0].p.ch.name + ' tạm quyền trưởng nhóm']);
      }
    }
    if (me.ch) broadcast({ t: 'sys', msg: '👋 ' + me.ch.name + ' rời làng' });
  });
});
// ---------- dungeon (solo + party, tối đa 4 người/chuyến) ----------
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
  const nParty = run.members ? run.members.size : 1;
  if (nParty > 1) { hp = Math.round(hp * (1 + 0.8 * (nParty - 1))); dmg = Math.round(dmg * (1 + 0.3 * (nParty - 1))); }
  return { name, kind, hp, maxHp: hp, dmg, spd, floor };
}
function battleState(M, run) {
  const st = statsOf(M.p.ch), b = M.battle;
  const P = st.P;
  let spd = st.spd + (b.stolenSpd || 0) + (b.song ? b.song.spd : 0);
  if (P.bossSpd && (run.mob.kind === 'boss' || run.mob.kind === 'miniboss')) spd += P.bossSpd;
  return { st, spd };
}
function freshBattle(P) {
  return { round: 0, firstHit: true, firstTaken: true, rage: 0, rageBuff: 0, charmPct: P.charm ? P.charm.start : 0,
           webs: 0, poisonLayers: 0, poisonRounds: 0, stolenSpd: 0, takenStack: 0,
           song: { atk: 0, spd: 0, taken: 0 }, batUsed: false };
}
function newMember(p) {
  const st = statsOf(p.ch);
  return { user: p.user, name: p.ch.name, p, hp: st.maxHp, lootGold: 0, lootItems: [], revives: 0, killsBonus: 0,
           alive: true, lastAct: 0, battle: null, lastGold: 0, lastDrops: [] };
}
function runSnapshot(run) {
  return [...run.members.values()].map(M => ({ name: M.name, hp: Math.max(0, M.hp), maxHp: statsOf(M.p.ch).maxHp, alive: M.alive, leader: run.leaderUser === M.user }));
}
function destroyRun(run) {
  if (run.choiceTimer) { clearTimeout(run.choiceTimer); run.choiceTimer = null; }
  for (const M of run.members.values()) if (M.p && M.p.run === run) { M.p.run = null; M.p.member = null; }
  if (run.partyId) { const pt = parties.get(run.partyId); if (pt && pt.runId === run.id) { pt.runId = null; sendParty(pt); } }
  runs.delete(run.id);
}
function startRun(p, diff) {
  if (p.run) { resyncRun(p); return; }
  if (!GD.diffMult[diff]) diff = 'easy';
  const party = partyByUser(p.user);
  let memberPlayers = [p];
  if (party && party.members.length > 1) {
    if (party.leader !== p.user) return send(wsOf(p), { t: 'sys', msg: '👥 Chỉ trưởng nhóm ' + charNameOf(party.leader) + ' mới mở chuyến đi tháp cho cả party được' });
    if (party.runId) return send(wsOf(p), { t: 'sys', msg: 'Party đang trong tháp rồi' });
    memberPlayers = [];
    for (const u of party.members) {
      const mp = onlinePlayer(u);
      if (!mp || !mp.ch) return send(wsOf(p), { t: 'sys', msg: 'Có thành viên party đang offline — đợi đủ người vào làng rồi đi cùng nhé' });
      if (mp.run) return send(wsOf(p), { t: 'sys', msg: mp.ch.name + ' đang trong một chuyến đi khác' });
      memberPlayers.push(mp);
    }
  }
  const run = { id: 'run' + (runSeq++), diff, floor: 1, fight: 0, mob: null, phase: 'fight', leaderUser: p.user,
                members: new Map(), choiceTimer: null, deadAt: null, partyId: party && party.members.length > 1 ? party.id : null };
  for (const mp of memberPlayers) { const M = newMember(mp); run.members.set(mp.user, M); mp.run = run; mp.member = M; }
  runs.set(run.id, run);
  if (run.partyId) { const pt = parties.get(run.partyId); if (pt) { pt.runId = run.id; sendParty(pt); } }
  for (const mp of memberPlayers) send(wsOf(mp), { t: 'run_start', diff, you: charPayload(mp.ch) });
  if (memberPlayers.length > 1) broadcast({ t: 'sys', msg: '🏯 Party của ' + p.ch.name + ' (' + memberPlayers.length + ' người) đã vào tháp!' }, wsOf(p));
  spawnFight(run);
}
function spawnFight(run) {
  run.mob = genMonster(run);
  run.phase = 'fight';
  const log = [];
  for (const M of run.members.values()) {
    const st = statsOf(M.p.ch), P = st.P;
    M.battle = freshBattle(P);
    if (P.bossHeal && (run.mob.kind === 'boss' || run.mob.kind === 'miniboss')) { M.hp = Math.min(st.maxHp, M.hp + P.bossHeal); log.push('😇 ' + M.name + ' (Thiên sứ): hồi ' + P.bossHeal + ' HP đầu trận boss'); }
  }
  const snap = runSnapshot(run);
  for (const M of run.members.values()) {
    if (!M.p) continue;
    const st = statsOf(M.p.ch);
    send(wsOf(M.p), { t: 'fight_start', floor: run.floor, fight: run.fight, mob: { name: run.mob.name, kind: run.mob.kind, hp: run.mob.hp, maxHp: run.mob.maxHp, spd: run.mob.spd },
                      php: M.hp, maxHp: st.maxHp, lootGold: M.lootGold, lootItems: M.lootItems.map(itemPayload).filter(Boolean), log, party: snap });
  }
}
function resyncRun(p) {
  const run = p.run, M = p.member;
  if (!run || !M) return;
  const st = statsOf(p.ch), snap = runSnapshot(run);
  send(wsOf(p), { t: 'run_start', diff: run.diff, you: charPayload(p.ch) });
  if (run.phase === 'fight' && run.mob) {
    send(wsOf(p), { t: 'fight_start', floor: run.floor, fight: run.fight, mob: { name: run.mob.name, kind: run.mob.kind, hp: run.mob.hp, maxHp: run.mob.maxHp, spd: run.mob.spd },
                    php: M.hp, maxHp: st.maxHp, lootGold: M.lootGold, lootItems: M.lootItems.map(itemPayload).filter(Boolean),
                    log: ['🔌 Đã nối lại — bạn đang ở tầng ' + run.floor + ', trận ' + (run.fight + 1)], party: snap });
  } else if (run.mob) {
    send(wsOf(p), { t: 'fight_won', php: M.hp, maxHp: st.maxHp, gold: 0, drops: [], lootGold: M.lootGold, lootItems: M.lootItems.map(itemPayload).filter(Boolean),
                    floor: run.floor, fight: run.fight, bossClear: run.mob.kind === 'boss', log: ['🔌 Đã nối lại — chờ chọn đi tiếp / về làng'], party: snap, isLeader: run.leaderUser === p.user, you: charPayload(p.ch) });
  }
}
function playerHit(run, M, log) {
  const b = M.battle, { st, spd } = battleState(M, run), P = st.P;
  const mob = run.mob, nm = M.name;
  const mobDodge = Math.max(0, Math.min(40, (mob.spd - (b.webs || 0) - spd) * 1));
  if (Math.random() * 100 < mobDodge) { log.push('💨 ' + mob.name + ' né đòn của ' + nm); return false; }
  let dmg = st.atk + M.killsBonus + (b.song ? b.song.atk : 0) + b.rageBuff;
  if (P.perHit) dmg += P.perHit;
  if (b.firstHit && P.firstHit) dmg += P.firstHit;
  if (P.condHigh && M.hp > st.maxHp / 2) dmg += P.condHigh.perHit || 0;
  if (P.execute && mob.hp <= mob.maxHp * 0.4) dmg += P.execute;
  if (P.bossPerHit && (mob.kind === 'boss' || mob.kind === 'miniboss')) dmg += P.bossPerHit;
  if (b.webs) dmg += b.webs * ((P.web || {}).dmgPer || 0);
  if (P.cycleBonus && (b.round + 1) % P.cycleBonus.every === 0) { dmg += P.cycleBonus.dmg; log.push('🤖 Robot hỗ trợ ' + nm + ': +' + P.cycleBonus.dmg + ' dame'); }
  let crit = false;
  const critChance = 5 + (P.crit || 0) + (P.luck || 0);
  if (Math.random() * 100 < critChance) { crit = true; dmg = Math.round(dmg * 1.5) + (P.critBonus || 0); }
  if (P.gamble && Math.random() * 100 < P.gamble.pct + (P.luck || 0)) {
    dmg += P.gamble.dmg; M.hp -= P.gamble.cost;
    log.push('🎰 ' + nm + ' đánh cược trúng! +' + P.gamble.dmg + ' dame, tự mất ' + P.gamble.cost + ' HP');
  }
  dmg = Math.max(1, Math.round(dmg * (0.85 + Math.random() * 0.3)));
  mob.hp -= dmg;
  log.push((crit ? '💢 CHÍ MẠNG! ' : '⚔️ ') + nm + ' đánh ' + mob.name + ' mất ' + dmg + ' HP');
  if (P.perHitHeal) { M.hp = Math.min(st.maxHp, M.hp + P.perHitHeal); }
  if (P.condHigh && P.condHigh.heal && M.hp > st.maxHp / 2) M.hp = Math.min(st.maxHp, M.hp + P.condHigh.heal);
  if (P.selfCost) M.hp -= (mob.kind === 'boss' || mob.kind === 'miniboss') && P.bossSelfCost ? P.bossSelfCost : P.selfCost;
  if (P.stealSpd && Math.random() * 100 < P.stealSpd && b.stolenSpd < 5) { b.stolenSpd += 1; log.push('🐱 ' + nm + ' cướp 1 SPD của quái!'); }
  if (P.web && Math.random() * 100 < P.web.pct + (P.luck || 0) && b.webs < P.web.max) { b.webs += 1; log.push('🕸️ ' + nm + ' giăng tơ! Quái chậm lại, nhận thêm dame'); }
  if (P.poison && Math.random() * 100 < P.poison.pct + (P.luck || 0)) { b.poisonLayers = Math.min(10, b.poisonLayers + 1); b.poisonRounds = 3; log.push('☠️ ' + mob.name + ' trúng độc của ' + nm + ' (' + b.poisonLayers + ' lớp)'); }
  if (P.charm) b.charmPct = Math.min(P.charm.max, b.charmPct + P.charm.step);
  b.firstHit = false;
  return true;
}
function mobHit(run, M, log) {
  const b = M.battle, { st, spd } = battleState(M, run), P = st.P;
  const mob = run.mob, nm = M.name;
  if (P.charm) {
    const maxC = (mob.kind === 'boss' || mob.kind === 'miniboss') ? P.charm.max / 2 : P.charm.max;
    const pct = Math.min(maxC, b.charmPct) + (P.luck || 0);
    if (Math.random() * 100 < pct) { log.push('🦊 ' + mob.name + ' bị ' + nm + ' quyến rũ, mất lượt!'); return; }
  }
  let dodge = Math.max(0, Math.min(40, (spd - mob.spd) * 1 + (P.dodge || 0)));
  if (Math.random() * 100 < dodge) {
    log.push('💨 ' + nm + ' né được đòn!');
    if (P.dodgeHeal) M.hp = Math.min(st.maxHp, M.hp + P.dodgeHeal);
    return;
  }
  let taken = mob.dmg;
  let flat = (P.taken || 0) + (b.song ? b.song.taken : 0) + (b.takenStack || 0);
  if (P.condLow && M.hp <= st.maxHp / 2) flat = Math.max(flat, P.condLow.taken || 0);
  if (b.firstTaken && P.firstTakenDown) { taken -= P.firstTakenDown; }
  if (P.rage && b.rage >= 10) flat += 2;
  taken = Math.max(1, Math.round(taken * (0.85 + Math.random() * 0.3)) - flat);
  M.hp -= taken;
  log.push('💥 ' + mob.name + ' đánh ' + nm + ' mất ' + taken + ' HP');
  b.firstTaken = false;
  if (P.takenStack) b.takenStack = Math.min(P.takenStackMax || 30, (b.takenStack || 0) + P.takenStack);
  if (P.rage) {
    b.rage = Math.min(30, b.rage + 1);
    if (b.rage >= 30) { b.rage = 0; b.rageBuff += 10; M.hp = Math.min(st.maxHp, M.hp + 50); log.push('🐉 ' + nm + ' HOÁ RỒNG! Hồi 50 HP, +10 dame mỗi đòn tới hết trận'); }
  }
  if (P.bat && !b.batUsed && M.hp > 0 && M.hp < st.maxHp * 0.1) {
    b.batUsed = true; M.hp = Math.min(st.maxHp, M.hp + 50);
    log.push('🦇 ' + nm + ' hoá dơi! Hồi 50 HP');
  }
}
function battleRound(p, act) {
  const run = p.run, M = p.member;
  if (!run || !M || !M.battle || run.phase !== 'fight' || !M.alive) return;
  const now = Date.now();
  if (now - M.lastAct < 450) return;
  M.lastAct = now;
  const st = statsOf(p.ch), P = st.P;
  const log = [];
  const events = [];
  M.battle.round += 1;
  if (act === 'potion') {
    if (p.ch.potions <= 0) { send(wsOf(p), { t: 'fight', php: M.hp, mhp: run.mob.hp, log: ['Hết thuốc rồi!'], party: runSnapshot(run), youAlive: M.alive, events: [] }); return; }
    p.ch.potions -= 1;
    const heal = Math.round(st.maxHp * POTION_HEAL);
    M.hp = Math.min(st.maxHp, M.hp + heal);
    log.push('🧪 ' + M.name + ' uống thuốc, hồi ' + heal + ' HP');
    events.push({ a: M.name, t: M.name, heal, hp: M.hp });
    const ph0 = M.hp;
    mobHit(run, M, log);
    if (M.hp < ph0) events.push({ a: 'mob', t: M.name, dmg: ph0 - M.hp, hp: M.hp });
    run.lastEvents = events;
    return finishRound(run, M, log);
  }
  const hibernating = P.hibernate && M.hp <= st.maxHp / 2;
  const { spd } = battleState(M, run);
  const playerFirst = spd >= run.mob.spd;
  const doPlayerHit = () => {
    const mh0 = run.mob.hp;
    const hit = playerHit(run, M, log);
    if (hit && run.mob.hp < mh0) events.push({ a: M.name, t: 'mob', dmg: mh0 - run.mob.hp, hp: run.mob.hp, crit: log.some(l => l.includes('CHÍ MẠNG') && l.includes(M.name)) });
    else if (!hit) events.push({ a: M.name, t: 'mob', miss: true });
  };
  const doMobHit = () => {
    const ph0 = M.hp;
    mobHit(run, M, log);
    if (M.hp < ph0) events.push({ a: 'mob', t: M.name, dmg: ph0 - M.hp, hp: M.hp });
  };
  if (hibernating) {
    M.hp = Math.min(st.maxHp, M.hp + 50);
    log.push('🐻 ' + M.name + ' ngủ đông: hồi 50 HP, không tấn công vòng này');
    events.push({ a: M.name, t: M.name, heal: 50, hp: M.hp });
    doMobHit();
  } else if (playerFirst) {
    doPlayerHit();
    if (run.mob.hp > 0 && M.hp > 0) doMobHit();
  } else {
    doMobHit();
    if (M.hp > 0 && run.mob.hp > 0) doPlayerHit();
  }
  if (M.battle.poisonLayers > 0 && run.mob.hp > 0) {
    const mh0 = run.mob.hp;
    const tick = M.battle.poisonLayers * ((P.poison || {}).dmg || 5) * (run.mob.hp < run.mob.maxHp * 0.2 ? 1.4 : 1);
    run.mob.hp -= Math.round(tick);
    log.push('☠️ Độc gây ' + Math.round(tick) + ' dame');
    if (run.mob.hp < mh0) events.push({ a: 'poison', t: 'mob', dmg: mh0 - run.mob.hp, hp: run.mob.hp });
    if (--M.battle.poisonRounds <= 0) M.battle.poisonLayers = 0;
  }
  if (P.regen && M.hp > 0) M.hp = Math.min(st.maxHp, M.hp + P.regen);
  if (P.song) {
    const songs = [['atk', 3, 'tăng 3 ATK'], ['spd', 1, 'tăng 1 SPD'], ['taken', 1, 'giảm 1 dame nhận vào']];
    const sg = songs[Math.floor(Math.random() * songs.length)];
    M.battle.song[sg[0]] += sg[1];
    log.push('🎵 ' + M.name + ' ngân ca: ' + sg[2] + ' (cộng dồn)');
  }
  if (P.roundBonus && run.mob.hp > 0 && Math.random() * 100 < P.roundBonus.pct + (P.luck || 0)) {
    const mh0 = run.mob.hp;
    run.mob.hp -= P.roundBonus.dmg;
    log.push('💀 Bộ xương của ' + M.name + ' phụ đòn: ' + P.roundBonus.dmg + ' dame');
    if (run.mob.hp < mh0) events.push({ a: M.name, t: 'mob', dmg: mh0 - run.mob.hp, hp: run.mob.hp });
  }
  run.lastEvents = events;
  finishRound(run, M, log);
}
function sendFightState(run, log) {
  const snap = runSnapshot(run);
  for (const M of run.members.values()) {
    if (!M.p) continue;
    send(wsOf(M.p), { t: 'fight', php: M.hp, mhp: Math.max(0, run.mob.hp), log, party: snap, youAlive: M.alive, events: run.lastEvents || [] });
  }
}
function finishRound(run, M, log) {
  if (run.mob.hp <= 0) return winFight(run, M, log);
  if (M.hp <= 0) {
    const st = statsOf(M.p.ch), P = st.P;
    if (P.revive && M.revives < P.revive.times) {
      M.revives += 1;
      M.hp = P.revive.flat || Math.round(st.maxHp * (P.revive.frac || 0.5));
      log.push('🔥 ' + M.name + ' HỒI SINH! Đứng dậy với ' + M.hp + ' HP');
    } else {
      M.alive = false;
      log.push('💀 ' + M.name + ' gục ngã!');
      if ([...run.members.values()].every(x => !x.alive)) return wipeRun(run, log);
    }
  }
  sendFightState(run, log);
}
function wipeRun(run, log) {
  for (const M of run.members.values()) {
    if (!M.p) continue;
    send(wsOf(M.p), { t: 'run_end', result: 'lose', msg: 'Cả nhóm gục ngã ở tầng ' + run.floor + '… bạn mất ' + M.lootGold + ' vàng và ' + M.lootItems.length + ' món nhặt trong chuyến này.', you: charPayload(M.p.ch) });
  }
  destroyRun(run); saveDb();
}
function winFight(run, killer, log) {
  const mob = run.mob;
  killer.p.ch.kills += 1;
  const goldBase = mob.kind === 'boss' ? 300 : (mob.kind === 'miniboss' ? 50 + 20 * run.floor : 15 + 5 * run.floor);
  for (const M of run.members.values()) {
    M.lastGold = 0; M.lastDrops = [];
    if (!M.alive) continue;
    const st = statsOf(M.p.ch), P = st.P;
    if (M === killer && P.runKillBonus) M.killsBonus += P.runKillBonus;
    let gold = goldBase;
    if (P.gold) gold = Math.round(gold * (1 + P.gold / 100));
    if (P.doubleGold && Math.random() * 100 < P.doubleGold) { gold *= 2; log.push('🪙 ' + M.name + ' may mắn: vàng trận này x2!'); }
    M.lootGold += gold; M.lastGold = gold;
    const drops = [];
    const dropRolls = mob.kind === 'boss' ? 2 : 1;
    for (let i = 0; i < dropRolls; i++) {
      if (Math.random() * 100 < DROP_CHANCE || mob.kind === 'boss') {
        const inst = randomItem(rollDropTier(run.floor, run.diff));
        M.lootItems.push(inst); drops.push(inst);
        if (P.dropHeal) { M.hp = Math.min(st.maxHp, M.hp + P.dropHeal); log.push('⛏️ ' + M.name + ': nhận đồ rơi, hồi ' + P.dropHeal + ' HP'); }
        if (P.extraDrop && Math.random() * 100 < P.extraDrop + (P.luck || 0)) {
          const extra = randomItem(rollDropTier(run.floor, run.diff));
          M.lootItems.push(extra); drops.push(extra);
          log.push('🪶 ' + M.name + ': thêm 1 món rơi nữa!');
        }
      }
    }
    const restHeal = Math.round(st.maxHp * 0.45);
    if (M.hp < st.maxHp) { M.hp = Math.min(st.maxHp, M.hp + restHeal); }
    M.lastDrops = drops;
    for (const d of drops) { const dp = itemPayload(d); if (dp) log.push('🎁 ' + M.name + ' nhặt: ' + dp.name + ' bậc ' + dp.tier + ' (+' + dp.atk + ' ATK, +' + dp.hp + ' HP)'); }
  }
  log.push('🏆 Cả nhóm thắng ' + mob.name + '!');
  run.phase = 'choice';
  const isBoss = mob.kind === 'boss';
  if (isBoss && run.diff !== 'easy') for (const M of run.members.values()) M.p.ch.clearF5Hard = true;
  const snap = runSnapshot(run);
  for (const M of run.members.values()) {
    if (!M.p) continue;
    const st = statsOf(M.p.ch);
    send(wsOf(M.p), { t: 'fight_won', php: M.hp, maxHp: st.maxHp, gold: M.lastGold, drops: M.lastDrops.map(itemPayload).filter(Boolean),
                      lootGold: M.lootGold, lootItems: M.lootItems.map(itemPayload).filter(Boolean),
                      floor: run.floor, fight: run.fight, bossClear: isBoss, log, party: snap, isLeader: run.leaderUser === M.user, events: run.lastEvents || [], you: charPayload(M.p.ch) });
  }
  saveDb();
  if (run.choiceTimer) clearTimeout(run.choiceTimer);
  run.choiceTimer = setTimeout(() => { if (runs.has(run.id) && run.phase === 'choice') goHomeRun(run); }, 120000);
}
function nextFight(p) {
  const run = p.run;
  if (!run || run.phase !== 'choice') return;
  if (run.leaderUser !== p.user) return send(wsOf(p), { t: 'sys', msg: '👑 Chỉ trưởng nhóm mới chọn đi tiếp được' });
  advanceRun(run);
}
function advanceRun(run) {
  if (run.choiceTimer) { clearTimeout(run.choiceTimer); run.choiceTimer = null; }
  if (run.mob && run.mob.kind === 'boss') {
    const solo = run.members.size === 1;
    for (const M of run.members.values()) {
      if (!M.p) continue;
      bankLoot(M);
      send(wsOf(M.p), { t: 'run_end', result: 'clear5', msg: '🎉 DỌN SẠCH TẦNG 5! Loot đã ngân vào túi. Tầng 6–10 sẽ mở ở đợt sau' + (M.p.ch.clearF5Hard ? ' (đã ghi nhận mở khóa Khó+)' : '') + '.', you: charPayload(M.p.ch) });
    }
    destroyRun(run); saveDb();
    return;
  }
  if (run.fight >= 3) { run.floor += 1; run.fight = 0; } else run.fight += 1;
  spawnFight(run);
}
function bankLoot(M) {
  M.p.ch.gold += M.lootGold;
  for (const inst of M.lootItems) M.p.ch.items.push(inst);
}
function goHome(p) {
  const run = p.run;
  if (!run || run.phase !== 'choice') return;
  if (run.leaderUser !== p.user) return send(wsOf(p), { t: 'sys', msg: '👑 Chỉ trưởng nhóm mới chọn về làng được' });
  goHomeRun(run);
}
function goHomeRun(run) {
  if (run.choiceTimer) { clearTimeout(run.choiceTimer); run.choiceTimer = null; }
  const solo = run.members.size === 1;
  for (const M of run.members.values()) {
    if (!M.p) continue;
    bankLoot(M);
    send(wsOf(M.p), { t: 'run_end', result: 'home', msg: solo
      ? '🏠 Về làng an toàn! Đã ngân ' + M.lootGold + ' vàng và ' + M.lootItems.length + ' món đồ.'
      : '🏠 Cả nhóm về làng an toàn! Bạn ngân được ' + M.lootGold + ' vàng và ' + M.lootItems.length + ' món đồ.', you: charPayload(M.p.ch) });
  }
  destroyRun(run); saveDb();
}
function leaveRun(p) {
  const run = p.run, M = p.member;
  if (!run || !M) return;
  run.members.delete(p.user);
  p.run = null; p.member = null;
  send(wsOf(p), { t: 'run_end', result: 'left', msg: '🏃 Bạn bỏ chuyến đi — mất ' + M.lootGold + ' vàng và ' + M.lootItems.length + ' món loot chưa ngân.', you: charPayload(p.ch) });
  if (!run.members.size) { destroyRun(run); saveDb(); return; }
  if (run.leaderUser === p.user) run.leaderUser = [...run.members.keys()][0];
  if (run.phase === 'fight') sendFightState(run, ['👋 ' + p.ch.name + ' rời chuyến đi']);
  saveDb();
}
// ---------- đồng bộ làng ----------
setInterval(() => {
  // dọn các chuyến đi mà cả nhóm đã offline quá 120 giây
  const now = Date.now();
  for (const r of [...runs.values()]) if (r.deadAt && now - r.deadAt > 120000) destroyRun(r);
  if (!players.size) return;
  const snap = { t: 'state', parties: partiesList(), players: [...players.values()].filter(p => p.ch).map(p => {
    const pt = partyByUser(p.user);
    return { name: p.ch.name, race: p.ch.race, raceEmoji: (RACE_BY_ID[p.ch.race] || {}).emoji || '',
             x: +p.x.toFixed(2), y: +p.y.toFixed(2), inRun: !!p.run,
             party: pt ? charNameOf(pt.leader) : null, psize: pt ? pt.members.length : 0 };
  }) };
  broadcast(snap);
}, 100);


return wss;
}
module.exports = { createPixelWss };
