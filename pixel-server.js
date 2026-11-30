// Làng Mèo Pixel — module WS ghép vào server Nhà Làng Mèo (từ server v1)
// Game pixel độc lập: tài khoản riêng (đăng ký/đăng nhập ngay trên trang),
// một thế giới chung, đi lại thấy nhau, chat, đánh quái theo lượt, lưu tiến độ.
// Không liên quan dữ liệu game chữ Discord.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const DB_FILE = path.join(__dirname, 'pixel-db.json');
const MAP_W = 40, MAP_H = 30;          // kích thước bản đồ (ô)
const FIELD_X = 25;                    // từ cột này sang phải là bãi quái
const SPAWN = { x: 6, y: 15 };         // điểm hồi sinh giữa làng
const SHOP = { x: 6, y: 9 };           // vị trí cửa hàng thuốc
const MAX_PLAYERS = 30;

// ---------- lưu trữ tài khoản ----------
let db = { accounts: {} };
try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch (e) { /* db mới */ }
let saveTimer = null;
function saveDb() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const tmp = DB_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, DB_FILE);
  }, 300);
}
function hashPass(pass, salt) {
  return crypto.scryptSync(pass, salt, 32).toString('hex');
}
function newChar(name) {
  return {
    name, level: 1, xp: 0, gold: 30, potions: 2, kills: 0,
    maxHp: 50, hp: 50, x: SPAWN.x, y: SPAWN.y
  };
}
function xpNext(level) { return Math.round(20 * Math.pow(level, 1.5)); }
function playerDmg(ch) { return 8 + (ch.level - 1) * 2; }

// ---------- quái ----------
const MOB_TYPES = [
  { kind: 'slime',    name: 'Slime Xanh',  hp: 20, dmg: 4, xp: 12, gold: 6 },
  { kind: 'mushroom', name: 'Nấm Độc',     hp: 30, dmg: 6, xp: 18, gold: 9 },
  { kind: 'wolf',     name: 'Sói Hoang',   hp: 44, dmg: 9, xp: 28, gold: 15 }
];
let mobSeq = 1;
const mobs = new Map();
function spawnMob() {
  const t = MOB_TYPES[Math.floor(Math.random() * MOB_TYPES.length)];
  const id = mobSeq++;
  mobs.set(id, {
    id, kind: t.kind, name: t.name, hp: t.hp, maxHp: t.hp, dmg: t.dmg,
    xp: t.xp, gold: t.gold,
    x: FIELD_X + 1 + Math.random() * (MAP_W - FIELD_X - 2),
    y: 2 + Math.random() * (MAP_H - 4),
    tx: 0, ty: 0, wanderAt: 0, busy: false
  });
  const m = mobs.get(id); m.tx = m.x; m.ty = m.y;
}
for (let i = 0; i < 9; i++) spawnMob();
setInterval(() => { // quái đi lang thang trong bãi
  const now = Date.now();
  for (const m of mobs.values()) {
    if (m.busy) continue;
    if (now > m.wanderAt) {
      m.tx = Math.max(FIELD_X + 0.5, Math.min(MAP_W - 1, m.x + (Math.random() * 6 - 3)));
      m.ty = Math.max(1, Math.min(MAP_H - 1, m.y + (Math.random() * 6 - 3)));
      m.wanderAt = now + 2500 + Math.random() * 3000;
    }
    const dx = m.tx - m.x, dy = m.ty - m.y, d = Math.hypot(dx, dy);
    if (d > 0.05) { m.x += dx / d * 0.03; m.y += dy / d * 0.03; }
  }
}, 100);

// ---------- ws (module ghép vào server Nhà Làng Mèo: noServer, route /pixel-ws) ----------
function createPixelWss() {
const wss = new WebSocketServer({ noServer: true });

const players = new Map(); // ws -> {user, ch, battle|null, lastMove}
function send(ws, obj) { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); }
function broadcast(obj, except) {
  for (const ws of players.keys()) if (ws !== except) send(ws, obj);
}
function publicPlayer(p) {
  return { name: p.ch.name, level: p.ch.level, x: +p.x.toFixed(2), y: +p.y.toFixed(2), hp: p.ch.hp, maxHp: p.ch.maxHp, inBattle: !!p.battle };
}
function charPayload(ch) {
  return { name: ch.name, level: ch.level, xp: ch.xp, xpNext: xpNext(ch.level), gold: ch.gold, potions: ch.potions, kills: ch.kills, hp: ch.hp, maxHp: ch.maxHp, dmg: playerDmg(ch) };
}
function persist(p) {
  const acc = db.accounts[p.user];
  if (!acc) return;
  acc.char.hp = p.ch.hp; acc.char.x = Math.round(p.x); acc.char.y = Math.round(p.y);
  saveDb();
}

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
        const cname = String(m.charName || '').trim().slice(0, 14);
        if (cname.length < 2) return send(ws, { t: 'auth_err', msg: 'Tên nhân vật ít nhất 2 ký tự' });
        const salt = crypto.randomBytes(8).toString('hex');
        acc = db.accounts[user] = { salt, pass: hashPass(pass, salt), char: newChar(cname) };
        saveDb();
      } else {
        if (!acc || acc.pass !== hashPass(pass, acc.salt)) return send(ws, { t: 'auth_err', msg: 'Sai tên đăng nhập hoặc mật khẩu' });
      }
      if (players.size >= MAX_PLAYERS) return send(ws, { t: 'auth_err', msg: 'Làng đã đủ ' + MAX_PLAYERS + ' người, thử lại sau nhé' });
      for (const [ows, p] of players) if (p.user === user) { send(ows, { t: 'kicked', msg: 'Tài khoản đăng nhập ở nơi khác' }); ows.close(); }
      me = { user, ch: acc.char, x: acc.char.x || SPAWN.x, y: acc.char.y || SPAWN.y, battle: null, lastMove: Date.now() };
      players.set(ws, me);
      send(ws, { t: 'auth_ok', you: charPayload(me.ch), map: { w: MAP_W, h: MAP_H, fieldX: FIELD_X, shop: SHOP, spawn: SPAWN } });
      broadcast({ t: 'sys', msg: '🌟 ' + me.ch.name + ' vừa vào làng' }, ws);
      return;
    }

    if (!me) return; // chưa đăng nhập thì bỏ qua mọi lệnh khác

    if (m.t === 'move') {
      if (me.battle) return;
      const nx = +m.x, ny = +m.y;
      if (!isFinite(nx) || !isFinite(ny)) return;
      const d = Math.hypot(nx - me.x, ny - me.y);
      if (d > 1.2) return; // chặn nhảy vị trí bất thường
      me.x = Math.max(0.5, Math.min(MAP_W - 0.5, nx));
      me.y = Math.max(0.5, Math.min(MAP_H - 0.5, ny));
      // chạm quái -> vào trận
      for (const mob of mobs.values()) {
        if (mob.busy) continue;
        if (Math.hypot(mob.x - me.x, mob.y - me.y) < 0.7) { startBattle(me, mob); break; }
      }
    }
    else if (m.t === 'chat') {
      const text = String(m.text || '').trim().slice(0, 200);
      if (text) broadcast({ t: 'chat', from: me.ch.name, text });
    }
    else if (m.t === 'attack') battleTurn(me, 'attack');
    else if (m.t === 'flee') battleTurn(me, 'flee');
    else if (m.t === 'potion') battleTurn(me, 'potion');
    else if (m.t === 'buy_potion') {
      if (Math.hypot(me.x - SHOP.x, me.y - SHOP.y) > 2.2) return send(ws, { t: 'sys', msg: 'Tới cửa hàng ở giữa làng mới mua được thuốc' });
      if (me.ch.gold < 20) return send(ws, { t: 'sys', msg: 'Không đủ vàng (thuốc 20 vàng)' });
      me.ch.gold -= 20; me.ch.potions += 1;
      send(ws, { t: 'you', you: charPayload(me.ch) });
      send(ws, { t: 'sys', msg: '🧪 Đã mua 1 bình thuốc (20 vàng)' });
      persist(me);
    }
  });
  ws.on('close', () => {
    if (!me) return;
    if (me.battle) { const mob = mobs.get(me.battle.mobId); if (mob) { mob.busy = false; mob.hp = mob.maxHp; } }
    persist(me);
    players.delete(ws);
    broadcast({ t: 'sys', msg: '👋 ' + me.ch.name + ' rời làng' });
  });
});

// ---------- trận đấu theo lượt (server xử lý toàn bộ) ----------
function startBattle(p, mob) {
  mob.busy = true;
  p.battle = { mobId: mob.id, mobHp: mob.hp };
  battleSend(p, { t: 'battle_start', mob: { name: mob.name, kind: mob.kind, hp: mob.hp, maxHp: mob.maxHp }, you: charPayload(p.ch) });
}
function battleSend(p, obj) { for (const [ws, pl] of players) if (pl === p) send(ws, obj); }
function endBattle(p) {
  const mob = mobs.get(p.battle.mobId);
  if (mob) { mob.busy = false; mob.hp = mob.maxHp; mob.x = FIELD_X + 1 + Math.random() * (MAP_W - FIELD_X - 2); mob.y = 2 + Math.random() * (MAP_H - 4); }
  p.battle = null;
}
function battleTurn(p, act) {
  const b = p.battle; if (!b) return;
  const mob = mobs.get(b.mobId); if (!mob) { p.battle = null; return; }
  const log = [];
  if (act === 'flee') {
    if (Math.random() < 0.7) {
      battleSend(p, { t: 'battle_end', result: 'flee', msg: 'Bạn bỏ chạy thành công!', you: charPayload(p.ch) });
      endBattle(p); persist(p); return;
    }
    log.push('Bỏ chạy hụt!');
  } else if (act === 'potion') {
    if (p.ch.potions <= 0) { battleSend(p, { t: 'battle', php: p.ch.hp, mhp: b.mobHp, log: ['Hết thuốc rồi!'] }); return; }
    p.ch.potions -= 1;
    const heal = Math.round(p.ch.maxHp * 0.4);
    p.ch.hp = Math.min(p.ch.maxHp, p.ch.hp + heal);
    log.push('🧪 Uống thuốc, hồi ' + heal + ' HP');
  } else { // attack
    const dmg = Math.max(1, Math.round(playerDmg(p.ch) * (0.7 + Math.random() * 0.6)));
    b.mobHp -= dmg;
    log.push('⚔️ Bạn đánh ' + mob.name + ' mất ' + dmg + ' HP');
    if (b.mobHp <= 0) {
      p.ch.xp += mob.xp; p.ch.gold += mob.gold; p.ch.kills += 1;
      let lvMsg = '';
      while (p.ch.xp >= xpNext(p.ch.level)) {
        p.ch.xp -= xpNext(p.ch.level); p.ch.level += 1;
        p.ch.maxHp += 8; p.ch.hp = p.ch.maxHp;
        lvMsg = ' 🎉 LÊN CẤP ' + p.ch.level + '!';
      }
      if (Math.random() < 0.25) { p.ch.potions += 1; lvMsg += ' Nhặt được 1 bình thuốc!'; }
      battleSend(p, { t: 'battle_end', result: 'win', msg: 'Thắng ' + mob.name + '! +' + mob.xp + ' XP, +' + mob.gold + ' vàng.' + lvMsg, you: charPayload(p.ch) });
      endBattle(p); persist(p); return;
    }
  }
  // quái đánh lại
  const mdmg = Math.max(1, Math.round(mob.dmg * (0.7 + Math.random() * 0.6)));
  p.ch.hp -= mdmg;
  log.push('💥 ' + mob.name + ' đánh bạn mất ' + mdmg + ' HP');
  if (p.ch.hp <= 0) {
    p.ch.hp = p.ch.maxHp; p.x = SPAWN.x; p.y = SPAWN.y;
    battleSend(p, { t: 'battle_end', result: 'lose', msg: 'Bạn gục ngã… tỉnh dậy ở giữa làng, HP đã hồi đầy.', you: charPayload(p.ch) });
    endBattle(p); persist(p); return;
  }
  battleSend(p, { t: 'battle', php: p.ch.hp, mhp: b.mobHp, log });
  persist(p);
}

// ---------- nhịp đồng bộ thế giới ----------
setInterval(() => {
  if (!players.size) return;
  const snap = {
    t: 'state',
    players: [...players.values()].map(publicPlayer),
    mobs: [...mobs.values()].filter(m => !m.busy).map(m => ({ id: m.id, kind: m.kind, name: m.name, x: +m.x.toFixed(2), y: +m.y.toFixed(2) }))
  };
  broadcast(snap);
}, 100);

return wss;
}
module.exports = { createPixelWss };
