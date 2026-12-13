/**
 * Preflop GTO Advisor — CDP版
 *
 * 使い方:
 *   1. Chromeを以下コマンドで起動（既存Chromeを終了してから）
 *      /Applications/Google\ Chrome.app/Contents/MacOS/Google\ Chrome \
 *        --remote-debugging-port=9222 --user-data-dir=/tmp/chrome-cdp
 *
 *   2. 対象サイトを開く
 *
 *   3. このスクリプトを実行
 *      node gto_cdp.mjs
 */

import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import path from 'path';
import { spawn } from 'child_process';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ============================================================
// RANGE DATA
// ============================================================
const RANGES = require('./gto_ranges_bundle.json');

// ============================================================
// CONSTANTS
// ============================================================
const log = (...args) => console.log(...args);

const RANK_ORDER = ['2','3','4','5','6','7','8','9','T','J','Q','K','A'];
const ACTION_LABEL = { fold: 'フォールド', call: 'コール', raise: 'レイズ/3bet', raise_large: 'レイズ(3bb)' };
const ACTION_COLOR = { fold: '#64748b', call: '#22c55e', raise: '#ef4444', raise_large: '#ef4444' };
const CDP_HOST = 'localhost';
const CDP_PORT = 9222;
const TARGET_URL = 'tenfour';
const POLL_MS = 1500;

// ============================================================
// HAND UTILITIES
// ============================================================
function normSuit(s) {
  if (s.includes('♠')) return 's';
  if (s.includes('♥')) return 'h';
  if (s.includes('♦')) return 'd';
  if (s.includes('♣')) return 'c';
  return null;
}

function normRank(r) { return r === '10' ? 'T' : r; }

function toHandKey(r1, s1, r2, s2) {
  const i1 = RANK_ORDER.indexOf(r1), i2 = RANK_ORDER.indexOf(r2);
  if (i1 === i2) return r1 + r2;
  const [hi, lo, hiS, loS] = i1 > i2 ? [r1,r2,s1,s2] : [r2,r1,s2,s1];
  return hi + lo + (hiS === loS ? 's' : 'o');
}

function posKey(pos, ctx) {
  const p = pos.toUpperCase();
  if ((p === 'HJ' || p === 'MP') && (ctx === '3bet' || ctx === '4bet')) return 'mp';
  return p.toLowerCase();
}

function getRangeKey(myPos, raises) {
  const me = myPos.toUpperCase();
  const PF_ORDER = ['UTG','HJ','MP','CO','BTN','SB','BB'];
  const myIdx = PF_ORDER.indexOf(me);

  if (raises.length === 0) {
    if (me === 'BB') return null;
    return '100bb_rfi_' + posKey(me, 'rfi');
  }
  if (raises.length === 1) {
    const raiserIdx = PF_ORDER.indexOf(raises[0].pos);
    if (raiserIdx > myIdx) {
      // 自分が先にオープン済み → 後ろから3bet
      const k = 'vs3bet_' + posKey(me, '3bet') + '_vs_' + posKey(raises[0].pos, '3bet');
      return (k in RANGES) ? k : null;
    } else {
      // 自分より前がオープン → vs open
      if (raises[0].pos === me) return null;
      const k = 'vs_' + posKey(raises[0].pos, 'open') + '_' + posKey(me, 'open');
      return (k in RANGES) ? k : null;
    }
  }
  if (raises.length === 2) {
    const [open, threebet] = raises;
    // 両方他プレイヤーのバッジが見えている場合: 自分が3bet済みで4betを受けた
    if (open.pos !== me && threebet.pos !== me) {
      const k = 'vs4bet_' + posKey(me, '4bet') + '_vs_' + posKey(open.pos, '4bet');
      return (k in RANGES) ? k : null;
    }
    if (open.pos === me) {
      const k = 'vs3bet_' + posKey(me, '3bet') + '_vs_' + posKey(threebet.pos, '3bet');
      return (k in RANGES) ? k : null;
    }
    return null;
  }
  if (raises.length >= 3) {
    const [, threebet, fourbet] = raises;
    if (threebet.pos === me) {
      const k = 'vs4bet_' + posKey(me, '4bet') + '_vs_' + posKey(fourbet.pos, '4bet');
      return (k in RANGES) ? k : null;
    }
    return null;
  }
  return null;
}

function pickAction(freqs) {
  let r = Math.random();
  for (const [act, f] of Object.entries(freqs).sort((a, b) => b[1] - a[1])) {
    r -= f;
    if (r <= 0) return act;
  }
  return Object.keys(freqs)[0];
}

function lookupGTO(hand, rangeKey) {
  const range = RANGES[rangeKey];
  if (!range) return null;
  const hd = range.h[hand];
  if (!hd) return null;
  let best = null, maxF = 0;
  for (const [act, f] of Object.entries(hd)) {
    if (f > maxF) { maxF = f; best = act; }
  }
  return { best, freqs: hd, scenario: range.sc };
}

// ============================================================
// CDP CLIENT (Node.js 24 built-in WebSocket)
// ============================================================
async function getTargets() {
  const res = await fetch(`http://${CDP_HOST}:${CDP_PORT}/json`);
  return res.json();
}

function createSession(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const pending = new Map();
    let nextId = 1;

    ws.addEventListener('open', () => resolve({
      send(method, params = {}) {
        return new Promise((res, rej) => {
          const id = nextId++;
          pending.set(id, { res, rej });
          ws.send(JSON.stringify({ id, method, params }));
        });
      },
      close() { ws.close(); }
    }));

    ws.addEventListener('message', ({ data }) => {
      const msg = JSON.parse(data);
      if (msg.id && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) rej(new Error(msg.error.message));
        else res(msg.result);
      }
    });

    ws.addEventListener('error', reject);
  });
}

// ============================================================
// DOM読み取り（CDP経由でページ内JSを実行）
// ============================================================
// 自分のターン判定。条件を複数組み合わせる:
// - ボタン文言にはショートカット表示が付く（"FoldF", "Call1bbSpc", "Raise2bbEnt"）ため前方一致
// - ターン前は "Fast FoldF" だけがあり、Fold前方一致にも Call/Raise にも当たらない
// - クラスは call/raise のみ見る（fold クラスは Fast Fold にも付いている可能性があり単独では使わない）
// - 非表示ボタン（他テーブルのDOM等）は getClientRects で除外する
const HAS_TURN_JS = `
(function() {
  const btns = Array.from(document.querySelectorAll('button'))
    .filter(btn => !btn.closest('.seat-anchor') && btn.getClientRects().length > 0);
  const texts = btns.map(btn => btn.textContent.trim());
  const hasFold = texts.some(t => /^Fold/.test(t));
  const hasCallOrRaise = texts.some(t => /^(Call|Raise|Check|Bet)/.test(t));
  const hasActionClass = btns.some(btn =>
    btn.classList.contains('game-action-btn--call') ||
    btn.classList.contains('game-action-btn--raise'));
  return hasActionClass || (hasFold && hasCallOrRaise);
})()
`;

const READ_STATE_JS = `
(function() {
  const anchor = document.querySelector('.seat-anchor--bottom-center');
  if (!anchor) return { error: 'no anchor' };

  // ポジションバッジの色は卓種別で変わる（通常: bg-emerald-500 / expert: bg-pink-500 等）ため、
  // 色クラスではなくテキストで判定する
  const POSITION_RE = /^(UTG|HJ|MP|CO|BTN|SB|BB)$/;
  const getPosition = (seat) => {
    const el = Array.from(seat.querySelectorAll('.seat-info-box span'))
      .find(sp => POSITION_RE.test(sp.textContent.trim().toUpperCase()));
    return el ? el.textContent.trim().toUpperCase() : null;
  };
  const pos = getPosition(anchor);

  const stack = anchor.querySelector('.seat-card-stack');
  const cards = [];
  if (stack) {
    stack.querySelectorAll('.animate-card-deal').forEach(wrap => {
      const inner = wrap.querySelector('span[style*="background-color"]');
      if (!inner) return;
      const spans = inner.querySelectorAll('span');
      let suitTxt = '', rankTxt = '';
      spans.forEach(sp => {
        const t = sp.textContent.trim();
        if (/[♠♥♦♣]/.test(t)) suitTxt = t;
        else if (/^([2-9TJQKA]|10)$/.test(t)) rankTxt = t;
      });
      if (suitTxt && rankTxt) cards.push({ suit: suitTxt, rank: rankTxt });
    });
  }

  const badges = [];
  document.querySelectorAll('.seat-anchor:not(.seat-anchor--bottom-center)').forEach(seat => {
    const badge = seat.querySelector('.seat-floating-layer .animate-action-pop');
    const p2 = getPosition(seat);
    if (badge && p2) {
      badges.push({ pos: p2, text: badge.textContent.trim() });
    }
  });

  // コミュニティカードが3枚以上出ていたらフロップ以降（誤検知防止で>=3）
  const boardCards = document.querySelectorAll('.table-center span[style*="background-color"]');
  const isPostflop = boardCards.length >= 3;

  const hasTurn = ${HAS_TURN_JS};

  const hasBetSize = Array.from(document.querySelectorAll('*'))
    .some(el => el.childElementCount === 0 && /^(2\.5|3)(bb)?$/i.test(el.textContent.trim()));

  return { pos, cards, badges, isPostflop, hasTurn, hasBetSize };
})()
`;

// ============================================================
// ステータスパネル（待機中など）
// ============================================================
function injectStatusPanel(msg) {
  return `(function() {
  let el = document.getElementById('gto-cdp-panel');
  if (!el) {
    el = document.createElement('div');
    el.id = 'gto-cdp-panel';
    el.style.cssText = [
      'position:fixed','bottom:12px','right:12px',
      'z-index:2147483647',
      'background:rgba(3,7,18,0.93)',
      'border:1px solid rgba(255,255,255,0.18)',
      'border-radius:16px','padding:20px 24px',
      'color:#e2e8f0','font-family:system-ui,sans-serif',
      'font-size:18px','min-width:450px','max-width:570px',
      'backdrop-filter:blur(6px)',
      'box-shadow:0 4px 20px rgba(0,0,0,0.6)',
      'user-select:none','pointer-events:none',
    ].join(';');
    document.body.appendChild(el);
  }
  el.innerHTML = '<div style="font-size:20px;color:#64748b">' + ${JSON.stringify(msg)} + '</div>';
})()`;
}

// ============================================================
// レンジチャート（13×13グリッド）
// ============================================================
function buildRangeChart(rangeKey, currentHand) {
  if (!rangeKey || !RANGES[rangeKey]) {
    return `<div style="font-size:13px;color:#475569;margin-bottom:12px;padding:8px 0">レンジデータなし（このシナリオは未収録）</div>`;
  }
  const range = RANGES[rangeKey];
  const CHART_RANKS = ['A','K','Q','J','T','9','8','7','6','5','4','3','2'];
  const lbl = r => `<div style="width:26px;height:16px;display:flex;align-items:center;justify-content:center;font-size:10px;color:#64748b;flex-shrink:0">${r}</div>`;
  const topRow = `<div style="display:flex;gap:1px;margin-left:21px">${CHART_RANKS.map(lbl).join('')}</div>`;
  const rows = CHART_RANKS.map((r1, i) => {
    const cells = CHART_RANKS.map((r2, j) => {
      const hand = i === j ? r1 + r1 : i < j ? r1 + r2 + 's' : r2 + r1 + 'o';
      const hd = range.h?.[hand];
      const isCur = hand === currentHand;
      let bg;
      if (!hd || (hd.fold || 0) >= 0.999) {
        bg = '#1e293b';
      } else {
        const rf = Math.round(((hd.raise || 0) + (hd.raise_large || 0)) * 100);
        const cf = Math.round((hd.call || 0) * 100);
        bg = `linear-gradient(to bottom,#ef4444 ${rf}%,#22c55e ${rf}% ${rf+cf}%,#1e293b ${rf+cf}% 100%)`;
      }
      const ex = isCur ? 'outline:2px solid #fff;outline-offset:-2px;position:relative;z-index:1;' : '';
      return `<div style="width:26px;height:26px;flex-shrink:0;background:${bg};${ex}"></div>`;
    }).join('');
    return `<div style="display:flex;gap:1px;align-items:center">${lbl(r1)}${cells}</div>`;
  }).join('');
  return `<div style="display:flex;flex-direction:column;gap:1px;margin-bottom:14px">${topRow}${rows}</div>`;
}

// ============================================================
// オーバーレイ注入（CDP経由）
// ============================================================
function buildInjectJS(hand, myPos, gto, rangeKey, vsLabel, isBBOption, pickedAction) {
  const chartHtml = buildRangeChart(rangeKey, hand);
  const subline = `<div style="font-size:16px;color:#64748b;margin-bottom:6px">${myPos}${vsLabel ? ' · ' + vsLabel : ''}</div>`;
  const defaultAction = isBBOption
    ? `<div style="font-size:36px;font-weight:800;color:#94a3b8">▶ 待機中</div>`
    : `<div style="font-size:36px;font-weight:800;color:#64748b">▶ フォールド</div>`;
  const content = gto
    ? chartHtml + buildContent(hand, myPos, gto, vsLabel, pickedAction)
    : `${chartHtml}${subline}
       <div style="font-size:30px;font-weight:800;margin-bottom:8px">${hand || '??'}</div>
       ${defaultAction}`;

  return `
(function() {
  let el = document.getElementById('gto-cdp-panel');
  if (!el) {
    el = document.createElement('div');
    el.id = 'gto-cdp-panel';
    el.style.cssText = [
      'position:fixed','bottom:12px','right:12px',
      'z-index:2147483647',
      'background:rgba(3,7,18,0.93)',
      'border:1px solid rgba(255,255,255,0.18)',
      'border-radius:16px','padding:20px 24px',
      'color:#e2e8f0','font-family:system-ui,sans-serif',
      'font-size:18px','min-width:450px','max-width:570px',
      'backdrop-filter:blur(6px)',
      'box-shadow:0 4px 20px rgba(0,0,0,0.6)',
      'user-select:none','pointer-events:none',
    ].join(';');
    document.body.appendChild(el);
  }
  el.innerHTML = ${JSON.stringify(content)};
})()`;
}

function buildContent(hand, myPos, gto, vsLabel, pickedAction) {
  const picked = pickedAction || gto.best;
  const col = ACTION_COLOR[picked] || '#fff';
  const label = ACTION_LABEL[picked] || picked;

  const bars = Object.entries(gto.freqs)
    .sort((a, b) => b[1] - a[1])
    .map(([act, freq]) => {
      const pct = Math.round(freq * 100);
      const c = ACTION_COLOR[act] || '#94a3b8';
      const isPicked = act === picked;
      const bold = isPicked ? 'font-weight:700;' : 'opacity:0.7;';
      const marker = isPicked ? ' ◀' : '';
      return `<div style="display:flex;align-items:center;gap:10px;font-size:18px;${bold}">
  <span style="color:${c};min-width:100px">${ACTION_LABEL[act] || act}${marker}</span>
  <div style="flex:1;height:6px;background:rgba(255,255,255,0.1);border-radius:3px">
    <div style="width:${pct}%;height:100%;background:${c};border-radius:3px"></div>
  </div>
  <span style="color:#94a3b8;font-size:17px;min-width:40px;text-align:right">${pct}%</span>
</div>`;
    }).join('');

  return `<div style="font-size:16px;color:#64748b;margin-bottom:6px">${myPos} · ${vsLabel || gto.scenario}</div>
<div style="font-size:30px;font-weight:800;margin-bottom:8px">${hand}</div>
<div style="font-size:36px;font-weight:800;color:${col};margin-bottom:14px">▶ ${label}</div>
<div style="display:flex;flex-direction:column;gap:10px;border-top:1px solid rgba(255,255,255,0.08);padding-top:12px">${bars}</div>`;
}

// ============================================================
// MAIN
// ============================================================
// CDP trusted key event（フォーカス不要）
async function cdpKey(session, key, code, vk, text = '') {
  const base = { key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers: 0 };
  await session.send('Input.dispatchKeyEvent', { ...base, type: 'rawKeyDown' });
  if (text) await session.send('Input.dispatchKeyEvent', { ...base, type: 'char', text });
  await session.send('Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
}

let lastHand = null;
let lastAutoKey = null;
let lastPickedAction = null;
let turnSoundTimer = null;
let turnSoundFiredForHand = null;
let lastHasTurn = false;

// fold dedup
let foldFiredForKey = null;
// open state machine
let openState = 'idle'; // 'idle' | 'pressed_3' | 'done'
let openForKey = null;
let openPressedAt = 0;
// フロップ初回ターン通知
let flopSoundFired = false;

function playTurnSound() {
  spawn('afplay', ['/System/Library/Sounds/Ping.aiff'], { stdio: 'ignore' });
}

function scheduleTurnSound(handKey, session) {
  if (turnSoundFiredForHand === handKey) return;
  if (turnSoundTimer) { clearTimeout(turnSoundTimer); turnSoundTimer = null; }
  turnSoundFiredForHand = handKey;
  turnSoundTimer = setTimeout(async () => {
    try {
      // 発火時点の DOM を直接確認（ポーリングの遅延を受けない）
      const r = await session.send('Runtime.evaluate', {
        expression: HAS_TURN_JS,
        returnByValue: true,
      });
      if (r?.result?.value === true) { playTurnSound(); log('  [音] 発火'); }
      else { log('  [音] キャンセル（アクション済み）'); }
    } catch(e) {}
  }, 2500);
}

function cancelTurnSound() {
  if (turnSoundTimer) { clearTimeout(turnSoundTimer); turnSoundTimer = null; }
}

async function poll(session) {
  try {
    const result = await session.send('Runtime.evaluate', {
      expression: READ_STATE_JS,
      returnByValue: true,
      awaitPromise: false,
    });

    const state = result?.result?.value;
    if (!state || state.error) {
      process.stdout.write(`\r⏳ テーブル待機中... (${state?.error || 'no state'})   `);
      await session.send('Runtime.evaluate', { expression: injectStatusPanel('⏳ テーブル待機中'), returnByValue: false });
      return;
    }

    // フロップ以降は処理停止（パネルはそのまま）
    if (state.isPostflop) {
      process.stdout.write(`\r🂠 フロップ以降 - 停止中   `);
      // フロップ初回ターンのみ通知音
      if (!flopSoundFired && state.hasTurn && !lastHasTurn) {
        flopSoundFired = true;
        scheduleTurnSound('flop|' + (lastHand || ''), session);
      }
      lastHasTurn = state.hasTurn;
      return;
    }

    const { pos, cards, badges } = state;
    if (!pos || cards.length < 2) {
      process.stdout.write(`\r⏳ カード待機中... pos=${pos} cards=${cards?.length}   `);
      await session.send('Runtime.evaluate', { expression: injectStatusPanel('⏳ カード待機中'), returnByValue: false });
      return;
    }

    const [c1, c2] = cards;
    const s1 = normSuit(c1.suit), s2 = normSuit(c2.suit);
    const r1 = normRank(c1.rank), r2 = normRank(c2.rank);
    if (!s1 || !s2) { process.stdout.write(`\rスート読み取り失敗: ${JSON.stringify(cards)}   `); return; }

    const hand = toHandKey(r1, s1, r2, s2);
    const PF_ORDER = ['UTG','HJ','MP','CO','BTN','SB','BB'];
    const raises = badges
      .filter(b => /raise|all.?in/i.test(b.text))
      .map(b => ({ pos: b.pos }))
      .sort((a, b) => PF_ORDER.indexOf(a.pos) - PF_ORDER.indexOf(b.pos));

    const rangeKey = getRangeKey(pos.toUpperCase(), raises);
    const gto = rangeKey ? lookupGTO(hand, rangeKey) : null;

    // vs表示ラベル
    const isBBOption = pos.toUpperCase() === 'BB' && raises.length === 0;
    const vsLabel = isBBOption ? 'BB オプション'
      : raises.length === 0 ? 'RFI'
      : raises.length === 1 ? `vs ${raises[0].pos}`
      : raises.length === 2 ? `vs ${raises[0].pos} open / ${raises[1].pos} 3bet`
      : `vs ${raises[1].pos} 3bet / ${raises[2].pos} 4bet`;

    // ハンドが変わったら抽選しなおす
    const autoKey = `${hand}|${rangeKey}`;
    if (hand !== lastHand) {
      lastHand = hand;
      lastAutoKey = null;
      lastPickedAction = null;
      foldFiredForKey = null;
      openState = 'idle';
      openForKey = null;
      cancelTurnSound();
      turnSoundFiredForHand = null;
      lastHasTurn = false;
      flopSoundFired = false;
    }

    if (lastAutoKey !== autoKey) {
      lastAutoKey = autoKey;
      lastPickedAction = gto ? pickAction(gto.freqs) : 'fold';
      // シナリオ変化時はターン検知をリセット（BBオプション→レイズ対応 等）
      cancelTurnSound();
      turnSoundFiredForHand = null;
      lastHasTurn = false;
      const rec = gto ? `${ACTION_LABEL[gto.best]} (${Math.round((gto.freqs[gto.best] || 0) * 100)}%) → 抽選: ${ACTION_LABEL[lastPickedAction] || lastPickedAction}` : 'フォールド';
      log(`\n[${pos}] ${hand} ${vsLabel} → ${rec}`);
      if (gto) {
        for (const [act, freq] of Object.entries(gto.freqs).sort((a,b)=>b[1]-a[1])) {
          log(`  ${(ACTION_LABEL[act]||act).padEnd(12)} ${Math.round(freq*100)}%`);
        }
      }
    }

    // false→true のエッジでのみスケジュール（常時 true の誤検知を防ぐ）
    if (state.hasTurn && !lastHasTurn) {
      log(`  [音] ターン検知 → スケジュール (hasTurn=${state.hasTurn} lastHasTurn=${lastHasTurn})`);
      scheduleTurnSound(autoKey, session);
    }
    lastHasTurn = state.hasTurn;

    const HIGH = new Set(['Q','K','A']);
    const bothHigh = hand.length >= 2 && ((HIGH.has(hand[0]) && HIGH.has(hand[1])) || /^AJ/.test(hand));
    const chosen = lastPickedAction ?? (gto ? gto.best : 'fold');
    const isRFI = !!rangeKey?.startsWith('100bb_rfi_');
    const shouldFoldOnce = !isBBOption && !bothHigh && chosen === 'fold';
    const shouldOpen = isRFI && /^raise/.test(chosen);

    // ---- CDP trusted key events（フォーカス不要）----

    // 自動 fold
    if (shouldFoldOnce && foldFiredForKey !== autoKey) {
      foldFiredForKey = autoKey;
      await cdpKey(session, 'f', 'KeyF', 70, 'f');
      log(`  → 自動フォールド発火`);
    }

    // 自動 open（RFI のみ）
    if (shouldOpen) {
      if (openForKey !== autoKey) { openState = 'idle'; openForKey = autoKey; }

      if (openState === 'idle' && state.hasTurn && raises.length === 0) {
        openState = 'done';
        await cdpKey(session, '3', 'Digit3', 51, '3');
        log(`  → '3' 発火`);
        // セッションをキャプチャして 1.5 秒後に Enter
        const _sess = session;
        setTimeout(async () => {
          await cdpKey(_sess, 'Enter', 'Enter', 13).catch(() => {});
          log(`  → Enter 発火`);
        }, 1000);
      }
    } else {
      // RFI でなくなった（他のレイズが入った等）→ リセット
      if (openForKey === autoKey && openState !== 'idle') {
        openState = 'idle';
      }
    }

    // ページにオーバーレイ注入
    await session.send('Runtime.evaluate', {
      expression: buildInjectJS(hand, pos.toUpperCase(), gto, rangeKey, vsLabel, isBBOption, lastPickedAction),
      returnByValue: false,
    });

  } catch (e) {
    process.stdout.write(`\rエラー: ${e.message}   `);
  }
}

async function main() {
  log('🃏 Preflop GTO Advisor (CDP mode)');
  log(`📡 Chrome CDP: http://${CDP_HOST}:${CDP_PORT}`);
  log('');

  let session = null;
  let timer = null;

  async function connect() {
    try {
      const targets = await getTargets();
      const target = targets.find(t => t.type === 'page' && t.url.includes(TARGET_URL));

      if (!target) {
        process.stdout.write(`\r⏳ ${TARGET_URL} のタブを待機中...   `);
        return;
      }

      // 既存セッションが生きていれば再接続しない
      if (session) {
        try {
          await session.send('Runtime.evaluate', { expression: '1', returnByValue: true });
          return;
        } catch {
          try { session.close(); } catch {}
        }
      }
      session = await createSession(target.webSocketDebuggerUrl);
      log(`\n✅ 接続: ${target.url}`);

      if (timer) clearInterval(timer);
      timer = setInterval(() => poll(session), POLL_MS);

    } catch (e) {
      process.stdout.write(`\rChrome未起動 or ポートが違います (${e.message})   `);
      session = null;
      if (timer) { clearInterval(timer); timer = null; }
    }
  }

  // タブ探索は5秒ごと（接続後はpollが動く）
  setInterval(connect, 5000);
  await connect();
}

main().catch(console.error);
