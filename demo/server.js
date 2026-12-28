const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT || 8080);
const PUBLIC_DIR = path.join(__dirname, 'public');

// 全部起点值与 docs/数值调优表.csv 一一对应；未实测项均保留 [PLACEHOLDER] 注释
const CONFIG = {
  CALIBRATION: { reps: 3, durationSec: 30 },
  WINDOW: { healSec: 5.0, telegraphSec: 2.0, idleSec: 1.8, recoverSec: 1.2 },
  RESCUE: { followSec: 4.0, followReps: 3, lockHeal: 10, fullHealBonus: 8 }, // [PLACEHOLDER] 两段式救场
  SKILL_CD: { squat: 0, slash: 0.6, pray: 0.9, arm_raise: 0, jump: 6, circle: 8 }, // [PLACEHOLDER] 秒；arm_raise 不吃 CD
  MOB_ATTACK: { intervalSec: 3.2, mobDamage: 2, eliteDamage: 4 }, // [PLACEHOLDER] 小怪轻碰与精英反击
  ACTION: {
    squatReps: 3,
    attackReps: 2,
    squatChargePerRep: 0.5,
    slashBaseDamage: 12,
    prayBaseHeal: 8,
    prayBaseDamage: 6,
    staminaPerAttack: 8,
    staminaMax: 60,
    restRecoveryPerSec: 6,
    cooldownSec: 0.25
  },
  CAST: {
    outsideWindowFactor: 0.5,
    windowHealAmount: 18,
    outsideHealAmount: 9,
    shieldFromJump: 6
  },
  COMBO: {
    fullHealGain: 2,
    circleGain: 1,
    threshold: 6,
    holdSec: 8,
    comboDamage: 60,
    comboShieldToChild: 20
  },
  BOSS: { maxHitDamage: 25, mercyAfterMisses: 3, adultMaxHp: 100 },
  CONTRIBUTION: { maxRatio: 1.2 },
  VISUAL: { comboDurationSec: 1.2 },
  SAFETY: { radiusM: 1.5 },
  WORLD: {
    eliteAfterMobs: 8,           // [PLACEHOLDER] 按动作预算倒推
    bossAfterMobs: 12,           // [PLACEHOLDER] 约每人 60 主动作 ≈ 10 分钟
    mobExp: 12, mobGold: 8,      // [PLACEHOLDER]
    eliteMultiplier: 2.5,        // [PLACEHOLDER]
    bossMultiplier: 5,           // [PLACEHOLDER]
    expBase: 50, expStep: 35,    // [PLACEHOLDER] 50/85/120/155
    goldPerEnhance: 20,          // [PLACEHOLDER] 金币唯一 sink
    enhanceBonus: 0.12,          // [PLACEHOLDER] 每级 +12%
    dropMob: 0.25, dropElite: 0.60, dropBoss: 1.0,   // [PLACEHOLDER]
    qualityWeights: [0.62, 0.30, 0.08],              // [PLACEHOLDER] 普/精/稀
    blessPerDecompose: 1,        // [PLACEHOLDER] 每件分解得结晶
    blessCrystalsPerLevel: 3,    // [PLACEHOLDER] 每 3 结晶升 1 级祝福
    blessQualityBoost: 0.04,     // [PLACEHOLDER] 每级祝福品質加成
    curseDamageFactor: 0.4,      // [PLACEHOLDER] 诅咒期输出系数
    workGapLimit: 0.15,          // [PLACEHOLDER] 双端动作数差阈值
    mobHpBase: 60, mobHpPerLayer: 18,       // [PLACEHOLDER]
    eliteHpBase: 150, eliteHpPerLayer: 45,  // [PLACEHOLDER]
    bossHpBase: 480, bossHpPerLayer: 120    // [PLACEHOLDER] 需容纳至少两轮两段式救场，让合体技有机会登场
  }
};

const QUALITY = { common: '普通', fine: '精良', rare: '稀有' };
const QUALITY_MUL = { common: 1, fine: 1.4, rare: 1.9 };
const SLOTS = { weapon: '武器', robe: '战袍', amulet: '护符' };
const SLOT_LABEL = { adult: { weapon: '巨剑', robe: '战甲', amulet: '战魂护符' }, child: { weapon: '光杖', robe: '圣袍', amulet: '祈光护符' } };
const SKILL_NAMES = {
  adult: [
    { lv: 1, name: '深蹲蓄力 + 挥砍' },
    { lv: 2, name: '蓄力重斩（挥砍增伤）' },
    { lv: 3, name: '开合跳闪避' },
    { lv: 4, name: '画圈聚怪' }
  ],
  child: [
    { lv: 1, name: '深蹲蓄能 + 祈光 + 举臂解围' },
    { lv: 2, name: '圣光涌动（解围连携 +1）' },
    { lv: 3, name: '开合跳疾走（加护盾）' },
    { lv: 4, name: '画圈清诅咒' }
  ]
};

function freshState() {
  return {
    layer: 1,
    level: 1,
    exp: 0,
    gold: 0,
    blessCrystals: 0,
    blessLevel: 1,
    mobsKilled: 0,
    eliteAlive: false,
    eliteCursed: false,
    bossUnlocked: false,
    bossActive: false,
    target: { kind: 'mob', name: '腐叶史莱姆', hp: CONFIG.WORLD.mobHpBase, maxHp: CONFIG.WORLD.mobHpBase },
    phase: 'farming',
    phaseEndsAt: 0,
    adult: {
      hp: CONFIG.BOSS.adultMaxHp, maxHp: CONFIG.BOSS.adultMaxHp,
      chargeReps: 0, staminaDebt: 0, shield: 0, restingUntil: 0,
      peak: 1.0, calibrated: false, workReps: 0, enhance: 0,
      equipment: { weapon: null, robe: null, amulet: null }
    },
    child: {
      hp: CONFIG.BOSS.adultMaxHp, maxHp: CONFIG.BOSS.adultMaxHp,
      chargeReps: 0, shield: 0,
      peak: 1.0, calibrated: false, workReps: 0, enhance: 0, healCount: 0, light: 0,
      equipment: { weapon: null, robe: null, amulet: null }
    },
    combo: 0,
    comboHoldUntil: 0,
    misses: 0,
    mercySlowdown: false,
    dodgeReady: false,
    lastDrop: null,
    stats: {
      adultActions: 0, childActions: 0, windowHeals: 0, outsideHeals: 0,
      comboFired: 0, mobsKilled: 0, elitesKilled: 0, bossesKilled: 0,
      levelUps: 0, drops: 0, decomposes: 0, retreats: 0, damageDealt: 0,
      voiceCueSuggested: false
    },
    party: { hp: CONFIG.BOSS.adultMaxHp, maxHp: CONFIG.BOSS.adultMaxHp }, // 队伍共享血条
    rescue: { active: false, locked: false, lockedAt: 0, endsAt: 0, adultDone: 0, childDone: 0, followNeed: CONFIG.RESCUE.followReps },
    skillCd: { adult: {}, child: {} },
    fx: { lastMobAttackAt: 0, lastPartyHitAt: 0, lastAdultAttackAt: 0, lastChildCastAt: 0, lastArmRaiseAt: 0 },
    nextMobAttackAt: Date.now() + CONFIG.MOB_ATTACK.intervalSec * 1000,
    lastActionAt: { adult: 0, child: 0 },
    log: []
  };
}

const state = freshState();
const clients = new Map();
let nextClientId = 1;

function pushLog(who, text) {
  state.log.unshift({ t: Date.now(), who, text });
  if (state.log.length > 40) state.log.length = 40;
}
function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
function snapshot() { return { config: CONFIG, state, online: Array.from(clients.values()).map(c => ({ id: c.id, role: c.role })) }; }
function broadcast(eventName, payload) {
  const data = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const c of clients.values()) {
    if (c.res && !c.res.writableEnded) { try { c.res.write(data); } catch (_) {} }
  }
}
function publish() { broadcast('snapshot', snapshot()); }

function expNeed(lv) { return CONFIG.WORLD.expBase + CONFIG.WORLD.expStep * (lv - 1); }
function skillUnlocked(role, skill) {
  if (role === 'adult') {
    if (['squat', 'slash'].includes(skill)) return true;
    if (skill === 'jump') return state.level >= 3;
    if (skill === 'circle') return state.level >= 4;
    return false;
  }
  if (['squat', 'pray', 'arm_raise'].includes(skill)) return true;
  if (skill === 'jump') return state.level >= 3;
  if (skill === 'circle') return state.level >= 4;
  return false;
}
function hasSkill(role, skill) { return skillUnlocked(role, skill); }
function ratioOf(amplitudeRatio) { return clamp(Number(amplitudeRatio) || 0.85, 0.2, CONFIG.CONTRIBUTION.maxRatio); }
function checkCooldown(now, role) {
  if (now - state.lastActionAt[role] < CONFIG.ACTION.cooldownSec * 1000) return false;
  state.lastActionAt[role] = now;
  return true;
}
function skillCdLeft(now, role, action) {
  const cd = (CONFIG.SKILL_CD[action] || 0) * 1000;
  const until = state.skillCd[role][action] || 0;
  return until > now ? Math.ceil((until - now) / 100) / 10 : 0;
}
function setPartyHp(v) {
  const hp = clamp(Math.round(v), 0, state.party.maxHp);
  state.party.hp = hp;
  state.adult.hp = hp; // 兼容既有统计与前端引用
  return hp;
}
function healParty(v) { return setPartyHp(state.party.hp + v); }
function damageParty(v) {
  setPartyHp(state.party.hp - v);
  state.fx.lastPartyHitAt = Date.now();
  if (state.party.hp <= 0) {
    setPartyHp(state.party.maxHp * 0.35);
    pushLog('hint', '温柔兜底：队伍回复至 35% 生命，继续刷怪攒装备');
  }
  return v;
}

function equipPower(item) {
  if (!item) return 0;
  return item.atk + item.heal * 1.2 + item.hp * 0.08;
}
function roleMul(role) {
  return 1 + state[role].enhance * CONFIG.WORLD.enhanceBonus;
}
function qualityWeights() {
  const boost = (state.blessLevel - 1) * CONFIG.WORLD.blessQualityBoost;
  const rare = Math.min(0.45, CONFIG.WORLD.qualityWeights[2] + boost * 0.4);
  const fine = Math.min(0.45, CONFIG.WORLD.qualityWeights[1] + boost * 0.6);
  return [Math.max(0.1, 1 - fine - rare), fine, rare];
}
function rollQuality(floorIndex = 0) {
  const w = qualityWeights();
  const floor = floorIndex === 2 ? 2 : (floorIndex === 1 ? 1 : 0);
  let r = Math.random(), q = floor;
  let sum = 0;
  for (let i = floor; i < 3; i++) sum += w[i];
  r *= sum;
  for (let i = floor; i < 3; i++) {
    r -= w[i];
    if (r <= 0) { q = i; break; }
  }
  return ['common', 'fine', 'rare'][q];
}
function rollEquip(role, floorIndex = 0) {
  const q = rollQuality(floorIndex);
  const slot = ['weapon', 'robe', 'amulet'][Math.floor(Math.random() * 3)];
  const mul = QUALITY_MUL[q] * (1 + (state.layer - 1) * 0.15);
  let atk = 0, heal = 0, hp = 0;
  if (slot === 'weapon') { if (role === 'adult') atk = 5; else { heal = 4; atk = 2; } }
  else if (slot === 'robe') { hp = 20; atk = 1; }
  else { atk = 3; heal = 2; hp = 8; }
  return {
    id: `e${Date.now()}${Math.floor(Math.random() * 999)}`,
    role, slot, quality: q, name: `${QUALITY[q]}${SLOT_LABEL[role][slot]}`,
    atk: Math.max(1, Math.round(atk * mul)),
    heal: Math.round(heal * mul),
    hp: Math.round(hp * mul)
  };
}
function decompose(item) {
  state.blessCrystals += CONFIG.WORLD.blessPerDecompose;
  state.stats.decomposes += 1;
  const lvl = 1 + Math.floor(state.blessCrystals / CONFIG.WORLD.blessCrystalsPerLevel);
  if (lvl > state.blessLevel) {
    state.blessLevel = lvl;
    pushLog('sys', `祝福等级升至 ${lvl}，高品质装备掉率提升`);
  }
}
function dropEquip(role, floorIndex = 0) {
  const item = rollEquip(role, floorIndex);
  const current = state[role].equipment[item.slot];
  state.stats.drops += 1;
  state.lastDrop = { role, item, replaced: current ? current.name : null, kept: false };
  if (equipPower(item) > equipPower(current)) {
    state[role].equipment[item.slot] = item;
    state.lastDrop.kept = true;
    if (current) decompose(current);
    pushLog(role, `获得并穿戴【${item.name}】${current ? '，自动分解旧装备' : ''}`);
  } else {
    decompose(item);
    pushLog(role, `获得【${item.name}】，战力未提升已自动分解 → 祝福结晶`);
  }
}
function grantRewards(exp, gold, label) {
  state.exp += exp;
  state.gold += gold;
  pushLog('sys', `${label} +${exp} 经验 · +${gold} 金币`);
  while (state.exp >= expNeed(state.level)) {
    state.exp -= expNeed(state.level);
    state.level += 1;
    state.stats.levelUps += 1;
    const unlocked = SKILL_NAMES.adult.concat(SKILL_NAMES.child).filter(x => x.lv === state.level);
    pushLog('win', `升级到 Lv${state.level}！${unlocked.length ? '解锁新动作：' + unlocked.map(u => u.name).join(' / ') : '全属性提升'}`);
  }
}
function targetHpFor(kind) {
  const w = CONFIG.WORLD, l = state.layer - 1;
  if (kind === 'boss') return w.bossHpBase + l * w.bossHpPerLayer;
  if (kind === 'elite') return w.eliteHpBase + l * w.eliteHpPerLayer;
  return w.mobHpBase + l * w.mobHpPerLayer;
}
function setTarget(kind) {
  const name = kind === 'boss' ? '暗影巨人' : (kind === 'elite' ? '荆棘守卫' : '腐叶史莱姆');
  state.target = { kind, name, hp: targetHpFor(kind), maxHp: targetHpFor(kind) };
  state.eliteCursed = kind === 'elite';
}

function damageTarget(amount, source) {
  if (state.target.hp <= 0) return;
  let dmg = Math.max(1, Math.round(amount));
  if (state.eliteCursed && source !== 'child_circle') dmg = Math.round(dmg * CONFIG.WORLD.curseDamageFactor);
  state.target.hp = Math.max(0, state.target.hp - dmg);
  state.stats.damageDealt += dmg;
  pushLog(source, `对${state.target.name}造成 ${dmg} 伤害`);
  if (state.target.hp <= 0) onTargetDefeated();
}

function onTargetDefeated() {
  const w = CONFIG.WORLD, kind = state.target.kind;
  if (kind === 'boss') {
    grantRewards(Math.round(w.mobExp * w.bossMultiplier), Math.round(w.mobGold * w.bossMultiplier), '击败 Boss');
    dropEquip('adult', 2);
    dropEquip('child', 2);
    state.bossActive = false;
    state.bossUnlocked = false;
    state.stats.bossesKilled += 1;
    state.layer += 1;
    state.mobsKilled = 0;
    state.eliteAlive = false;
    state.phase = 'farming';
    state.phaseEndsAt = 0;
    setTarget('mob');
    pushLog('win', `副本推进到 1-${state.layer}！可继续刷怪，或挑战下一层 Boss`);
    return;
  }
  if (kind === 'elite') {
    grantRewards(Math.round(w.mobExp * w.eliteMultiplier), Math.round(w.mobGold * w.eliteMultiplier), '击败精英');
    dropEquip('adult', 1);
    dropEquip('child', 1);
    state.eliteAlive = false;
    state.eliteCursed = false;
    state.stats.elitesKilled += 1;
    setTarget('mob');
    pushLog('sys', '精英已倒下，继续刷小怪');
    return;
  }

  grantRewards(w.mobExp, w.mobGold, '击败小怪');
  state.mobsKilled += 1;
  state.stats.mobsKilled += 1;
  if (Math.random() < w.dropMob) {
    dropEquip(Math.random() < 0.5 ? 'adult' : 'child', 0);
  }
  if (state.mobsKilled >= w.bossAfterMobs && !state.bossUnlocked) {
    state.bossUnlocked = true;
    pushLog('win', `已击杀 ${state.mobsKilled} 只小怪！Boss 关已开放，可选「挑战 Boss」或继续刷怪`);
  }
  if (state.mobsKilled === w.eliteAfterMobs && !state.eliteAlive) {
    state.eliteAlive = true;
    setTarget('elite');
    pushLog('boss', '精英「荆棘守卫」出现！带诅咒，祭祀画圈可清除');
  } else if (!state.eliteAlive) {
    setTarget('mob');
  }
}

function enterIdle(now, extraSec = 0) {
  state.phase = 'idle';
  state.phaseEndsAt = now + (CONFIG.WINDOW.idleSec + extraSec) * 1000;
  pushLog('boss', 'Boss 蓄势中，战士准备输出、祭祀留意读条');
}
function enterTelegraph(now) {
  state.phase = 'telegraph';
  state.phaseEndsAt = now + CONFIG.WINDOW.telegraphSec * 1000;
  pushLog('boss', '读条预告：光圈即将变亮，祭祀准备举臂！');
}
function enterWindow(now) {
  state.phase = 'window';
  state.phaseEndsAt = now + CONFIG.WINDOW.healSec * 1000;
  state.rescue = { active: false, locked: false, lockedAt: 0, endsAt: 0, adultDone: 0, childDone: 0, followNeed: CONFIG.RESCUE.followReps };
  pushLog('boss', '破绽出现！只有祭祀举臂能解围');
  if (!state.stats.voiceCueSuggested) {
    state.stats.voiceCueSuggested = true;
    pushLog('hint', '提示：战士喊一声「宝宝救我」，观察祭祀是否主动响应');
  }
}
function finishRescue(now, full) {
  if (!state.rescue.active) return;
  state.rescue.active = false;
  if (full) {
    healParty(CONFIG.RESCUE.fullHealBonus);
    const gain = CONFIG.COMBO.fullHealGain + (state.level >= 2 ? 1 : 0);
    state.combo = Math.min(CONFIG.COMBO.threshold, state.combo + gain);
    state.comboHoldUntil = now + CONFIG.COMBO.holdSec * 1000;
    pushLog('child', `救场追击完成！额外 +${CONFIG.RESCUE.fullHealBonus} HP，连携 ${state.combo}/${CONFIG.COMBO.threshold}`);
  } else {
    pushLog('hint', '救场追击没补满：破绽已锁住，但连携未增长');
  }
  state.phase = 'recover';
  state.phaseEndsAt = now + CONFIG.WINDOW.recoverSec * 1000;
}
function hitAdult(now) {
  let dmg = Math.min(CONFIG.BOSS.maxHitDamage, 18 + state.misses * 2);
  if (state.dodgeReady) {
    dmg = Math.round(dmg * 0.5);
    state.dodgeReady = false;
    pushLog('adult', '开合跳闪避成功，伤害减半');
  }
  const absorbed = Math.min(state.adult.shield, dmg);
  state.adult.shield -= absorbed;
  damageParty(dmg - absorbed);
  state.misses += 1;
  pushLog('boss', `Boss 重击命中！队伍 -${dmg - absorbed} HP（护盾吸收 ${absorbed}）`);
  if (state.misses >= CONFIG.BOSS.mercyAfterMisses && !state.mercySlowdown) {
    state.mercySlowdown = true;
    pushLog('hint', '已自动降低 Boss 读条频率，避免亲子局崩盘');
  }
  if (state.party.hp <= 0) {
    retreatBoss();
    return;
  }
  state.phase = 'recover';
  state.phaseEndsAt = now + CONFIG.WINDOW.recoverSec * 1000;
}
function retreatBoss() {
  if (!state.bossActive) return;
  state.bossActive = false;
  state.rescue.active = false;
  state.phase = 'farming';
  state.phaseEndsAt = 0;
  state.stats.retreats += 1;
  setTarget('mob');
  pushLog('hint', '已撤退回刷小怪，等级与装备全部保留；建议先强化装备再来挑战');
}
function fireCombo(now) {
  state.combo = 0;
  state.child.shield += CONFIG.COMBO.comboShieldToChild;
  state.stats.comboFired += 1;
  pushLog('combo', '家庭合体技！两人手拉手释放光波');
  damageTarget(CONFIG.COMBO.comboDamage, 'combo');
  if ((state.phase === 'window' || state.phase === 'rescue') && state.bossActive) {
    state.rescue.active = false;
    state.phase = 'recover';
    state.phaseEndsAt = now + CONFIG.WINDOW.recoverSec * 1000;
    pushLog('combo', '合体技顺带震碎破绽，进入喘息');
  }
}

const ACTION_LABEL = { squat: '深蹲', slash: '挥砍', pray: '祈光', arm_raise: '举臂', jump: '开合跳', circle: '画圈' };
const RESCUE_ACTIONS = new Set(['squat', 'slash', 'pray', 'arm_raise', 'jump', 'circle']);

function handleEvent(evt) {
  const now = Date.now();
  const role = evt.role === 'child' ? 'child' : 'adult';
  const action = evt.action;
  const ratio = ratioOf(evt.amplitudeRatio);
  if (!checkCooldown(now, role)) return;
  if (!hasSkill(role, action)) {
    pushLog('hint', `${role === 'adult' ? '战士' : '祭祀'}尚未解锁「${ACTION_LABEL[action] || action}」，继续升级解锁新动作`);
    return;
  }

  const s = state[role];
  state.stats[role === 'adult' ? 'adultActions' : 'childActions'] += 1;
  s.workReps += 1;

  // 技能 CD：冷却中仍照常计入运动量，只是不触发技能特效与高额效果
  // 合体技接招靠满连携天然限频，不吃普通挥砍 CD（同举臂解围）
  const comboReady = role === 'adult' && action === 'slash'
    && state.bossActive && state.combo >= CONFIG.COMBO.threshold && now < state.comboHoldUntil;
  const left = comboReady ? 0 : skillCdLeft(now, role, action);
  if (left > 0) {
    pushLog('hint', `${ACTION_LABEL[action] || action}冷却中 ${left}s，动作已计入运动量`);
    return;
  }
  if (!comboReady && CONFIG.SKILL_CD[action] > 0) state.skillCd[role][action] = now + CONFIG.SKILL_CD[action] * 1000;

  // 两段式救场的「救场追击」：双方各补满规定次数才拿全额连携，运动量仍对等
  if (state.rescue.active && RESCUE_ACTIONS.has(action)) {
    if (role === 'adult') state.rescue.adultDone += 1;
    else state.rescue.childDone += 1;
    if (state.rescue.adultDone >= state.rescue.followNeed && state.rescue.childDone >= state.rescue.followNeed) {
      finishRescue(now, true);
    }
  }

  if (role === 'adult') {
    if (action === 'squat') {
      s.chargeReps += 1;
      pushLog('adult', `深蹲蓄力 ${s.chargeReps}/${CONFIG.ACTION.squatReps}（幅度 ${ratio.toFixed(2)}）`);
      if (s.chargeReps >= CONFIG.ACTION.squatReps) pushLog('adult', '蓄力完成，下一次挥砍增伤');
      return;
    }
    if (action === 'slash') {
      state.fx.lastAdultAttackAt = now;
      if (s.staminaDebt >= CONFIG.ACTION.staminaMax) {
        pushLog('hint', '体力债满，原地踏步喘息 3 秒');
        s.restingUntil = now + 3000;
        return;
      }
      if (now < s.restingUntil) { pushLog('hint', '喘息中，稍等再出招'); return; }
      const charged = s.chargeReps > 0;
      const multiplier = charged ? (1 + CONFIG.ACTION.squatChargePerRep * CONFIG.ACTION.squatReps) : 1;
      const heavy = state.level >= 2 ? 1.3 : 1;
      s.chargeReps = 0;
      s.staminaDebt = Math.min(CONFIG.ACTION.staminaMax, s.staminaDebt + CONFIG.ACTION.staminaPerAttack);
      damageTarget(CONFIG.ACTION.slashBaseDamage * ratio * multiplier * heavy * roleMul('adult'), 'adult');
      if (state.bossActive && state.combo >= CONFIG.COMBO.threshold && now < state.comboHoldUntil) fireCombo(now);
      return;
    }
    if (action === 'jump') { state.dodgeReady = true; pushLog('adult', '开合跳闪避就绪，下次重击伤害减半'); return; }
    if (action === 'circle') { damageTarget(CONFIG.ACTION.slashBaseDamage * 1.2 * ratio * roleMul('adult'), 'adult_circle'); return; }
    if (state.bossActive && state.phase === 'window') pushLog('hint', '破绽期战士无法自我解围，快喊祭祀帮忙！');
    return;
  }

  // 祭祀
  const inWindow = state.bossActive && state.phase === 'window' && now <= state.phaseEndsAt;
  const tsInWindow = state.bossActive && state.phase === 'window' && (Number(evt.eventTimestampMs) || now) <= state.phaseEndsAt;
  const validWindow = inWindow || tsInWindow;

  if (action === 'squat') {
    s.chargeReps += 1;
    pushLog('child', `深蹲蓄能 ${s.chargeReps}/${CONFIG.ACTION.squatReps}（幅度 ${ratio.toFixed(2)}）`);
    if (s.chargeReps >= CONFIG.ACTION.squatReps) pushLog('child', '蓄能完成，下一次祈光增强');
    return;
  }
  if (action === 'pray') {
    state.fx.lastChildCastAt = now;
    const charged = s.chargeReps > 0;
    const mul = charged ? (1 + CONFIG.ACTION.squatChargePerRep * CONFIG.ACTION.squatReps) : 1;
    s.chargeReps = 0;
    const heal = Math.round(CONFIG.ACTION.prayBaseHeal * ratio * mul * roleMul('child'));
    healParty(heal);
    damageTarget(CONFIG.ACTION.prayBaseDamage * ratio * mul * roleMul('child'), 'child_pray');
    pushLog('child', `祈光：队伍 +${heal} HP，并对${state.target.name}造成小额伤害`);
    return;
  }
  if (action === 'arm_raise') {
    state.fx.lastArmRaiseAt = now;
    state.fx.lastChildCastAt = now;
    if (validWindow && !state.rescue.locked) {
      state.rescue.locked = true;
      state.rescue.active = true;
      state.rescue.lockedAt = now;
      state.rescue.endsAt = now + CONFIG.RESCUE.followSec * 1000;
      state.rescue.adultDone = 0;
      state.rescue.childDone = 0;
      healParty(CONFIG.RESCUE.lockHeal);
      s.healCount += 1;
      state.stats.windowHeals += 1;
      state.phase = 'rescue';
      state.phaseEndsAt = state.rescue.endsAt;
      pushLog('child', `救到爸爸/妈妈了！破绽已锁住 +${CONFIG.RESCUE.lockHeal} HP，两人各补 ${CONFIG.RESCUE.followReps} 下动作拿全额连携`);
    } else {
      const heal = Math.round(CONFIG.CAST.outsideHealAmount * ratio);
      healParty(heal);
      state.stats.outsideHeals += 1;
      pushLog('child', `窗外祈光：半额 +${heal} HP（Boss 光圈变亮时举手才能解围并攒连携）`);
    }
    return;
  }
  if (action === 'jump') {
    state.adult.shield += CONFIG.CAST.shieldFromJump;
    pushLog('child', `开合跳疾走：队伍 +${CONFIG.CAST.shieldFromJump} 护盾`);
    return;
  }
  if (action === 'circle') {
    if (state.eliteCursed) {
      state.eliteCursed = false;
      pushLog('child', '画圈清诅咒：精英减伤已解除！');
    }
    state.combo = Math.min(CONFIG.COMBO.threshold, state.combo + CONFIG.COMBO.circleGain);
    state.comboHoldUntil = now + CONFIG.COMBO.holdSec * 1000;
    damageTarget(CONFIG.ACTION.prayBaseDamage * 1.5 * ratio * roleMul('child'), 'child_circle');
    pushLog('child', `画圈：连携 ${state.combo}/${CONFIG.COMBO.threshold}`);
  }
}

function bossAction(action) {
  const now = Date.now();
  if (action === 'challenge') {
    if (!state.bossUnlocked || state.bossActive) return false;
    state.bossActive = true;
    state.rescue = { active: false, locked: false, lockedAt: 0, endsAt: 0, adultDone: 0, childDone: 0, followNeed: CONFIG.RESCUE.followReps };
    state.skillCd = { adult: {}, child: {} };
    setTarget('boss');
    state.phase = 'idle';
    state.phaseEndsAt = now + CONFIG.WINDOW.idleSec * 1000;
    state.misses = 0;
    pushLog('boss', 'Boss 挑战开始！暗影巨人登场');
    return true;
  }
  if (action === 'retreat') { retreatBoss(); return true; }
  return false;
}

function equipAction(body) {
  if (body.action === 'enhance') {
    const role = body.role === 'child' ? 'child' : 'adult';
    if (state.gold < CONFIG.WORLD.goldPerEnhance) { pushLog('hint', '金币不足，先回去刷小怪'); return false; }
    state.gold -= CONFIG.WORLD.goldPerEnhance;
    state[role].enhance += 1;
    pushLog(role, `装备强化至 +${state[role].enhance}，伤害/治疗 +${Math.round(state[role].enhance * CONFIG.WORLD.enhanceBonus * 100)}%`);
    return true;
  }
  return false;
}

function tick() {
  const now = Date.now();
  state.adult.staminaDebt = Math.max(0, state.adult.staminaDebt - CONFIG.ACTION.restRecoveryPerSec * 0.1);
  if (state.combo > 0 && now > state.comboHoldUntil) {
    state.combo = Math.max(0, state.combo - 1);
    state.comboHoldUntil = now + CONFIG.COMBO.holdSec * 1000;
  }
  if (state.rescue.active && now >= state.rescue.endsAt) finishRescue(now, false);
  // 小怪只在玩家持续运动的活跃窗口内反击；停手看说明时不掉血，避免空转消耗与兜底刷屏
  const activeRecently = Math.max(state.lastActionAt.adult, state.lastActionAt.child) > now - 8000;
  if (!state.bossActive && now >= state.nextMobAttackAt) {
    state.nextMobAttackAt = now + CONFIG.MOB_ATTACK.intervalSec * 1000;
    if (activeRecently && state.target.hp > 0) {
      const isElite = state.eliteAlive;
      state.fx.lastMobAttackAt = now;
      damageParty(isElite ? CONFIG.MOB_ATTACK.eliteDamage : CONFIG.MOB_ATTACK.mobDamage);
      pushLog(isElite ? 'boss' : 'mob', `${isElite ? '精英' : '小怪'}反击！队伍 -${isElite ? CONFIG.MOB_ATTACK.eliteDamage : CONFIG.MOB_ATTACK.mobDamage} HP`);
    }
  }
  if (state.bossActive && state.phase !== 'result' && now >= state.phaseEndsAt) {
    if (state.phase === 'idle') enterTelegraph(now);
    else if (state.phase === 'telegraph') enterWindow(now);
    else if (state.phase === 'window') hitAdult(now);
    else if (state.phase === 'rescue') finishRescue(now, false);
    else if (state.phase === 'recover') enterIdle(now, state.mercySlowdown ? 1.5 : 0);
  }
  publish();
}

function sendJson(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; if (raw.length > 65536) req.destroy(); });
    req.on('end', () => { try { resolve(raw ? JSON.parse(raw) : {}); } catch (_) { reject(new Error('bad json')); } });
    req.on('error', reject);
  });
}
function localIPs() {
  const os = require('os');
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const item of list) if (item.family === 'IPv4' && !item.internal) out.push(item.address);
  }
  return out;
}
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml'
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const p = url.pathname;
  try {
    if (p === '/api/config' && req.method === 'GET') return sendJson(res, 200, { config: CONFIG, ips: localIPs(), port: PORT });
    if (p === '/api/state' && req.method === 'GET') return sendJson(res, 200, snapshot());
    if (p === '/api/join' && req.method === 'POST') {
      const body = await readBody(req);
      const role = body.role === 'child' ? 'child' : (body.role === 'adult' ? 'adult' : 'host');
      const id = `c${nextClientId++}`;
      clients.set(id, { id, role, res: null });
      pushLog('sys', `${role === 'adult' ? '战士' : role === 'child' ? '祭祀' : '大屏'}已连接`);
      publish();
      return sendJson(res, 200, { clientId: id, role });
    }
    if (p === '/api/stream' && req.method === 'GET') {
      let clientId = url.searchParams.get('clientId');
      let tempClient = false;
      if (clientId && clients.has(clientId)) clients.get(clientId).res = res;
      else { clientId = `s${nextClientId++}`; clients.set(clientId, { id: clientId, role: 'screen', res }); tempClient = true; }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no'
      });
      res.write(`event: snapshot\ndata: ${JSON.stringify(snapshot())}\n\n`);
      req.on('close', () => {
        if (tempClient) clients.delete(clientId);
        else if (clients.has(clientId)) clients.get(clientId).res = null;
      });
      return;
    }
    if (p === '/api/calibrate' && req.method === 'POST') {
      const body = await readBody(req);
      const peak = Math.max(0.2, Number(body.peak) || 1.0);
      if (body.role === 'child') { state.child.peak = peak; state.child.calibrated = true; }
      else { state.adult.peak = peak; state.adult.calibrated = true; }
      pushLog(body.role, `个人幅度标定完成，峰值 ${peak.toFixed(2)}（动作次数仍与队友对等）`);
      publish();
      return sendJson(res, 200, { ok: true, peak });
    }
    if (p === '/api/event' && req.method === 'POST') {
      handleEvent(await readBody(req));
      publish();
      return sendJson(res, 200, { ok: true });
    }
    if (p === '/api/boss' && req.method === 'POST') {
      const body = await readBody(req);
      const ok = bossAction(body.action);
      publish();
      return sendJson(res, 200, { ok });
    }
    if (p === '/api/equip' && req.method === 'POST') {
      const ok = equipAction(await readBody(req));
      publish();
      return sendJson(res, 200, { ok });
    }
    if (p === '/api/reset' && req.method === 'POST') {
      Object.assign(state, freshState());
      pushLog('sys', '已重置新一局');
      publish();
      return sendJson(res, 200, { ok: true });
    }
    const filePath = path.join(PUBLIC_DIR, p === '/' ? 'index.html' : p);
    if (!filePath.startsWith(PUBLIC_DIR)) return sendJson(res, 403, { error: 'forbidden' });
    if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      return fs.createReadStream(filePath).pipe(res);
    }
    return sendJson(res, 404, { error: 'not found' });
  } catch (_) { return sendJson(res, 400, { error: 'bad request' }); }
});

setInterval(tick, 100);
server.listen(PORT, () => {
  const ips = localIPs();
  console.log('亲子动作协作 · 小世界服务已启动');
  console.log(`本机: http://127.0.0.1:${PORT}`);
  for (const ip of ips) console.log(`局域网: http://${ip}:${PORT}`);
  console.log('平板横屏: /host.html  战士: /player.html?role=adult  祭祀: /player.html?role=child');
});

module.exports = { CONFIG, handleEvent, bossAction, equipAction, state, snapshot, freshState, expNeed };
