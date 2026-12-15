#!/usr/bin/env node
/**
 * 台灣虎航 2027 年 1–10 月 週末來回票價監控 —— 跑在 GitHub Actions 上。
 *
 * 一次執行做四件事：
 *   1. 抓價（虎航每日票價 API，4 個台灣機場）→ 算出每條來回航線在條件內的最低價
 *   2. 跟上次比對，判斷「新低價」與「一般變動」
 *   3. 通知：Issue #1 歷史記錄；Email 暫停，既有待寄通知保留
 *   4. 重新產生 index.html / all-routes.html / status.html，由 workflow commit 回 repo
 *
 * 追蹤條件：2027-01-01 ~ 2027-10-31 出發、行程 3–5 天（含頭尾）、且區間內同時涵蓋週六與週日、
 *           1 位成人、不含託運行李。
 * 金額一律是「實付總額」＝ 未稅票價 + 去程稅費 + 回程稅費。稅費見 tools/fees.mjs（依日期計算）。
 *
 * 用法：
 *   node tools/watch.mjs                    正常模式
 *   node tools/watch.mjs --dry              不通知、不寫檔，只印出本次會做什麼
 *   node tools/watch.mjs --fixture=x.json   用本地 JSON 取代 API（離線測試，路徑相對 repo 根目錄）
 *   node tools/watch.mjs --summary          強制發每日摘要（忽略「今天已發過」）
 *
 * 環境變數：GITHUB_TOKEN、GITHUB_REPOSITORY、RESEND_API_KEY、EMAIL_FROM、EMAIL_TO
 */

import { readFileSync, writeFileSync } from "node:fs";
import { createNotification, deliverNotifications } from "./notifications.mjs";
import { AIRPORT_NAME, REGION } from "./data.mjs";

import { TAX_UPDATED, PRICE_MODEL, FEE_BASE, FEE_OBSERVATIONS, legFee, browserFeeCode } from "./fees.mjs";

import { ROUTE_MODEL, routeDefinitions, browserRouteCode } from "./routes.mjs";

/* ============================ 可調參數 ============================ */

const TW_AIRPORTS = ["TPE", "RMQ", "KHH", "TNN"];
const DATE_FROM = "2027-01-01";
const DATE_TO = "2027-10-31";
const TRIP_NIGHTS = [3, 4, 5];
const REQUIRE_WEEKEND = true;

const DAILY_SUMMARY_HOUR = 8; // 台北時間 08:00 之後第一次執行時發摘要
// 一般變動通知的最小間隔（分鐘）。0 = 不節流。
// 保留既有預設：有變動就通知。請留意 Email 服務的寄送額度。
const CHANGE_THROTTLE_MIN = 0;
const MAX_NEWLOW = 5;
const MAX_CHANGE = 10;
const MAX_SUMMARY = 8;
const HIST_KEEP = 200; // #hist（走勢圖用）最多保留幾筆
const HIST_FINE_HOURS = 72; // 近 72 小時逐筆保留，更早的每天壓成一筆（保留當日最低）
const STATUS_KEEP = 120; // status 頁最多保留幾筆事件

// 特別追蹤：指定日期的單一行程。不受上面的天數／週末條件限制；
// 價格一有變動（漲、跌、售完、重新開賣）就通知，並在首頁與儀表板最上方 highlight。
// 想多追一段就再加一筆；id 不要改，否則會當成新行程重新建立基準。
const WATCH_TRIPS = [
  { id: "TPE-PUS-2027-05-19", out: "TPE-PUS", back: "PUS-TPE", dep: "2027-05-19", ret: "2027-05-23" },
];
const WATCH_HIST_KEEP = 500; // 每段特別追蹤最多保留幾筆價格變動點

// 通知範圍。目前只在「特別追蹤」降價時通知；其餘照常追蹤、更新頁面，但不發通知。
const NOTIFY_ROUTE_ALERTS = false; // 全航線的新低價、價格變動、每日摘要
const WATCH_NOTIFY_ANY_CHANGE = false; // false = 特別追蹤只在降價時通知；true = 漲價、售完、開始追蹤也通知

const ISSUE_NUMBER = 1; // 永遠沿用既有 log/history，不另外建立 Issue。
const OWNER = (process.env.GITHUB_REPOSITORY ?? "").split("/")[0];
const MENTION = OWNER ? `@${OWNER} ` : ""; // GitHub notification email follows the account's notification settings.

const API = (s) => `https://api-book.tigerairtw.com/api/cms/station-daily-prices/${s}/TWD`;
const PAGE_HOME = "https://yenzackary.github.io/tigerair_fare_tracker/";
const PAGE_ALL = "https://yenzackary.github.io/tigerair_fare_tracker/all-routes.html";
const PAGE_STATUS = "https://yenzackary.github.io/tigerair_fare_tracker/status.html";

const ROOT = new URL("../", import.meta.url);
const P = {
  state: new URL("tools/state.json", ROOT),
  statusJson: new URL("status.json", ROOT),
  tplAll: new URL("tools/all-routes.template.html", ROOT),
  tplIndex: new URL("tools/index.template.html", ROOT),
  tplStatus: new URL("status_template.html", ROOT),
  outAll: new URL("all-routes.html", ROOT),
  outIndex: new URL("index.html", ROOT),
  outStatus: new URL("status.html", ROOT),
};

/* ============================ 小工具 ============================ */

const argOf = (n, d) => {
  const a = process.argv.find((v) => v.startsWith(`--${n}=`));
  return a ? a.slice(n.length + 3) : d;
};
const flag = (n) => process.argv.includes(`--${n}`);
const DRY = flag("dry");
// Recovery default: collecting fares must not require unconfigured email credentials.
const EMAIL_ENABLED = process.env.EMAIL_ENABLED === "true";

function taipeiNow() {
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return {
    date: d.toISOString().slice(0, 10),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    stamp: `${d.toISOString().slice(0, 10)} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`,
    epoch: Date.now(),
  };
}

const WD = "日一二三四五六";
const fmt = (n) => n.toLocaleString("en-US");
const md = (iso) => iso.slice(5).replace("-", "/");
const dow = (iso) => WD[new Date(`${iso}T00:00:00Z`).getUTCDay()];
const nameOf = (c) => AIRPORT_NAME[c] ?? c;

function readJson(url, fallback) {
  try {
    return JSON.parse(readFileSync(url, "utf8"));
  } catch (e) {
    if (e?.code !== "ENOENT") console.error(`讀取失敗，改用預設值：${e.message}`);
    return fallback;
  }
}

/** 從已產生的 all-routes.html 取回上次嵌進去的 JSON 區塊。 */
function readBlock(id) {
  try {
    const html = readFileSync(P.outAll, "utf8");
    const m = html.match(
      new RegExp(`<script type="application/json" id="${id}">(.*?)</script>`, "s"),
    );
    return m ? JSON.parse(m[1]) : null;
  } catch {
    return null;
  }
}

/* ============================ 抓價 ============================ */

async function fetchAllLegs() {
  const isTW = (c) => TW_AIRPORTS.includes(c);
  const fx = argOf("fixture", null);
  const fixture = fx ? JSON.parse(readFileSync(new URL(fx, ROOT), "utf8")) : null;
  const legs = {};
  const updated = {};
  for (const station of TW_AIRPORTS) {
    let rows;
    let httpStatus;
    if (fixture) {
      rows = fixture[station] ?? [];
    } else {
      const res = await fetch(API(station), {
        signal: AbortSignal.timeout(30000),
        headers: {
          accept: "application/json",
          "user-agent": "tigerair-fare-tracker (+github actions)",
        },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} 抓 ${station} 失敗`);
      httpStatus = res.status;
      rows = await res.json();
    }
    if (!Array.isArray(rows)) throw new Error(`${station} API 回應不是票價陣列`);
    let validRows = 0;
    const stationLegs = new Set();
    for (const r of rows) {
      const date = r.pricingDate;
      if (!date || date < DATE_FROM || date > DATE_TO) continue;
      const o = r.origin;
      const d = r.destination;
      if (!o || !d || /XX/.test(o + d)) continue;
      if (isTW(o) === isTW(d)) continue; // 只要台灣↔國外
      const key = `${o}-${d}`, amount = Number(r.pricingAmount);
      if (!Number.isFinite(amount) || amount <= 0 || r.pricingCurrency !== 'TWD') continue;
      validRows++;
      stationLegs.add(key);
      const stamp = r.updatedAt ?? '';
      if (legs[key]?.[date] != null && stamp <= (updated[key]?.[date] ?? '')) continue;
      (updated[key] ??= {})[date] = stamp;
      (legs[key] ??= {})[date] = amount;
    }
    console.log(`${station} ${fixture ? 'fixture' : `HTTP ${httpStatus}`}｜原始 ${rows.length} 筆｜有效 ${validRows} 筆｜航段 ${stationLegs.size}`);
    if (!fixture && !validRows) throw new Error(`${station} 在追蹤日期內沒有有效 TWD 票價，停止更新`);
  }
  return legs;
}

/* ============================ V3 壓縮（頁面模板的解碼器需要這個格式） ============================ */

function dateRange() {
  const out = [];
  const end = new Date(`${DATE_TO}T00:00:00Z`);
  for (let d = new Date(`${DATE_FROM}T00:00:00Z`); d <= end; d.setUTCDate(d.getUTCDate() + 1)) {
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

function encodeV3(legs) {
  const keys = Object.keys(legs).sort();
  const dates = dateRange();
  const prices = [...new Set(keys.flatMap((k) => Object.values(legs[k])))].sort((a, b) => a - b);
  const idx = new Map(prices.map((v, i) => [v, i]));
  const segs = keys.map((k) => {
    const toks = [];
    let prev = null;
    let run = 0;
    for (const d of dates) {
      const v = legs[k][d];
      const c = v == null ? "-" : String(idx.get(v));
      if (c === prev) {
        run++;
      } else {
        if (prev !== null) toks.push(run > 1 ? `${prev}*${run}` : prev);
        prev = c;
        run = 1;
      }
    }
    toks.push(run > 1 ? `${prev}*${run}` : prev);
    return `${k} ${toks.join(",")}`;
  });
  return `V3|${DATE_FROM}|${dates.length}|${prices.join(",")}|${segs.join(";")}`;
}

/* ============================ 條件與計算 ============================ */

function buildCombos() {
  const out = [];
  const end = new Date(`${DATE_TO}T00:00:00Z`);
  for (let d = new Date(`${DATE_FROM}T00:00:00Z`); d <= end; d.setUTCDate(d.getUTCDate() + 1)) {
    for (const nights of TRIP_NIGHTS) {
      const back = new Date(d);
      back.setUTCDate(back.getUTCDate() + nights - 1);
      if (back > end) continue;
      if (REQUIRE_WEEKEND) {
        const days = new Set();
        for (let i = 0; i < nights; i++) {
          const q = new Date(d);
          q.setUTCDate(q.getUTCDate() + i);
          days.add(q.getUTCDay());
        }
        if (!days.has(6) || !days.has(0)) continue; // 6=週六, 0=週日
      }
      out.push([d.toISOString().slice(0, 10), back.toISOString().slice(0, 10), nights]);
    }
  }
  return out;
}

function computeRoutes(legs, combos) {
  const routes = [];
  for (const route of routeDefinitions(legs, AIRPORT_NAME, REGION)) {
    const { outKey, back } = route;
    let best = null;
    for (const [dep, ret, nights] of combos) {
      const a = legs[outKey][dep];
      const b = legs[back][ret];
      if (a == null || b == null) continue;
      const fare = a + b;
      const t1 = legFee(outKey, dep), t2 = legFee(back, ret);
      const taxKnown = t1 != null && t2 != null;
      const tax = taxKnown ? t1 + t2 : 0;
      const pay = fare + tax;
      if (!best || pay < best.pay || (pay === best.pay && fare < best.fare))
        best = { fare, dep, ret, nights, tax, taxKnown, pay };
    }
    if (!best) continue;
    routes.push({ ...route, ...best });
  }
  routes.sort((a, b) => a.pay - b.pay || a.fare - b.fare);
  return routes;
}

/* ============================ 特別追蹤 ============================ */

function computeWatch(legs) {
  return WATCH_TRIPS.map((t) => {
    const [org, dst] = t.out.split("-");
    const [rf, rt] = t.back.split("-");
    const label =
      t.label ??
      (org === rt && dst === rf
        ? `${nameOf(org)} ⇄ ${nameOf(dst)}`
        : `${nameOf(org)} → ${nameOf(dst)}／${nameOf(rf)} → ${nameOf(rt)}`);
    const outFare = legs[t.out]?.[t.dep] ?? null;
    const backFare = legs[t.back]?.[t.ret] ?? null;
    const outTax = legFee(t.out, t.dep);
    const backTax = legFee(t.back, t.ret);
    const available = outFare != null && backFare != null;
    const taxKnown = outTax != null && backTax != null;
    const fare = available ? outFare + backFare : null;
    const tax = taxKnown ? outTax + backTax : null;
    const nights = Math.round((Date.parse(t.ret) - Date.parse(t.dep)) / 864e5) + 1;
    return {
      ...t, label, nights, outFare, backFare, outTax, backTax, available, taxKnown, fare, tax,
      pay: available ? fare + (tax ?? 0) : null,
    };
  });
}

/** 跟 state.watch 比對：first = 第一次看到（建立基準）、changed = 任一段票價有動、newLow = 跌破追蹤以來最低。 */
function detectWatch(watch, state) {
  return watch.map((w) => {
    const prev = state.watch?.[w.id];
    const first = !prev;
    const changed =
      !first && (prev.pay !== w.pay || prev.outFare !== w.outFare || prev.backFare !== w.backFare);
    const newLow = changed && w.pay != null && prev.low != null && w.pay < prev.low;
    // 降價 = 比「最後一次有票時的價格」便宜；售完後重新開賣且比售完前便宜也算。
    const lastKnown = first ? null : prev.pay ?? (prev.history ?? []).findLast((h) => h.pay != null)?.pay ?? null;
    const drop = changed && w.pay != null && lastKnown != null && w.pay < lastKnown;
    return { ...w, first, changed, newLow, drop, lastKnown, prev: prev ?? null };
  });
}

function updateWatchState(watchEv, state, now) {
  state.watch ??= {};
  for (const w of watchEv) {
    const prev = w.prev ?? { since: now.stamp, history: [] };
    const rec = {
      ...prev,
      label: w.label, out: w.out, back: w.back, dep: w.dep, ret: w.ret,
      pay: w.pay, fare: w.fare, tax: w.tax, outFare: w.outFare, backFare: w.backFare,
    };
    if (w.pay != null && (prev.low == null || w.pay < prev.low)) Object.assign(rec, { low: w.pay, lowAt: now.stamp });
    if (w.pay != null && (prev.high == null || w.pay > prev.high)) Object.assign(rec, { high: w.pay, highAt: now.stamp });
    if (w.first || w.changed) {
      rec.lastChangeAt = now.stamp;
      rec.history = [
        ...(prev.history ?? []),
        { ts: now.stamp, pay: w.pay, out: w.outFare, back: w.backFare },
      ].slice(-WATCH_HIST_KEEP);
    }
    state.watch[w.id] = rec;
  }
  // 從 WATCH_TRIPS 拿掉的行程不再保留。
  for (const id of Object.keys(state.watch)) if (!WATCH_TRIPS.some((t) => t.id === id)) delete state.watch[id];
}

/* ============================ 偵測 ============================ */

const EMPTY_STATE = {
  schema: 1,
  lastRunAt: null,
  lastChangeNotifyAt: null,
  lastDailyDate: null,
  best: {},
  allTimeLow: {},
  notifiedLow: {},
};

function detect(routes, state, now) {
  const newLows = [];
  const changes = [];
  for (const r of routes) {
    const low = state.allTimeLow[r.key];
    const prev = state.best[r.key];
    // 新低價 = 跌破「歷史最低」。第一次看到這條航線不算（沒有歷史可比）。
    const isNewLow = low != null && r.pay < low;
    if (isNewLow) {
      const seen = state.notifiedLow[r.key];
      const dup = seen && seen.fare === r.pay && now.epoch - (seen.at ?? 0) < 864e5;
      if (!dup) newLows.push({ ...r, prevLow: low });
    }
    // 一般變動 = 跟「上次」比有動，但不是新低
    if (prev != null && prev !== r.pay && !isNewLow) {
      changes.push({ ...r, prevFare: prev, diff: r.pay - prev });
    }
  }
  newLows.sort((a, b) => a.pay - b.pay);
  changes.sort((a, b) => a.diff - b.diff);

  const dailyDue =
    flag("summary") || (now.hour >= DAILY_SUMMARY_HOUR && state.lastDailyDate !== now.date);
  const changeDue =
    changes.length > 0 &&
    now.epoch - (state.lastChangeNotifyAt ?? 0) >= CHANGE_THROTTLE_MIN * 60000;
  return { newLows, changes, dailyDue, changeDue };
}

/* ============================ 通知內容（Markdown，貼進 Issue 留言） ============================ */

const ROUTE_HEAD = "| 航線 | 實付總額 | 未稅 + 稅費 | 去程 → 回程 | 天數 |\n|---|---:|---:|---|---:|";
const routeRow = (r) =>
  `| ${r.label} | ${r.taxKnown ? `**${fmt(r.pay)}**` : `${fmt(r.fare)}（未稅）`} | ` +
  `${r.taxKnown ? `${fmt(r.fare)} + ${fmt(r.tax)}` : "稅費未實測"} | ` +
  `${md(r.dep)}(${dow(r.dep)}) → ${md(r.ret)}(${dow(r.ret)}) | ${r.nights} |`;

function newLowBody(newLows, now) {
  const out = [`## 🔻 新低價 ${newLows.length} 條 · ${now.stamp}`, "", `${MENTION}有航線跌破歷史最低。`, "", ROUTE_HEAD];
  for (const r of newLows.slice(0, MAX_NEWLOW)) out.push(routeRow(r));
  out.push("");
  for (const r of newLows.slice(0, MAX_NEWLOW)) {
    out.push(
      `- **${r.label}** 比前低便宜 **${fmt(r.prevLow - r.pay)}**（含稅 ${fmt(r.prevLow)} → ${fmt(r.pay)}）`,
    );
  }
  if (newLows.length > MAX_NEWLOW) out.push(`- （另有 ${newLows.length - MAX_NEWLOW} 條未列出）`);
  out.push("", `[全航線儀表板](${PAGE_ALL}) · [結果頁](${PAGE_HOME})`);
  return out.join("\n");
}

function changeBody(changes, now) {
  const down = changes.filter((r) => r.diff < 0).length;
  const out = [
    `## 票價變動 ${changes.length} 條（降 ${down} / 漲 ${changes.length - down}） · ${now.stamp}`,
    "",
    `${MENTION}`,
    "",
    "| 航線 | 含稅 上次 → 這次 | 差額 | 實付總額 |",
    "|---|---|---:|---:|",
  ];
  for (const r of changes.slice(0, MAX_CHANGE)) {
    out.push(
      `| ${r.diff < 0 ? "▼" : "▲"} ${r.label} | ${fmt(r.prevFare)} → ${fmt(r.pay)} | ` +
      `${r.diff > 0 ? "+" : ""}${fmt(r.diff)} | ${r.taxKnown ? fmt(r.pay) : "—"} |`,
    );
  }
  if (changes.length > MAX_CHANGE) out.push("", `（另有 ${changes.length - MAX_CHANGE} 條未列出）`);
  out.push("", `[全航線儀表板](${PAGE_ALL})`);
  return out.join("\n");
}

const watchDates = (w) => `${md(w.dep)}(${dow(w.dep)}) → ${md(w.ret)}(${dow(w.ret)})`;
const watchPay = (w) =>
  w.pay == null ? "查無票價（售完或未開賣）" : w.taxKnown ? fmt(w.pay) : `${fmt(w.pay)}（未稅，稅費未實測）`;
const legCell = (fare, prevFare) =>
  fare == null
    ? "查無票價"
    : prevFare != null && prevFare !== fare
      ? `${fmt(fare)}（上次 ${fmt(prevFare)}）`
      : fmt(fare);

function watchBody(events, now) {
  const out = [];
  for (const w of events) {
    const p = w.prev;
    let head;
    let line;
    if (w.first) {
      head = `## ⭐ 開始特別追蹤：${w.label} ${watchDates(w)} · ${now.stamp}`;
      line = `${MENTION}已建立基準，之後這段行程的票價一有變動就會通知。目前實付 **${watchPay(w)}**。`;
    } else {
      const diff = w.pay != null && p.pay != null ? w.pay - p.pay : null;
      const arrow = diff == null ? "" : diff < 0 ? "▼ " : diff > 0 ? "▲ " : "";
      head = `## ⭐ ${w.newLow ? "🔻 新低！" : ""}特別追蹤 ${arrow}${w.label} ${watchDates(w)} · ${now.stamp}`;
      line =
        `${MENTION}實付 **${watchPay(w)}**` +
        (p.pay == null ? (w.lastKnown != null ? `（售完後重新開賣，售完前 ${fmt(w.lastKnown)}）` : "（上次查無票價）") : `（上次 ${fmt(p.pay)}` + (diff ? `，${diff > 0 ? "+" : ""}${fmt(diff)}` : "") + "）") +
        (w.newLow ? `，跌破追蹤以來最低 ${fmt(p.low)}` : "") + "。";
    }
    out.push(
      head, "", line, "",
      "| 航段 | 日期 | 未稅票價 | 稅費 |", "|---|---|---:|---:|",
      `| 去程 ${nameOf(w.out.split("-")[0])} → ${nameOf(w.out.split("-")[1])} | ${md(w.dep)}(${dow(w.dep)}) | ${legCell(w.outFare, p?.outFare)} | ${w.outTax == null ? "未實測" : fmt(w.outTax)} |`,
      `| 回程 ${nameOf(w.back.split("-")[0])} → ${nameOf(w.back.split("-")[1])} | ${md(w.ret)}(${dow(w.ret)}) | ${legCell(w.backFare, p?.backFare)} | ${w.backTax == null ? "未實測" : fmt(w.backTax)} |`,
    );
    if (p?.low != null) {
      out.push("", `追蹤以來最低 ${fmt(Math.min(p.low, w.pay ?? Infinity))}・最高 ${fmt(Math.max(p.high ?? 0, w.pay ?? 0))}・開始追蹤 ${p.since}`);
    }
    out.push("");
  }
  out.push(`[首頁](${PAGE_HOME}) · [官網訂票](https://www.tigerairtw.com/)`);
  return out.join("\n");
}

function summaryBody(routes, changes, newLows, now, state, stats, watch = []) {
  const cheapest = routes[0];
  const byRegion = {};
  for (const r of routes) {
    if (!byRegion[r.region] || r.pay < byRegion[r.region].pay) byRegion[r.region] = r;
  }
  const unknown = routes.filter((r) => !r.taxKnown);

  const out = [`## 每日摘要 · ${now.stamp}`, "", `${MENTION}`];
  if (now.hour >= 9) out.push("", "> 原定 08:00，因排程未能執行而延後。");
  if (watch.length) {
    out.push("", "### ⭐ 特別追蹤");
    for (const w of watch) {
      const rec = state.watch?.[w.id];
      out.push(
        `- **${w.label} ${watchDates(w)}**：實付 **${watchPay(w)}**` +
          (rec?.low != null ? `（追蹤以來最低 ${fmt(Math.min(rec.low, w.pay ?? Infinity))}，開始追蹤 ${rec.since}）` : ""),
      );
    }
  }
  out.push(
    "",
    `目前最便宜：**${cheapest.label} 實付 ${fmt(cheapest.pay)}**（${md(cheapest.dep)}(${dow(cheapest.dep)}) → ${md(cheapest.ret)}(${dow(cheapest.ret)})，${cheapest.nights} 天）`,
    newLows.length ? `本次偵測到 **${newLows.length} 條新低價**。` : "本次無新低價。",
    "",
    `### 最便宜 ${Math.min(MAX_SUMMARY, routes.length)} 條`,
    ROUTE_HEAD,
  );
  for (const r of routes.slice(0, MAX_SUMMARY)) out.push(routeRow(r));

  out.push("", "### 各地區最便宜");
  for (const region of ["日本", "韓國", "越南"]) {
    const r = byRegion[region];
    if (r) {
      out.push(
        `- **${region}**：${r.label} 實付 ${fmt(r.pay)}（${md(r.dep)} → ${md(r.ret)}，${r.nights} 天）`,
      );
    }
  }

  out.push("", "### 與上次相比的變動");
  if (!changes.length) {
    out.push("無變動");
  } else {
    for (const r of changes.slice(0, MAX_SUMMARY)) {
      out.push(
        `- ${r.diff < 0 ? "▼" : "▲"} ${r.label} 含稅 ${fmt(r.prevFare)} → ${fmt(r.pay)}（${r.diff > 0 ? "+" : ""}${fmt(r.diff)}）`,
      );
    }
    if (changes.length > MAX_SUMMARY) out.push(`- （另有 ${changes.length - MAX_SUMMARY} 條）`);
  }

  if (newLows.length) {
    out.push("", "### 新低價");
    for (const r of newLows.slice(0, MAX_NEWLOW)) {
      out.push(`- ${r.label} 實付 ${fmt(r.pay)}（比前低便宜 ${fmt(r.prevLow - r.pay)}）`);
    }
  }

  out.push(
    "",
    "### 資料狀態",
    `- 航線 **${routes.length}** 條；稅費逐航段實測，更新於 ${TAX_UPDATED}`,
  );
  if (unknown.length) {
    out.push(
      `- ⚠ ${unknown.length} 條航線有航段尚未實測稅費，顯示未稅價：${unknown.map((r) => r.label).join("、")}`,
    );
  }
  out.push(
    `- 票價涵蓋 ${DATE_FROM} – ${DATE_TO}`,
    `- 過去 24 小時記錄到 **${stats.ok}** 次執行${stats.gapHours != null ? `，最長間隔 ${stats.gapHours} 小時` : ""}`,
    `- 上次執行：${state.lastRunAt ?? "（無紀錄）"}`,
    "",
    `[結果頁](${PAGE_HOME}) · [全航線儀表板](${PAGE_ALL}) · [執行紀錄](${PAGE_STATUS})`,
  );
  return out.join("\n");
}

/* ============================ GitHub Issue 通知 ============================ */

async function gh(path, init = {}) {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPOSITORY;
  if (!token || !repo) throw new Error("缺少 GITHUB_TOKEN 或 GITHUB_REPOSITORY");
  const res = await fetch(`https://api.github.com/repos/${repo}${path}`, {
    ...init,
    signal: AbortSignal.timeout(15000),
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "content-type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  if (!res.ok) {
    throw new Error(`GitHub API ${init.method ?? "GET"} ${path} → HTTP ${res.status}`);
  }
  return res.json();
}

const comment = (issue, body) =>
  gh(`/issues/${issue}/comments`, { method: "POST", body: JSON.stringify({ body }) });

/* ============================ 產生頁面 ============================ */

/** 近 72 小時逐筆保留；更早的每天壓成一筆（取當日每條航線的最低，所以「追蹤最低」不會失真）。 */
function rollHist(hist, entry, now) {
  const all = [...hist.filter((h) => h.ts !== entry.ts), entry].sort((a, b) =>
    a.ts.localeCompare(b.ts),
  );
  const cut = new Date(now.epoch + 8 * 3600e3 - HIST_FINE_HOURS * 3600e3)
    .toISOString()
    .slice(0, 16)
    .replace("T", " ");
  const recent = all.filter((h) => h.ts >= cut);
  const byDay = {};
  for (const h of all.filter((h) => h.ts < cut)) {
    const day = (byDay[h.ts.slice(0, 10)] ??= {});
    for (const [k, v] of Object.entries(h.best ?? {})) {
      if (day[k] == null || v < day[k]) day[k] = v;
    }
  }
  const rolled = Object.keys(byDay)
    .sort()
    .map((d) => ({ ts: `${d} 23:59`, best: byDay[d], pricingModel: entry.pricingModel }));
  return [...rolled, ...recent].slice(-HIST_KEEP);
}

const j = (o) => JSON.stringify(o);

/** 特別追蹤卡片（首頁與儀表板共用，自帶樣式）。 */
const WATCH_CSS = `<style>
.wt{background:var(--surface-1);border:2px solid var(--s2);border-radius:14px;padding:20px 22px;margin-top:18px;
 box-shadow:0 0 0 4px color-mix(in srgb,var(--s2) 14%,transparent)}
.wt-tag{display:inline-block;font-size:12px;font-weight:600;color:#fff;background:var(--s2);border-radius:999px;padding:2px 10px}
.wt-title{font-size:19px;font-weight:650;margin:10px 0 2px}
.wt-title span{font-size:14px;font-weight:400;color:var(--ink2);margin-left:8px}
.wt-main{display:flex;align-items:baseline;gap:14px;flex-wrap:wrap;margin:8px 0 4px}
.wt-price{font-size:34px;font-weight:700;letter-spacing:-.02em;font-variant-numeric:tabular-nums}
.wt-price small{font-size:13px;font-weight:400;color:var(--muted);margin-left:6px}
.wt-d{font-size:14px;font-weight:600}.wt-d.down{color:var(--good,#0ca30c)}.wt-d.up{color:var(--crit,#d03b3b)}
.wt-low{font-size:12px;font-weight:600;color:#fff;background:var(--good,#0ca30c);border-radius:6px;padding:1px 8px}
.wt table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums;font-size:13px;margin-top:8px}
.wt th{font-weight:500;color:var(--muted);text-align:right;padding:4px 0;border-bottom:1px solid var(--grid)}
.wt td{padding:5px 0;border-bottom:1px solid var(--grid);text-align:right;font-weight:400}
.wt th:first-child,.wt td:first-child{text-align:left}
.wt-stats{font-size:12px;color:var(--ink2);margin-top:10px}
.wt svg{display:block;width:100%;height:70px;margin-top:10px}
.wt-hist{font-size:12px;color:var(--muted);margin-top:6px;font-variant-numeric:tabular-nums}
.wt a{color:var(--s1)}
</style>`;

function watchSpark(history, nowStamp) {
  const ms = (ts) => Date.parse(`${ts.replace(" ", "T")}:00+08:00`);
  const pts = history.filter((h) => h.pay != null);
  if (pts.length < 2) return "";
  const t0 = ms(pts[0].ts);
  const t1 = Math.max(ms(nowStamp), ms(pts.at(-1).ts) + 1);
  const lo = Math.min(...pts.map((p) => p.pay));
  const hi = Math.max(...pts.map((p) => p.pay));
  const W = 600, H = 70, pad = 6;
  const x = (t) => (((t - t0) / (t1 - t0)) * W).toFixed(1);
  const y = (v) => (hi === lo ? H / 2 : pad + ((hi - v) / (hi - lo)) * (H - 2 * pad)).toFixed(1);
  let d = `M${x(t0)},${y(pts[0].pay)}`;
  for (const p of pts.slice(1)) d += ` H${x(ms(p.ts))} V${y(p.pay)}`;
  d += ` H${W}`;
  return (
    `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="價格走勢，最低 ${fmt(lo)}、最高 ${fmt(hi)}">` +
    `<line x1="0" x2="${W}" y1="${y(lo)}" y2="${y(lo)}" stroke="var(--grid)" stroke-dasharray="4 4" vector-effect="non-scaling-stroke"/>` +
    `<path d="${d}" fill="none" stroke="var(--s2)" stroke-width="2" vector-effect="non-scaling-stroke"/></svg>`
  );
}

function watchCards(watchEv, watchState, now) {
  if (!watchEv.length) return "";
  const cards = watchEv.map((w) => {
    const rec = watchState?.[w.id] ?? {};
    const hist = rec.history ?? [];
    const lastTwo = hist.filter((h) => h.pay != null).slice(-2);
    const diff = lastTwo.length === 2 ? lastTwo[1].pay - lastTwo[0].pay : 0;
    const isLow = w.pay != null && rec.low === w.pay && hist.filter((h) => h.pay != null).length > 1;
    const [o1, d1] = w.out.split("-");
    const [o2, d2] = w.back.split("-");
    const cell = (v) => (v == null ? "查無票價" : fmt(v));
    const recent = hist.slice(-6).reverse()
      .map((h) => `${h.ts.slice(5)} ${h.pay == null ? "查無" : fmt(h.pay)}`).join("　·　");
    return (
      `<section class="wt"><span class="wt-tag">⭐ 特別追蹤</span>` +
      `<div class="wt-title">${w.label}<span>${watchDates(w)} · ${w.nights} 天</span></div>` +
      `<div class="wt-main"><div class="wt-price">${w.pay == null ? "查無票價" : fmt(w.pay)}` +
      `<small>${w.pay == null ? "售完或未開賣" : w.taxKnown ? "實付總額（含稅）" : "未稅（稅費未實測）"}</small></div>` +
      (diff ? `<span class="wt-d ${diff < 0 ? "down" : "up"}">${diff < 0 ? "▼" : "▲"} ${fmt(Math.abs(diff))} vs 上一個價格</span>` : "") +
      (isLow ? '<span class="wt-low">追蹤以來最低</span>' : "") + "</div>" +
      `<table><thead><tr><th>航段</th><th>日期</th><th>未稅票價</th><th>稅費</th></tr></thead><tbody>` +
      `<tr><td>去程 ${nameOf(o1)} → ${nameOf(d1)}</td><td>${md(w.dep)}(${dow(w.dep)})</td><td>${cell(w.outFare)}</td><td>${cell(w.outTax)}</td></tr>` +
      `<tr><td>回程 ${nameOf(o2)} → ${nameOf(d2)}</td><td>${md(w.ret)}(${dow(w.ret)})</td><td>${cell(w.backFare)}</td><td>${cell(w.backTax)}</td></tr>` +
      `</tbody></table>` +
      `<div class="wt-stats">追蹤以來最低 <b>${rec.low == null ? "—" : fmt(rec.low)}</b>${rec.lowAt ? `（${rec.lowAt}）` : ""}` +
      `・最高 ${rec.high == null ? "—" : fmt(rec.high)}・價格變動 ${Math.max(hist.length - 1, 0)} 次` +
      `・開始追蹤 ${rec.since ?? now.stamp}・最後變動 ${rec.lastChangeAt ?? now.stamp}</div>` +
      watchSpark(hist, now.stamp) +
      (recent ? `<div class="wt-hist">最近價格：${recent}</div>` : "") +
      `<div class="wt-stats">票價是該日最便宜的航班，1 位成人、不含行李；實際以 <a href="https://www.tigerairtw.com/" target="_blank" rel="noopener">官網</a> 結帳頁為準。</div>` +
      `</section>`
    );
  });
  return WATCH_CSS + cards.join("");
}

function writeAllRoutes(payload, hist, now, watchHtml = "") {
  const tpl = readFileSync(P.tplAll, "utf8");
  const tax = { updated: TAX_UPDATED, checked: Object.fromEntries(Object.entries(FEE_OBSERVATIONS.legs).map(([k,r]) => [k,r.date])), estimated: [], legs: Object.fromEntries(Object.keys(FEE_BASE).map(k=>[k,FEE_BASE[k]+350])) };
  writeFileSync(
    P.outAll,
    tpl
      .replace("__LATEST__", j({ ts: now.stamp, pay: payload, pricingModel: PRICE_MODEL, routeModel: ROUTE_MODEL }))
      .replace("__FEE_HELPERS__", browserFeeCode())
      .replace("__ROUTE_HELPERS__", browserRouteCode())
      .replace("__HIST__", j(hist))
      .replace("__TAX__", j(tax))
      .replace("__WATCH__", () => watchHtml),
    "utf8",
  );
}

function writeIndex(routes, now, histLen, watchHtml = "") {
  const tpl = readFileSync(P.tplIndex, "utf8");
  const known = routes.filter((r) => r.taxKnown).length;
  const rows = routes
    .slice(0, 5)
    .map((r) => {
      const tag = r.taxKnown ? "" : '<span class="badge">推估</span>';
      return (
        `<tr><td>${r.label}${tag}` +
        `<span class="dt">${md(r.dep)}(${dow(r.dep)}) → ${md(r.ret)}(${dow(r.ret)}) · ${r.nights} 天</span></td>` +
        `<td>${fmt(r.taxKnown ? r.pay : r.fare)}</td></tr>`
      );
    })
    .join("");
  const desc =
    `桃園／台中／高雄／台南出發的所有航點，共 ${routes.length} 種行程（含韓國 A 進 B 出）。` +
    `目前最便宜的 5 條（<b>實付總額</b>，含稅；稅費 ${known}/${routes.length} 條為官網<b>逐航段實測</b>` +
    (known === routes.length ? "，全部航線都有含稅價" : '，其餘標 <span class="badge">推估</span>') +
    "）：";
  const cards =
    watchHtml +
    '<a class="card" href="all-routes.html">' +
    '<div class="ct">全航線 · 台灣出發</div>' +
    `<div class="cd">${desc}</div>` +
    `<table><tbody>${rows}</tbody></table>` +
    '<div class="go">打開完整儀表板 →</div></a>' +
    '<a class="card" href="status.html">' +
    '<div class="ct">變動與通知紀錄</div>' +
    '<div class="cd">每次票價變動、每一則發出的通知都會留下一筆。想看每一次抓價的完整 log，' +
    '到 repo 的 Actions 頁。</div>' +
    '<div class="go">看紀錄 →</div></a>';
  writeFileSync(
    P.outIndex,
    tpl
      .replace("__UPDATED__", `最後更新：${now.stamp}（台北時間） · 已累積 ${histLen} 次抓價`)
      .replace("__CARDS__", () => cards),
    "utf8",
  );
}

function writeStatus(statusData) {
  writeFileSync(P.outStatus, readFileSync(P.tplStatus, "utf8").replace("__RUNS__", j(statusData)), "utf8");
  writeFileSync(P.statusJson, `${JSON.stringify(statusData, null, 2)}\n`, "utf8");
}

/** 過去 24 小時的執行統計（摘要要用）。 */
function runStatsOf(statusData, now) {
  const ms = (ts) => Date.parse(`${ts.replace(" ", "T")}:00+08:00`);
  const recent = (statusData.runs ?? [])
    .map((r) => ms(r.ts))
    .filter((t) => Number.isFinite(t) && t >= now.epoch - 864e5)
    .sort((a, b) => a - b);
  let gap = null;
  for (let i = 1; i < recent.length; i++) {
    const g = (recent[i] - recent[i - 1]) / 3600e3;
    if (gap == null || g > gap) gap = g;
  }
  return { ok: recent.length, gapHours: gap == null ? null : Math.round(gap * 10) / 10 };
}

/* ============================ 主流程 ============================ */

async function main() {
  const now = taipeiNow();
  console.log(`[${now.stamp}] 台北時間${DRY ? "（--dry）" : ""}`);

  const legs = await fetchAllLegs();
  const combos = buildCombos();
  const routes = computeRoutes(legs, combos);
  if (!routes.length) throw new Error("沒有算出任何航線 —— API 格式可能變了，先用 --dry 檢查");
  console.log(`航段 ${Object.keys(legs).length}｜航線 ${routes.length}｜日期組合 ${combos.length}`);

  const payload = encodeV3(legs);
  let state = { ...EMPTY_STATE, ...(readJson(P.state, {}) ?? {}) };
  if (state.pricingModel !== PRICE_MODEL) {
    state = { ...state, best: {}, allTimeLow: {}, notifiedLow: {}, pricingModel: PRICE_MODEL };
    console.log('含稅計價模型更新：建立新基準，不與舊未稅歷史混比。');
  }
  const statusData = readJson(P.statusJson, { schema: 1, runs: [] });
  const firstRun = Object.keys(state.best).length === 0;

  const prevLatest = readBlock("latest");
  const priceChanged = prevLatest?.pay !== payload || prevLatest?.pricingModel !== PRICE_MODEL || prevLatest?.routeModel !== ROUTE_MODEL;

  const { newLows, changes, dailyDue, changeDue } = detect(routes, state, now);
  console.log(
    `票價 ${priceChanged ? "有變動" : "與上次相同"}｜新低 ${newLows.length}｜變動 ${changes.length}` +
    `｜摘要 ${dailyDue ? "要發" : "略過"}｜變動通知 ${changeDue ? "要發" : changes.length ? "節流中" : "無"}`,
  );
  if (firstRun) console.log("第一次執行：只建立基準，不發新低價／變動通知。");
  const watchEv = detectWatch(computeWatch(legs), state);
  const watchNews = watchEv.filter((w) => w.first || w.changed);
  for (const w of watchEv) {
    console.log(
      `特別追蹤 ${w.label} ${w.dep}→${w.ret}｜實付 ${w.pay == null ? "查無票價" : fmt(w.pay)}` +
      `（去 ${w.outFare ?? "—"} + 回 ${w.backFare ?? "—"} + 稅 ${w.tax ?? "未實測"}）｜${w.first ? "建立基準" : w.changed ? `變動（上次 ${w.prev.pay ?? "查無"}）` : "無變動"}`,
    );
  }

  /* ---- 通知 ---- */
  const stats = runStatsOf(statusData, now);
  // 一次執行最多發一則留言（= 一封信），把該次成立的內容全部合併進去。
  // 這樣不會有「被壓下來的變動永遠沒人講」的漏洞。
  const kinds = [];
  const parts = [];
  if (NOTIFY_ROUTE_ALERTS && newLows.length) {
    kinds.push("newlow");
    parts.push(newLowBody(newLows, now));
  }
  if (NOTIFY_ROUTE_ALERTS && dailyDue) {
    kinds.push("daily");
    parts.push(summaryBody(routes, changes, newLows, now, state, stats, watchEv));
  }
  // 摘要本身就有「與上次相比的變動」那一段，所以有摘要時不再重複貼一次變動表。
  if (NOTIFY_ROUTE_ALERTS && changeDue && !dailyDue) {
    kinds.push("change");
    parts.push(changeBody(changes, now));
  } else if (NOTIFY_ROUTE_ALERTS && changes.length && !changeDue) {
    console.log(`變動 ${changes.length} 條因節流未通知（CHANGE_THROTTLE_MIN=${CHANGE_THROTTLE_MIN}）`);
  }
  // 特別追蹤放最前面：通知信的標題就是它。
  const watchAlerts = watchEv.filter((w) => (WATCH_NOTIFY_ANY_CHANGE ? w.first || w.changed : w.drop));
  if (watchAlerts.length) {
    kinds.unshift("watch");
    parts.unshift(watchBody(watchAlerts, now));
  }
  if (!NOTIFY_ROUTE_ALERTS) console.log(`通知：只通知特別追蹤${WATCH_NOTIFY_ANY_CHANGE ? "的任何變動" : "降價"}｜本次 ${watchAlerts.length ? "要發" : "無"}`);
  const planned = parts.length ? [[kinds.join("+"), parts.join("\n\n---\n\n")]] : [];

  let notified = [];
  let notificationErrors = [];
  const saveState = () => writeFileSync(P.state, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  if (DRY) {
    for (const [kind, body] of planned) console.log(`\n===== ${kind} =====\n${body}\n=====`);
    console.log(`既有待傳通知 ${(state.pendingNotifications ?? []).length} 筆（試跑不傳送）。`);
  } else {
    state.pendingNotifications ??= [];
    for (const [kind, body] of planned) {
      const message = createNotification(kind, body);
      message.emailRequired = EMAIL_ENABLED;
      state.pendingNotifications.push(message);
    }
    if (!EMAIL_ENABLED) console.log('直接寄信 API 暫停；通知寫入 Issue #1 並提及帳號。GitHub 是否寄 Email 依帳號通知設定；保留既有待寄佇列。');
    // Record scheduling/detection acknowledgement when durably queued, independently
    // of delivery. This prevents duplicate daily messages while email is unavailable.
    for (const r of routes) {
      state.best[r.key] = r.pay;
      const low = state.allTimeLow[r.key];
      if (low == null || r.pay < low) state.allTimeLow[r.key] = r.pay;
    }
    if (kinds.includes("newlow")) {
      for (const r of newLows) state.notifiedLow[r.key] = { fare: r.pay, at: now.epoch };
    }
    if (kinds.includes("daily")) state.lastDailyDate = now.date;
    if (kinds.includes("change")) state.lastChangeNotifyAt = now.epoch;
    updateWatchState(watchEv, state, now);
    state.lastRunAt = now.stamp;
    saveState();
    const delivery = await deliverNotifications(state.pendingNotifications, {
      emailEnabled: EMAIL_ENABLED,
      issue: message => comment(ISSUE_NUMBER, message.body), save: saveState,
    });
    notified = EMAIL_ENABLED ? delivery.emailed : delivery.issued;
    notificationErrors = delivery.errors;
    // Report failure only after pages/state are saved. Workflow still commits them.
    if (notificationErrors.length) process.exitCode = 1;
  }

  if (DRY) {
    console.log("\n--dry：不寫任何檔案。");
    return;
  }

  /* ---- 頁面 ---- */
  // 第一次加入特別追蹤時，即使整體票價沒變也要重畫頁面把卡片放上去。
  if (priceChanged || watchEv.some((w) => w.first)) {
    const watchHtml = watchCards(watchEv, state.watch, now);
    const best = {};
    for (const r of routes) best[r.key] = r.pay;
    const hist = rollHist((readBlock("hist") ?? []).filter(h=>h.pricingModel===PRICE_MODEL), { ts: now.stamp, best, pricingModel: PRICE_MODEL }, now);
    writeAllRoutes(payload, hist, now, watchHtml);
    writeIndex(routes, now, hist.length, watchHtml);
    console.log(`已更新 all-routes.html / index.html（歷程 ${hist.length} 筆）`);
  } else {
    console.log("票價無變動：不重寫儀表板頁面。");
  }

  /* ---- status：只記有意義的事件 + 每小時一筆「還活著」 ----
     每一次執行的完整紀錄在 .local/logs，不需要在這裡每次執行都寫一筆、
     徒增 commit 與雜訊。以「本小時還沒有任何紀錄」判斷，與排程間隔無關。 */
  const lastStatusTs = statusData.runs?.at(-1)?.ts ?? "";
  const heartbeatDue = lastStatusTs.slice(0, 13) !== now.stamp.slice(0, 13);
  if (priceChanged || watchNews.length || notified.length || notificationErrors.length || firstRun || heartbeatDue) {
    const noteBits = [];
    if (notificationErrors.length) noteBits.push(`通知失敗，佇列保留 ${state.pendingNotifications.length} 筆；詳見 Actions log`);
    if (changes.length) {
      noteBits.push(
        changes
          .slice(0, 3)
          .map((r) => `${r.label} ${r.diff > 0 ? "+" : ""}${fmt(r.diff)}`)
          .join("、"),
      );
    }
    for (const w of watchNews) {
      noteBits.push(`⭐ ${w.label} ${md(w.dep)}–${md(w.ret)} ${w.first ? "開始追蹤" : `${w.prev.pay ?? "查無"} → ${w.pay ?? "查無"}`}`);
    }
    if (newLows.length) noteBits.push(`新低：${newLows.slice(0, 3).map((r) => r.label).join("、")}`);
    if (firstRun) noteBits.push("第一次執行，建立基準");
    if (!noteBits.length && !priceChanged) noteBits.push("例行檢查，票價無變動");

    statusData.runs = [
      ...(statusData.runs ?? []),
      {
        ts: now.stamp,
        by: "actions",
        result: priceChanged ? "changed" : "no-change",
        changed: changes.length + newLows.length,
        deployed: priceChanged,
        tax: `逐航段實測（${TAX_UPDATED}）`,
        notified,
        notificationErrors,
        pendingNotifications: state.pendingNotifications.length,
        note: noteBits.join("；"),
      },
    ].slice(-STATUS_KEEP);
    statusData.updated = now.stamp;
    statusData.note =
      "這裡只記錄有意義的事件（票價變動、發出的通知）加上每小時一筆例行檢查。" +
      "每一次執行的完整紀錄與 log 在 repo 的 Actions 頁。";
    writeStatus(statusData);
    console.log("已更新 status.html / status.json");
  } else {
    console.log("本次無事件且非整點：不寫 status（完整執行紀錄看 Actions 頁）。");
  }

  saveState();
  console.log("已更新 tools/state.json（含待傳通知與各管道傳送狀態）");
}

main().catch((e) => {
  console.error(`執行失敗：${e?.stack ?? e}`);
  process.exitCode = 1;
});
