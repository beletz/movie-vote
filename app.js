import { firebaseConfig } from "./firebase-config.js";
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  getAuth, onAuthStateChanged, signInAnonymously
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  getDatabase, ref, onValue, update, set, remove, increment, serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js";

// ---------------------------------------------------------------- 도우미
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const cleanTitle = (s) => s.trim().replace(/\s+/g, " ");
// 같은 영화는 같은 키가 되도록: 띄어쓰기·대소문자 무시, DB 키에 못 쓰는 문자 치환
const toKey = (title) => title.replace(/\s+/g, "").toLowerCase().replace(/[.#$\[\]\/]/g, "_");
const PHASE_LABEL = { suggest: "의견 받는 중", vote: "투표 진행 중", result: "결과 발표" };
const isTeacherUrl = new URLSearchParams(location.search).has("teacher");

function toast(msg) {
  const t = $("toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove("show"), 2200);
}

function setPhase(p) {
  if (p) document.body.dataset.phase = p;
  else delete document.body.dataset.phase;
}

let confettiShown = false;
function celebrate() {
  if (confettiShown || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  confettiShown = true;
  const colors = ["#f7c548", "#ff9f43", "#e5484d", "#3ccf91", "#8b7bff", "#ffffff"];
  for (let i = 0; i < 90; i++) {
    const c = document.createElement("div");
    c.className = "confetti";
    c.style.left = Math.random() * 100 + "vw";
    c.style.background = colors[i % colors.length];
    c.style.animationDuration = 2.2 + Math.random() * 2 + "s";
    c.style.animationDelay = Math.random() * .8 + "s";
    document.body.appendChild(c);
    setTimeout(() => c.remove(), 5500);
  }
}

function showStatus(icon, title, text) {
  setPhase(null);
  $("statusIcon").textContent = icon;
  $("statusTitle").textContent = title;
  $("statusText").innerHTML = text;
  ["viewSuggest", "viewVote", "viewResult", "viewAdmin"].forEach((v) => $(v).classList.add("hidden"));
  $("viewStatus").classList.remove("hidden");
}

function friendlyError(e) {
  const code = (e && (e.code || e.message)) || "";
  if (String(code).toLowerCase().includes("permission")) return "지금은 할 수 없어요. (단계가 바뀌었거나 이미 참여했을 수 있어요)";
  return "오류가 발생했어요. 잠시 후 다시 시도해 주세요.";
}

// ---------------------------------------------------------------- 설정 확인
if (!firebaseConfig.apiKey || firebaseConfig.apiKey.startsWith("여기에")) {
  showStatus("🛠️", "Firebase 설정이 필요해요",
    "<code>firebase-config.js</code> 파일에 Firebase 프로젝트 설정값을 붙여 넣어 주세요.<br>README.md의 안내를 따라 하면 됩니다.");
  $("badge").textContent = "설정 필요";
  throw new Error("firebase-config.js 미설정");
}

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getDatabase(app);

// ---------------------------------------------------------------- 상태
const S = {
  user: null,
  myAdmin: false,               // 이 브라우저가 교사 비밀번호로 로그인했는지
  hasPassword: false,           // 교사 비밀번호가 만들어져 있는지
  config: null,
  suggestions: {},
  myCount: 0,
  hasVoted: false,
  tally: {},
  voterCount: 0,
  loaded: { config: false, suggestions: false, me: false, meta: false },
  preview: false,               // 교사가 학생 화면 미리보기 중
};
let selected = new Set();
let userSubs = [];               // 로그인 사용자별 구독 해제 함수
let tallyUnsub = null, votersUnsub = null;

const cfg = () => Object.assign({ phase: "suggest", maxVotes: 1, maxSuggest: 1, rulesText: "" }, S.config || {});
const isAdmin = () => !!S.user && S.myAdmin;

// ---------------------------------------------------------------- 인증 & 구독
onAuthStateChanged(auth, (user) => {
  userSubs.forEach((u) => u()); userSubs = [];
  stopTally(); stopVoters();
  S.user = user;
  if (!user) {
    signInAnonymously(auth).catch((e) => {
      console.error(e);
      showStatus("⚠️", "접속할 수 없어요",
        "Firebase 콘솔에서 <b>익명 로그인</b>이 켜져 있는지 확인해 주세요. (README 2단계)");
    });
    return;
  }
  S.myCount = 0; S.hasVoted = false; selected = new Set();

  const sub = (path, fn) => userSubs.push(onValue(ref(db, path), (snap) => fn(snap.val()), (e) => {
    console.error(path, e);
    showStatus("⚠️", "데이터를 읽을 수 없어요", "보안 규칙이 올바르게 등록되었는지 확인해 주세요. (README 4단계)");
  }));

  sub("meta/hasPassword", (v) => { S.hasPassword = v === true; S.loaded.meta = true; render(); });
  sub(`admins/${user.uid}`, (v) => { S.myAdmin = v != null; S.loaded.me = true; syncListeners(); render(); });
  sub("config", (v) => { S.config = v; S.loaded.config = true; syncListeners(); render(); });
  sub("suggestions", (v) => {
    S.suggestions = v || {};
    for (const k of [...selected]) if (!S.suggestions[k]) selected.delete(k);
    S.loaded.suggestions = true; render();
  });
  sub(`suggestCount/${user.uid}`, (v) => { S.myCount = v || 0; render(); });
  sub(`voters/${user.uid}`, (v) => { S.hasVoted = v === true; render(); });
});

// 집계(tally)는 교사이거나 결과 발표 단계일 때만 읽을 수 있음
function syncListeners() {
  const wantTally = isAdmin() || cfg().phase === "result";
  if (wantTally && !tallyUnsub) {
    tallyUnsub = onValue(ref(db, "tally"), (s) => { S.tally = s.val() || {}; render(); }, () => { tallyUnsub = null; });
  } else if (!wantTally) stopTally();

  if (isAdmin() && !votersUnsub) {
    votersUnsub = onValue(ref(db, "voters"), (s) => { S.voterCount = s.exists() ? Object.keys(s.val()).length : 0; render(); }, () => {
      // 다른 기기에서 비밀번호가 바뀌어 교사 권한이 사라진 경우 → 다시 로그인하도록
      votersUnsub = null;
      remove(ref(db, `admins/${S.user.uid}`)).catch(() => {});
      toast("비밀번호가 바뀌었어요. 다시 로그인해 주세요.");
    });
  } else if (!isAdmin()) stopVoters();
}
function stopTally() { if (tallyUnsub) { tallyUnsub(); tallyUnsub = null; } S.tally = {}; }
function stopVoters() { if (votersUnsub) { votersUnsub(); votersUnsub = null; } S.voterCount = 0; }

// ---------------------------------------------------------------- 렌더링
const sortedSuggestions = () =>
  Object.entries(S.suggestions)
    .map(([key, v]) => ({ key, title: v.title, at: v.createdAt || 0 }))
    .sort((a, b) => a.at - b.at);

function render() {
  if (!S.user || !S.loaded.config || !S.loaded.suggestions || !S.loaded.me || !S.loaded.meta) return;
  const c = cfg();

  $("backToAdminBtn").classList.toggle("hidden", !(isAdmin() && S.preview));

  // 교사 주소(?teacher)로 들어왔지만 아직 로그인 전 → 비밀번호 화면
  if (isTeacherUrl && !isAdmin()) {
    renderLogin();
    return;
  }
  loginMode = null;

  ["viewStatus", "viewSuggest", "viewVote", "viewResult", "viewAdmin"].forEach((v) => $(v).classList.add("hidden"));
  setPhase(c.phase);
  if (c.phase !== "result") confettiShown = false;

  if (isAdmin() && !S.preview) {
    $("badge").textContent = "교사";
    renderAdmin(c);
    $("viewAdmin").classList.remove("hidden");
    return;
  }

  $("badge").textContent = PHASE_LABEL[c.phase] + (S.preview ? " (미리보기)" : "");
  if (!S.config) {
    showStatus("⏳", "아직 준비 중이에요", "선생님이 투표를 준비하고 있어요. 잠시만 기다려 주세요.");
    return;
  }
  if (c.phase === "suggest") { renderSuggest(c); $("viewSuggest").classList.remove("hidden"); }
  else if (c.phase === "vote") { renderVote(c); $("viewVote").classList.remove("hidden"); }
  else {
    renderResult(c, $("resultList"), $("resultSummary"));
    $("viewResult").classList.remove("hidden");
    if (Object.keys(S.tally).length) celebrate();
  }
}

function renderSuggest(c) {
  const rules = (c.rulesText || "").trim();
  $("rulesBox").classList.toggle("hidden", !rules);
  $("rulesText").textContent = rules;

  const list = sortedSuggestions();
  $("suggestCount").textContent = list.length;
  $("suggestChips").innerHTML = list.length
    ? list.map((s) => `<span class="chip">${esc(s.title)}</span>`).join("")
    : `<span class="empty">아직 제출된 영화가 없어요. 첫 번째로 제안해 보세요!</span>`;

  const left = Math.max(0, c.maxSuggest - S.myCount);
  $("suggestQuota").textContent = left > 0
    ? `제안할 수 있는 개수: ${left}개 남음 (1인당 ${c.maxSuggest}개)`
    : `제안할 수 있는 개수를 모두 사용했어요. 투표가 시작될 때까지 기다려 주세요.`;
  $("suggestInput").disabled = left === 0;
  $("suggestBtn").disabled = left === 0;
}

function renderVote(c) {
  $("voteCard").classList.toggle("hidden", S.hasVoted);
  $("votedCard").classList.toggle("hidden", !S.hasVoted);
  if (S.hasVoted) return;
  const max = c.maxVotes;
  $("maxVotesText").textContent = max;
  const full = selected.size >= max;
  $("voteOptions").innerHTML = sortedSuggestions().map((s) => {
    const on = selected.has(s.key);
    const cls = on ? "selected" : (full ? "locked" : "");
    return `<div class="option ${cls}" data-key="${esc(s.key)}" role="checkbox" aria-checked="${on}" tabindex="0">
      <span class="box">${on ? "✓" : ""}</span><span>${esc(s.title)}</span></div>`;
  }).join("");
  $("voteCounter").textContent = `${selected.size} / ${max} 선택`;
  $("voteSubmit").disabled = selected.size === 0;
}

function renderResult(c, listEl, summaryEl) {
  const items = sortedSuggestions()
    .map((s) => ({ title: s.title, count: S.tally[s.key] || 0 }))
    .sort((a, b) => b.count - a.count);
  const top = items.length ? items[0].count : 0;
  if (summaryEl) summaryEl.textContent = `항목 ${items.length}개 · 1인당 최대 ${c.maxVotes}개 선택`;
  const MEDALS = ["🥇", "🥈", "🥉"];
  let rank = 0, prev = null;
  listEl.innerHTML = items.map((it, i) => {
    if (it.count !== prev) { rank = i + 1; prev = it.count; }
    const pct = top ? (it.count / top) * 100 : 0;
    const isTop = it.count === top && top > 0;
    const medal = it.count > 0 && rank <= 3 ? MEDALS[rank - 1] : "";
    const rankHtml = medal ? `<span class="rank medal" title="${rank}위">${medal}</span>` : `<span class="rank">${rank}위</span>`;
    return `<div class="result-item ${isTop ? "top" : ""}">
      <div class="result-head"><span>${rankHtml}${esc(it.title)}</span><span class="votes">${it.count}표</span></div>
      <div class="bar-track"><div class="bar-fill" style="--w:${pct}%"></div></div></div>`;
  }).join("") || `<p class="empty">항목이 없어요.</p>`;
}

function renderAdmin(c) {
  const p = c.phase;
  $("adminPhaseText").textContent = "현재 단계: " + PHASE_LABEL[p];
  $("studentLink").textContent = location.origin + location.pathname;

  // 입력 중인 칸은 덮어쓰지 않음
  if (document.activeElement !== $("rulesInput") && !$("rulesInput").dataset.dirty) $("rulesInput").value = c.rulesText || "";
  if (document.activeElement !== $("maxSuggestInput")) $("maxSuggestInput").value = c.maxSuggest;
  if (document.activeElement !== $("maxVotesInput")) $("maxVotesInput").value = c.maxVotes;

  const list = sortedSuggestions();
  $("adminSuggestCount").textContent = list.length;
  $("adminSuggestList").innerHTML = list.length
    ? list.map((s) => `<li><span>${esc(s.title)}</span>${p === "suggest" ? `<button class="ghost small" data-del="${esc(s.key)}">삭제</button>` : ""}</li>`).join("")
    : `<li class="empty">아직 제출된 영화가 없어요.</li>`;

  $("adminRulesCard").classList.toggle("hidden", p !== "suggest");
  $("adminAddForm").classList.toggle("hidden", p !== "suggest");
  $("adminStartCard").classList.toggle("hidden", p !== "suggest");
  $("adminVotingCard").classList.toggle("hidden", p !== "vote");
  $("backToSuggestBtn").classList.toggle("hidden", p === "suggest");
  $("maxVotesInput").max = Math.max(1, list.length);
  $("voterCount").textContent = S.voterCount;
  $("adminMaxVotes").textContent = c.maxVotes;
  if (p === "vote") renderResult(c, $("adminTally"), null);
  if (p === "result") {
    // 결과 단계에서도 교사 화면에서 바로 확인
    $("adminPhaseText").textContent = `현재 단계: 결과 발표 · 참여 ${S.voterCount}명 (학생 화면에 결과가 공개되었어요)`;
  }
}

// ---------------------------------------------------------------- 학생 동작
$("suggestForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("suggestErr").textContent = ""; $("suggestOk").textContent = "";
  const c = cfg();
  const title = cleanTitle($("suggestInput").value);
  if (!title) { $("suggestErr").textContent = "영화 제목을 입력해 주세요."; return; }
  const key = toKey(title);
  if (!key.replace(/_/g, "")) { $("suggestErr").textContent = "올바른 제목을 입력해 주세요."; return; }
  if (S.suggestions[key]) { $("suggestErr").textContent = `"${S.suggestions[key].title}"은(는) 이미 나온 영화예요. 다른 영화를 제안해 주세요.`; return; }
  if (S.myCount >= c.maxSuggest) { $("suggestErr").textContent = "제안할 수 있는 개수를 모두 사용했어요."; return; }

  $("suggestBtn").disabled = true;
  try {
    await update(ref(db), {
      [`suggestions/${key}`]: { title, createdAt: serverTimestamp() },
      [`suggestCount/${S.user.uid}`]: S.myCount + 1,
    });
    $("suggestInput").value = "";
    $("suggestOk").textContent = `"${title}" 제출 완료!`;
  } catch (err) {
    console.error(err);
    $("suggestErr").textContent = S.suggestions[key] ? "방금 다른 친구가 같은 영화를 제출했어요." : friendlyError(err);
  } finally {
    render();
  }
});

function toggleOption(key) {
  if (selected.has(key)) selected.delete(key);
  else if (selected.size < cfg().maxVotes) selected.add(key);
  render();
}
$("voteOptions").addEventListener("click", (e) => {
  const opt = e.target.closest(".option");
  if (opt) toggleOption(opt.dataset.key);
});
$("voteOptions").addEventListener("keydown", (e) => {
  const opt = e.target.closest(".option");
  if (opt && (e.key === " " || e.key === "Enter")) { e.preventDefault(); toggleOption(opt.dataset.key); }
});
$("voteSubmit").addEventListener("click", async () => {
  const c = cfg();
  if (c.phase !== "vote" || selected.size === 0 || selected.size > c.maxVotes || S.hasVoted) return;
  if (!confirm(`${selected.size}개를 선택했어요. 투표는 한 번만 할 수 있어요. 제출할까요?`)) return;
  $("voteErr").textContent = "";
  $("voteSubmit").disabled = true;
  // 투표 여부(voters)와 집계(tally)를 따로 저장 → 누가 무엇에 투표했는지는 남지 않음
  const updates = { [`voters/${S.user.uid}`]: true };
  selected.forEach((k) => { updates[`tally/${k}`] = increment(1); });
  try {
    await update(ref(db), updates);
    selected = new Set();
  } catch (err) {
    console.error(err);
    $("voteErr").textContent = friendlyError(err);
    $("voteSubmit").disabled = false;
  }
});

// ---------------------------------------------------------------- 교사 동작
// 교사 로그인 화면 (입력 중인 비밀번호가 지워지지 않도록 모드가 바뀔 때만 다시 그림)
let loginMode = null;
function renderLogin() {
  const mode = S.hasPassword ? "enter" : "create";
  if (loginMode === mode && !$("viewStatus").classList.contains("hidden")) return;
  loginMode = mode;
  if (mode === "create") {
    showStatus("🔑", "교사 비밀번호 만들기",
      `처음 사용하시네요. 교사 화면에 들어갈 비밀번호를 정해 주세요.<br>학생들이 모르는 비밀번호로 정하세요. (4자 이상)
       <form id="loginForm" class="login-form" autocomplete="off">
         <input type="password" id="pw1" maxlength="50" placeholder="새 비밀번호">
         <input type="password" id="pw2" maxlength="50" placeholder="비밀번호 확인">
         <button type="submit">비밀번호 만들기</button>
         <div class="err" id="loginErr"></div>
       </form>`);
  } else {
    showStatus("🔒", "교사 로그인",
      `교사 비밀번호를 입력해 주세요.
       <form id="loginForm" class="login-form" autocomplete="off">
         <input type="password" id="pw1" maxlength="50" placeholder="비밀번호">
         <button type="submit">로그인</button>
         <div class="err" id="loginErr"></div>
       </form>`);
  }
  $("badge").textContent = "교사 로그인";
  $("loginForm").addEventListener("submit", onLogin);
  $("pw1").focus();
}

async function onLogin(e) {
  e.preventDefault();
  const pw = $("pw1").value;
  const err = $("loginErr");
  err.textContent = "";
  if (pw.length < 4) { err.textContent = "비밀번호는 4자 이상이어야 해요."; return; }
  const uid = S.user.uid;
  try {
    if (loginMode === "create") {
      if (pw !== $("pw2").value) { err.textContent = "두 비밀번호가 서로 달라요."; return; }
      await update(ref(db), { "secret/password": pw, "meta/hasPassword": true, [`admins/${uid}`]: pw });
      if (!S.config) await set(ref(db, "config"), { phase: "suggest", maxVotes: 1, maxSuggest: 1, rulesText: "" });
      toast("비밀번호를 만들었어요. 다음부터는 이 비밀번호로 들어오세요.");
    } else {
      await set(ref(db, `admins/${uid}`), pw);
      toast("교사 화면에 들어왔어요.");
    }
  } catch (ex) {
    console.error(ex);
    err.textContent = loginMode === "create"
      ? "만들지 못했어요. 이미 다른 곳에서 비밀번호가 만들어졌을 수 있어요."
      : "비밀번호가 맞지 않아요.";
    $("pw1").value = "";
  }
}

$("logoutBtn").addEventListener("click", async () => {
  S.preview = false;
  await remove(ref(db, `admins/${S.user.uid}`)).catch(() => {});
  toast("로그아웃했어요.");
});
$("previewBtn").addEventListener("click", () => { S.preview = true; render(); window.scrollTo(0, 0); });
$("backToAdminBtn").addEventListener("click", () => { S.preview = false; render(); window.scrollTo(0, 0); });

$("changePwForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const a = $("newPw1").value, b = $("newPw2").value;
  if (a.length < 4) { toast("비밀번호는 4자 이상이어야 해요."); return; }
  if (a !== b) { toast("두 비밀번호가 서로 달라요."); return; }
  if (!confirm("비밀번호를 바꿀까요? 다른 기기에서 로그인한 교사 화면은 모두 로그아웃됩니다.")) return;
  // 교사 목록을 새 비밀번호로 이 기기만 남기고 초기화
  const ok = await adminWrite({ "secret/password": a, admins: { [S.user.uid]: a } }, "비밀번호를 바꿨어요.");
  if (ok) { $("newPw1").value = ""; $("newPw2").value = ""; }
});

async function adminWrite(updates, okMsg) {
  try { await update(ref(db), updates); if (okMsg) toast(okMsg); return true; }
  catch (err) { console.error(err); toast("저장하지 못했어요: " + (err.code || err.message)); return false; }
}

$("copyLinkBtn").addEventListener("click", async () => {
  try { await navigator.clipboard.writeText($("studentLink").textContent); toast("주소를 복사했어요."); }
  catch { toast("복사하지 못했어요. 직접 선택해서 복사해 주세요."); }
});

$("rulesInput").addEventListener("input", () => { $("rulesInput").dataset.dirty = "1"; $("rulesSaved").textContent = ""; });
$("saveRulesBtn").addEventListener("click", async () => {
  const n = parseInt($("maxSuggestInput").value, 10);
  if (!(n >= 1 && n <= 20)) { toast("제안 가능 개수는 1~20 사이로 정해 주세요."); return; }
  const ok = await adminWrite({ "config/rulesText": $("rulesInput").value.trim(), "config/maxSuggest": n });
  if (ok) { delete $("rulesInput").dataset.dirty; $("rulesSaved").textContent = "저장했어요. 학생 화면에 반영되었습니다."; }
});

$("adminSuggestList").addEventListener("click", (e) => {
  const key = e.target.dataset.del;
  if (!key) return;
  const item = S.suggestions[key];
  if (item && confirm(`"${item.title}"을(를) 삭제할까요?`)) {
    remove(ref(db, `suggestions/${key}`)).catch((err) => toast("삭제하지 못했어요: " + err.code));
  }
});

$("adminAddForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("adminAddErr").textContent = "";
  const title = cleanTitle($("adminAddInput").value);
  if (!title) return;
  const key = toKey(title);
  if (S.suggestions[key]) { $("adminAddErr").textContent = "이미 있는 제목이에요."; return; }
  if (await adminWrite({ [`suggestions/${key}`]: { title, createdAt: serverTimestamp() } })) $("adminAddInput").value = "";
});

$("startVoteBtn").addEventListener("click", async () => {
  $("adminStartErr").textContent = "";
  const n = parseInt($("maxVotesInput").value, 10);
  const total = Object.keys(S.suggestions).length;
  if (total < 2) { $("adminStartErr").textContent = "투표 항목이 2개 이상 있어야 시작할 수 있어요."; return; }
  if (!(n >= 1)) { $("adminStartErr").textContent = "1인당 투표 개수를 1 이상으로 정해 주세요."; return; }
  if (n > total) { $("adminStartErr").textContent = `1인당 투표 개수는 항목 수(${total}개)보다 많을 수 없어요.`; return; }
  if (!confirm(`항목 ${total}개, 1인당 최대 ${n}개로 투표를 시작할까요?\n시작하면 학생 화면이 바로 투표 화면으로 바뀌어요.`)) return;
  await adminWrite({ "config/phase": "vote", "config/maxVotes": n, voters: null, tally: null }, "투표를 시작했어요.");
});

$("endVoteBtn").addEventListener("click", async () => {
  if (!confirm(`지금까지 ${S.voterCount}명이 참여했어요. 투표를 마감하고 결과를 공개할까요?`)) return;
  await adminWrite({ "config/phase": "result" }, "결과를 공개했어요.");
});

$("backToSuggestBtn").addEventListener("click", async () => {
  if (!confirm("의견 받기 단계로 되돌릴까요? 지금까지의 투표 기록은 지워집니다.")) return;
  await adminWrite({ "config/phase": "suggest", voters: null, tally: null }, "의견 받기 단계로 돌아왔어요.");
});

$("resetBtn").addEventListener("click", async () => {
  if (!confirm("제출된 영화와 투표 기록을 모두 지울까요? 되돌릴 수 없어요.")) return;
  await adminWrite({ "config/phase": "suggest", suggestions: null, suggestCount: null, voters: null, tally: null }, "초기화했어요.");
});
