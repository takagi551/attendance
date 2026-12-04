"use strict";

/* =========================================================
 * iPad 単体版 出席管理録
 *  - 「打刻を開始」でカメラ起動 → QR読取と同時に写真を保存 → カメラ停止
 *  - 写真は iPad 内（IndexedDB）に保存
 *  - 打刻は Google Apps Script へ直接送信。失敗時は自動で再送
 * ========================================================= */

const $ = (selector) => document.querySelector(selector);
const QR_PATTERN = /^UTATT1\|([0-9]{7})\|[A-Za-z0-9_-]{12}$/;
const RESULT_SECONDS = 4;          // 結果表示の秒数
const SCAN_TIMEOUT_MS = 30000;     // QRが読めないままカメラを止めるまでの時間
const NG_HINT_MS = 2500;           // 別のQRをかざしたときのNG表示の長さ
const RETRY_INTERVAL_MS = 60000;   // 未送信の自動再送間隔
const TYPE_LABEL = { clock_in: "出席登録", clock_out: "退室登録" };
const GUIDE_IDLE = "「打刻を開始」を押してください";
const GUIDE_SCAN = "職員証のQRコードをカメラにかざしてください";

/* ---------------- 設定 ---------------- */
const settings = {
  get url() { return localStorage.getItem("att.url") || ""; },
  get key() { return localStorage.getItem("att.key") || ""; },
  get camera() { return localStorage.getItem("att.camera") || "user"; },
  get camMode() { return localStorage.getItem("att.camMode") || "stop"; },
  get pin() { return localStorage.getItem("att.pin") || "1234"; },
  save(values) {
    for (const [name, value] of Object.entries(values)) {
      if (value !== undefined) localStorage.setItem(`att.${name}`, value);
    }
  }
};

/* ---------------- IndexedDB ---------------- */
let dbPromise = null;
function db() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open("attendance", 1);
      request.onupgradeneeded = () => {
        const store = request.result.createObjectStore("punches", { keyPath: "eventId" });
        store.createIndex("date", "date");
        store.createIndex("status", "status");
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }
  return dbPromise;
}
async function tx(mode, work) {
  const database = await db();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction("punches", mode);
    const store = transaction.objectStore("punches");
    let result;
    Promise.resolve(work(store)).then((value) => { result = value; });
    transaction.oncomplete = () => resolve(result);
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error || new Error("保存に失敗しました。"));
  });
}
const req = (request) => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});
const putPunch = (punch) => tx("readwrite", (store) => { store.put(punch); });
const punchesByIndex = (index, value) => tx("readonly", (store) => req(store.index(index).getAll(value)));
const deletePunch = (eventId) => tx("readwrite", (store) => { store.delete(eventId); });
const allDates = () => tx("readonly", (store) => new Promise((resolve, reject) => {
  const dates = [];
  const cursorRequest = store.index("date").openKeyCursor(null, "prevunique");
  cursorRequest.onsuccess = () => {
    const cursor = cursorRequest.result;
    if (!cursor) return resolve(dates);
    dates.push(cursor.key);
    cursor.continue();
  };
  cursorRequest.onerror = () => reject(cursorRequest.error);
}));
const countByStatus = (status) => tx("readonly", (store) => req(store.index("status").count(status)));

/* ---------------- 共通 ---------------- */
const pad = (n) => String(n).padStart(2, "0");
const localDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const localTime = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function setStatus(text, type = "") {
  const element = $("#status");
  element.textContent = text;
  element.className = `status ${type}`;
}

/* ---------------- Google への送信 ---------------- */
async function callApi(body, timeoutMs = 20000) {
  if (!settings.url || !settings.key) throw Object.assign(new Error("管理画面でApps Script URLとiPad用キーを設定してください。"), { fatal: true });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    // text/plain にすると、Apps Script でも CORS の事前確認なしで送れます。
    const response = await fetch(settings.url, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({ apiKey: settings.key, ...body }),
      redirect: "follow",
      cache: "no-store",
      signal: controller.signal
    });
    const text = await response.text();
    let json;
    try { json = JSON.parse(text); } catch { throw new Error(`Googleの応答が読めません (HTTP ${response.status})`); }
    if (!json.ok) throw Object.assign(new Error(json.error || "Googleへの保存に失敗しました。"), { rejected: true });
    return json;
  } finally {
    clearTimeout(timer);
  }
}

// 名簿不一致など「何度送っても失敗する」エラー
const isPermanent = (error) => error.rejected && !/認証|スクリプトプロパティ|Lock|ロック|時間/.test(error.message);

async function sendPunch(punch) {
  try {
    const result = await callApi({
      action: "punch",
      punch: {
        eventId: punch.eventId,
        rawQr: punch.rawQr,
        attendanceType: punch.attendanceType,
        capturedAt: punch.capturedAt,
        photoReference: punch.photoReference
      }
    });
    Object.assign(punch, { status: "sent", name: result.person?.name || punch.name || "", row: result.row || null, error: "", sentAt: new Date().toISOString() });
  } catch (error) {
    Object.assign(punch, { status: isPermanent(error) ? "rejected" : "pending", error: error.message, attempts: (punch.attempts || 0) + 1 });
  }
  await putPunch(punch);
  return punch;
}

let resending = false;
async function resendPending() {
  if (resending || !navigator.onLine) return 0;
  resending = true;
  let sent = 0;
  try {
    const pending = await punchesByIndex("status", "pending");
    pending.sort((a, b) => a.capturedAt.localeCompare(b.capturedAt));
    for (const punch of pending) {
      const result = await sendPunch(punch);
      if (result.status === "sent") sent++;
      else if (result.status === "pending") break; // まだ通信できない
    }
  } finally {
    resending = false;
    updateQueueBadge();
  }
  return sent;
}

async function updateQueueBadge() {
  const count = await countByStatus("pending").catch(() => 0);
  const badge = $("#queue-badge");
  badge.hidden = count === 0;
  badge.textContent = `未送信 ${count}件`;
}

/* ---------------- カメラ ---------------- */
const video = $("#camera");
const canvas = $("#work-canvas");
let stream = null;
let wakeLock = null;

async function openCamera() {
  video.classList.remove("video-off");
  if (stream) { await video.play().catch(() => {}); return; }
  const facingMode = settings.camera;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: facingMode }, width: { ideal: 1280 }, height: { ideal: 720 } }
    });
  } catch (error) {
    if (!["OverconstrainedError", "ConstraintNotSatisfiedError"].includes(error.name)) throw error;
    stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: true });
  }
  video.srcObject = stream;
  video.classList.toggle("mirror", facingMode === "user");
  await video.play();
}

function stopCamera() {
  if (stream) stream.getTracks().forEach((track) => track.stop());
  stream = null;
  video.srcObject = null;
}

// 読取が終わったらカメラを止める。「起動したままにする」設定のときは、画面だけ暗くする。
function releaseCamera() {
  if (settings.camMode === "keep" && stream) {
    video.classList.add("video-off");
    return;
  }
  stopCamera();
}

function cameraErrorMessage(error) {
  switch (error?.name) {
    case "NotAllowedError":
    case "SecurityError":
      return "カメラが許可されていません。iPadの「設定」→「Safari」→「カメラ」を「許可」にして、開き直してください。";
    case "NotFoundError":
      return "カメラが見つかりませんでした。";
    case "NotReadableError":
      return "カメラが他のアプリで使われています。他のアプリを閉じてください。";
    default:
      return "カメラを開始できませんでした。";
  }
}

async function keepAwake() {
  try {
    if ("wakeLock" in navigator && !wakeLock) {
      wakeLock = await navigator.wakeLock.request("screen");
      wakeLock.addEventListener("release", () => { wakeLock = null; });
    }
  } catch { /* 非対応端末では iPad の「自動ロック: なし」で対応 */ }
}

/* ---------------- 受付の流れ ---------------- */
let attendanceType = "clock_in";
let mode = "idle"; // idle（待機） | busy（起動中・記録中） | scanning（QR待ち） | result（結果表示）
let scanId = 0;
let scanDeadline = 0;
let ngUntil = 0;
let resultTimer = null;

function goIdle() {
  clearTimeout(resultTimer);
  mode = "idle";
  $("#result").hidden = true;
  $("#camera-guide").textContent = GUIDE_IDLE;
  $("#camera-guide").classList.remove("ng");
  $("#camera-guide").hidden = false;
  $("#start-button").hidden = false;
  $("#cancel-button").hidden = true;
  setStatus("「打刻を開始」を押してください。");
}

// 結果を表示したあと、一定時間で待機画面に戻る（その間も次の人が「打刻を開始」を押せる）
function scheduleIdle() {
  mode = "result";
  $("#start-button").hidden = false;
  $("#cancel-button").hidden = true;
  clearTimeout(resultTimer);
  resultTimer = setTimeout(goIdle, RESULT_SECONDS * 1000);
}

async function startScan() {
  if (mode === "busy" || mode === "scanning") return;
  if (!window.isSecureContext) return setStatus("このページは https:// で開く必要があります。", "error");
  if (!navigator.mediaDevices?.getUserMedia || !window.jsQR) return setStatus("このブラウザではカメラまたはQR読取を利用できません。", "error");
  if (!settings.url || !settings.key) return setStatus("最初に右上の ⚙ から設定してください。", "error");
  clearTimeout(resultTimer);
  mode = "busy";
  $("#result").hidden = true;
  $("#start-button").hidden = true;
  $("#cancel-button").hidden = true;
  $("#camera-guide").textContent = "カメラを起動しています…";
  $("#camera-guide").classList.remove("ng");
  $("#camera-guide").hidden = false;
  setStatus("カメラを起動しています…");
  try {
    await openCamera();
    await keepAwake();
    navigator.storage?.persist?.().catch(() => {});
  } catch (error) {
    console.error(error);
    releaseCamera();
    goIdle();
    setStatus(cameraErrorMessage(error), "error");
    return;
  }
  beginScanning();
}

function beginScanning() {
  mode = "scanning";
  scanId++;
  scanDeadline = Date.now() + SCAN_TIMEOUT_MS;
  ngUntil = 0;
  $("#camera-guide").textContent = GUIDE_SCAN;
  $("#camera-guide").classList.remove("ng");
  $("#camera-guide").hidden = false;
  $("#cancel-button").hidden = false;
  setStatus(`${TYPE_LABEL[attendanceType]}：QRコードをカメラにかざしてください。`);
  const id = scanId;
  requestAnimationFrame((t) => scanFrame(t, id));
}

function cancelScan() {
  scanId++;
  releaseCamera();
  goIdle();
}

function showNgHint() {
  const fresh = !ngUntil;
  ngUntil = Date.now() + NG_HINT_MS;
  if (fresh) {
    $("#camera-guide").textContent = "NG　もう一度かざしてください";
    $("#camera-guide").classList.add("ng");
    setStatus("出席管理用のQRコードではありません。", "error");
    beep(220, 0.25);
  }
}

function clearNgHint() {
  ngUntil = 0;
  $("#camera-guide").textContent = GUIDE_SCAN;
  $("#camera-guide").classList.remove("ng");
  setStatus(`${TYPE_LABEL[attendanceType]}：QRコードをカメラにかざしてください。`);
}

function onScanTimeout() {
  scanId++;
  releaseCamera();
  beep(220, 0.4);
  renderResult({ kind: "error", line: "もう一度かざしてください" });
  setStatus("QRコードを読み取れませんでした。もう一度「打刻を開始」を押してください。", "error");
  scheduleIdle();
}

let lastScan = 0;
function scanFrame(now, id) {
  if (mode !== "scanning" || id !== scanId) return;
  if (Date.now() > scanDeadline) return onScanTimeout();
  // 1秒に約8回だけ解析して、iPadの発熱を抑えます。
  if (now - lastScan < 120 || !video.videoWidth) return requestAnimationFrame((t) => scanFrame(t, id));
  lastScan = now;
  const scale = Math.min(1, 640 / video.videoWidth);
  canvas.width = Math.round(video.videoWidth * scale);
  canvas.height = Math.round(video.videoHeight * scale);
  const context = canvas.getContext("2d", { willReadFrequently: true });
  context.drawImage(video, 0, 0, canvas.width, canvas.height);
  const code = window.jsQR(context.getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height, { inversionAttempts: "attemptBoth" });
  if (code?.data) {
    const match = QR_PATTERN.exec(code.data);
    if (match) {
      onQrRead(code.data, match[1]);
      return;
    }
    showNgHint();
  } else if (ngUntil && Date.now() > ngUntil) {
    clearNgHint();
  }
  requestAnimationFrame((t) => scanFrame(t, id));
}

async function onQrRead(rawQr, studentId) {
  mode = "busy";
  scanId++;
  const type = attendanceType;
  // QRと顔が映っている今の画面をそのまま写真にして、すぐカメラを止める
  let photoPromise;
  try { photoPromise = capturePhoto(); } catch (error) { photoPromise = Promise.reject(error); }
  flash();
  releaseCamera();
  beep(880);
  $("#cancel-button").hidden = true;
  $("#start-button").hidden = true;
  $("#camera-guide").hidden = true;
  setStatus("確認しています…");
  try {
    const photo = await photoPromise;
    // Safari 対策：写真はバイト列（ArrayBuffer）にして保存する。変換できなければ Blob で保存する。
    let photoBuf = null;
    try { photoBuf = await photo.arrayBuffer(); } catch (error) { console.warn(error); }
    const capturedAt = new Date();
    const eventId = crypto.randomUUID();
    const punch = {
      eventId,
      date: localDate(capturedAt),
      time: localTime(capturedAt),
      capturedAt: capturedAt.toISOString(),
      attendanceType: type,
      rawQr,
      studentId,
      name: "",
      photoReference: `${eventId}-${type}.jpg`,
      status: "pending",
      attempts: 0,
      error: ""
    };
    if (photoBuf) punch.photoBuf = photoBuf;
    else punch.photo = photo;
    await putPunch(punch); // 先に iPad へ保存（通信に失敗しても写真は残る）
    const result = navigator.onLine ? await sendPunch(punch) : punch;
    showResult(result, photo);
  } catch (error) {
    console.error(error);
    beep(220, 0.4);
    renderResult({ kind: "error", label: TYPE_LABEL[type], line: "もう一度かざしてください" });
    setStatus(`${error.message || "処理に失敗しました。"}もう一度「打刻を開始」を押してください。`, "error");
  } finally {
    updateQueueBadge();
    scheduleIdle();
  }
}

// 結果の表示。kind: success（OK）／warn（OK・未送信）／error（NG）
function renderResult({ kind, label = "", line = "", time = "", photo = null }) {
  $("#result").className = `result ${kind}`;
  $("#result-mark").textContent = kind === "error" ? "NG" : "OK";
  $("#result-type").textContent = label;
  $("#result-id").textContent = line;
  $("#result-time").textContent = time;
  const img = $("#result-photo");
  if (photo) {
    img.hidden = false;
    img.onload = (e) => URL.revokeObjectURL(e.target.src);
    img.src = URL.createObjectURL(photo);
  } else {
    img.hidden = true;
  }
  $("#camera-guide").hidden = true;
  $("#result").hidden = false;
}

function showResult(punch, photo) {
  const label = TYPE_LABEL[punch.attendanceType];
  if (punch.status === "sent") {
    renderResult({ kind: "success", label, line: `学籍番号 ${punch.studentId}`, time: punch.time, photo });
    setStatus(`${label}を記録しました。`, "success");
  } else if (punch.status === "rejected") {
    beep(220, 0.4);
    renderResult({ kind: "error", label, line: "もう一度かざしてください", time: punch.time, photo });
    setStatus(`${punch.error || "記録できませんでした。"}（学籍番号 ${punch.studentId}）もう一度かざしてください。`, "error");
  } else {
    renderResult({ kind: "warn", label, line: `学籍番号 ${punch.studentId}`, time: punch.time, photo });
    setStatus(`${label}をiPadに保存しました。通信が戻ると自動で送信します。`, "warn");
  }
}

function flash() {
  const element = $("#flash");
  element.hidden = false;
  setTimeout(() => { element.hidden = true; }, 180);
}

function capturePhoto() {
  if (!video.videoWidth) throw new Error("カメラ映像を取得できませんでした。");
  const scale = Math.min(1, 960 / video.videoWidth);
  canvas.width = Math.round(video.videoWidth * scale);
  canvas.height = Math.round(video.videoHeight * scale);
  const context = canvas.getContext("2d");
  context.save();
  if (settings.camera === "user") { // 画面と同じ向き（鏡像）で保存
    context.translate(canvas.width, 0);
    context.scale(-1, 1);
  }
  context.drawImage(video, 0, 0, canvas.width, canvas.height);
  context.restore();
  return new Promise((resolve, reject) => canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("撮影に失敗しました。"))), "image/jpeg", 0.82));
}

let audioContext = null;
function beep(frequency, duration = 0.15) {
  try {
    audioContext = audioContext || new (window.AudioContext || window.webkitAudioContext)();
    const oscillator = audioContext.createOscillator();
    const gain = audioContext.createGain();
    oscillator.frequency.value = frequency;
    gain.gain.value = 0.15;
    oscillator.connect(gain).connect(audioContext.destination);
    oscillator.start();
    oscillator.stop(audioContext.currentTime + duration);
  } catch { /* 音が出せなくても続行 */ }
}

/* ---------------- 管理画面 ---------------- */
function openAdmin() {
  if (mode === "scanning") cancelScan();
  $("#admin").hidden = false;
  $("#pin-area").hidden = false;
  $("#admin-body").hidden = true;
  $("#pin-input").value = "";
  $("#pin-message").textContent = settings.url ? "" : "初期PINは 1234 です。設定後に必ず変更してください。";
  $("#pin-input").focus();
}

function closeAdmin() {
  $("#admin").hidden = true;
}

async function unlockAdmin() {
  if ($("#pin-input").value !== settings.pin) {
    $("#pin-message").textContent = "PINが違います。";
    return;
  }
  $("#pin-area").hidden = true;
  $("#admin-body").hidden = false;
  $("#set-url").value = settings.url;
  $("#set-key").value = settings.key;
  $("#set-camera").value = settings.camera;
  $("#set-cammode").value = settings.camMode;
  $("#set-pin").value = "";
  $("#settings-message").textContent = "";
  await refreshAdmin();
}

async function refreshAdmin() {
  const [pending, rejected, sent] = await Promise.all(["pending", "rejected", "sent"].map(countByStatus));
  let usage = "";
  try {
    const estimate = await navigator.storage.estimate();
    usage = ` ／ 使用容量 約${Math.round(estimate.usage / 1048576)}MB`;
  } catch { /* 非対応 */ }
  $("#storage-info").textContent = `送信済み ${sent}件 ／ 未送信 ${pending}件 ／ 記録不可 ${rejected}件${usage}`;

  const dates = await allDates();
  const select = $("#date-select");
  const previous = select.value;
  select.innerHTML = "";
  for (const date of dates) select.add(new Option(date, date));
  if (dates.includes(previous)) select.value = previous;
  await renderPhotos();
}

const STATUS_LABEL = { sent: "送信済", pending: "未送信", rejected: "記録不可" };

// 保存されている写真を Blob として取り出す（新形式：バイト列／旧形式：Blob のどちらにも対応）
const photoBlob = (punch) => punch.photoBuf ? new Blob([punch.photoBuf], { type: "image/jpeg" }) : punch.photo;

async function renderPhotos() {
  const list = $("#photo-list");
  list.querySelectorAll("img").forEach((img) => URL.revokeObjectURL(img.src));
  list.innerHTML = "";
  const date = $("#date-select").value;
  if (!date) { list.textContent = "写真はまだありません。"; return; }
  const punches = (await punchesByIndex("date", date)).sort((a, b) => b.capturedAt.localeCompare(a.capturedAt));
  for (const punch of punches) {
    const item = document.createElement("figure");
    item.className = `photo-item ${punch.status}`;
    const img = document.createElement("img");
    img.src = URL.createObjectURL(photoBlob(punch));
    img.alt = "";
    const caption = document.createElement("figcaption");
    caption.textContent = `${punch.time} ${TYPE_LABEL[punch.attendanceType]} ${punch.name || punch.studentId} [${STATUS_LABEL[punch.status]}]`;
    if (punch.error && punch.status !== "sent") caption.title = punch.error;
    item.append(img, caption);
    item.addEventListener("click", () => showViewer(punch));
    list.append(item);
  }
}

function showViewer(punch) {
  const img = $("#viewer-img");
  img.src = URL.createObjectURL(photoBlob(punch));
  $("#viewer-caption").textContent = `${punch.date} ${punch.time} ${TYPE_LABEL[punch.attendanceType]} ${punch.name || ""} 学籍番号${punch.studentId} [${STATUS_LABEL[punch.status]}] ${punch.status !== "sent" ? punch.error || "" : ""}\n写真照合ID: ${punch.photoReference}`;
  $("#viewer").hidden = false;
}

// 旧形式（Blob）の写真を読み出す。直接読めない場合は、表示できる経路で一度描き直して取り出す（Safari対策）
async function photoBytes(blob) {
  try {
    return new Uint8Array(await blob.arrayBuffer());
  } catch (firstError) {
    const url = URL.createObjectURL(blob);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      const c = document.createElement("canvas");
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      c.getContext("2d").drawImage(img, 0, 0);
      const fresh = await new Promise((resolve, reject) =>
        c.toBlob((b) => (b ? resolve(b) : reject(new Error("写真の変換に失敗しました。"))), "image/jpeg", 0.9));
      return new Uint8Array(await fresh.arrayBuffer());
    } finally {
      URL.revokeObjectURL(url);
    }
  }
}

async function exportDay() {
  const date = $("#date-select").value;
  if (!date) return;
  const punches = (await punchesByIndex("date", date)).sort((a, b) => a.capturedAt.localeCompare(b.capturedAt));
  const csvRows = [["日付", "時刻", "登録の種類", "学籍番号", "氏名", "送信状態", "写真ファイル", "event_id", "エラー"]];
  const files = [];
  let unreadable = 0;
  for (const punch of punches) {
    let data = null;
    try {
      data = punch.photoBuf ? new Uint8Array(punch.photoBuf) : await photoBytes(punch.photo);
    } catch (error) {
      console.warn(error);
      unreadable++;
    }
    if (data) files.push({ name: `${date}/${punch.photoReference}`, data });
    csvRows.push([punch.date, punch.time, TYPE_LABEL[punch.attendanceType], punch.studentId, punch.name, STATUS_LABEL[punch.status], data ? punch.photoReference : "（写真を読み出せませんでした）", punch.eventId, punch.status === "sent" ? "" : punch.error]);
  }
  const notice = () => { if (unreadable) alert(`${unreadable}件の写真を読み出せませんでした。一覧CSVには記録があります。`); };
  const csv = "\uFEFF" + csvRows.map((row) => row.map((v) => `"${String(v ?? "").replace(/"/g, '""')}"`).join(",")).join("\r\n");
  files.push({ name: `${date}/一覧.csv`, data: new TextEncoder().encode(csv) });
  const zip = new File([buildZip(files)], `出席管理写真_${date}.zip`, { type: "application/zip" });
  if (navigator.canShare?.({ files: [zip] })) {
    try { await navigator.share({ files: [zip], title: zip.name }); notice(); return; } catch (error) { if (error.name === "AbortError") return; }
  }
  const link = document.createElement("a");
  link.href = URL.createObjectURL(zip);
  link.download = zip.name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
  notice();
}

async function deleteDay() {
  const date = $("#date-select").value;
  if (!date) return;
  const punches = await punchesByIndex("date", date);
  const unsent = punches.filter((p) => p.status === "pending").length;
  const message = `${date} の写真 ${punches.length}件を iPad から削除します。` +
    (unsent ? `\n※未送信が ${unsent}件あります。削除するとスプレッドシートに記録されません。` : "") +
    "\n先にZIPで書き出しましたか？";
  if (!confirm(message)) return;
  for (const punch of punches) await deletePunch(punch.eventId);
  await refreshAdmin();
  updateQueueBadge();
}

async function saveSettings() {
  const url = $("#set-url").value.trim();
  if (url && !/^https:\/\/script\.google\.com\/.+\/exec$/.test(url)) {
    $("#settings-message").textContent = "Apps Script URL は https://script.google.com/…/exec の形式で入力してください。";
    return;
  }
  const newPin = $("#set-pin").value.trim();
  if (newPin && !/^[0-9]{4,8}$/.test(newPin)) {
    $("#settings-message").textContent = "PINは4〜8桁の数字にしてください。";
    return;
  }
  const cameraChanged = $("#set-camera").value !== settings.camera || $("#set-cammode").value !== settings.camMode;
  settings.save({ url, key: $("#set-key").value.trim(), camera: $("#set-camera").value, camMode: $("#set-cammode").value, pin: newPin || undefined });
  if (cameraChanged) stopCamera();
  $("#settings-message").textContent = "保存しました。" + (cameraChanged ? "カメラの設定は、次の打刻から反映されます。" : "");
}

async function testConnection() {
  $("#settings-message").textContent = "接続中…";
  try {
    const result = await callApi({ action: "ping" }, 15000);
    $("#settings-message").textContent = `接続できました。名簿登録数: ${result.rosterCount ?? "?"}名`;
  } catch (error) {
    $("#settings-message").textContent = `接続できませんでした: ${error.message}（先に「保存」を押してください）`;
  }
}

/* ---------------- ZIP（無圧縮）作成 ---------------- */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();
function crc32(data) {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) crc = CRC_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
function buildZip(files) {
  const encoder = new TextEncoder();
  const now = new Date();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const parts = [];
  const central = [];
  let offset = 0;
  for (const file of files) {
    const name = encoder.encode(file.name);
    const crc = crc32(file.data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true); // UTF-8 ファイル名
    local.setUint16(8, 0, true);
    local.setUint16(10, dosTime, true);
    local.setUint16(12, dosDate, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, file.data.length, true);
    local.setUint32(22, file.data.length, true);
    local.setUint16(26, name.length, true);
    parts.push(local, name, file.data);
    const entry = new DataView(new ArrayBuffer(46));
    entry.setUint32(0, 0x02014b50, true);
    entry.setUint16(4, 20, true);
    entry.setUint16(6, 20, true);
    entry.setUint16(8, 0x0800, true);
    entry.setUint16(12, dosTime, true);
    entry.setUint16(14, dosDate, true);
    entry.setUint32(16, crc, true);
    entry.setUint32(20, file.data.length, true);
    entry.setUint32(24, file.data.length, true);
    entry.setUint16(28, name.length, true);
    entry.setUint32(42, offset, true);
    central.push(entry, name);
    offset += 30 + name.length + file.data.length;
  }
  const centralSize = central.reduce((sum, part) => sum + part.byteLength, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end]);
}

/* ---------------- イベント ---------------- */
document.querySelectorAll(".type-button").forEach((button) => {
  button.addEventListener("click", () => {
    if (mode === "busy") return;
    attendanceType = button.dataset.type;
    document.querySelectorAll(".type-button").forEach((item) => {
      const selected = item === button;
      item.classList.toggle("selected", selected);
      item.setAttribute("aria-pressed", String(selected));
    });
    if (mode === "scanning") setStatus(`${TYPE_LABEL[attendanceType]}：QRコードをカメラにかざしてください。`);
  });
});
$("#start-button").addEventListener("click", startScan);
$("#cancel-button").addEventListener("click", () => { if (mode === "scanning") cancelScan(); });
$("#admin-open").addEventListener("click", openAdmin);
$("#admin-close").addEventListener("click", closeAdmin);
$("#pin-submit").addEventListener("click", unlockAdmin);
$("#pin-input").addEventListener("keydown", (e) => { if (e.key === "Enter") unlockAdmin(); });
$("#date-select").addEventListener("change", renderPhotos);
$("#export-button").addEventListener("click", () => exportDay().catch((e) => alert(`書き出しに失敗しました: ${e.message}`)));
$("#delete-button").addEventListener("click", deleteDay);
$("#resend-button").addEventListener("click", async () => {
  const sent = await resendPending();
  await refreshAdmin();
  alert(`${sent}件を送信しました。`);
});
$("#save-settings").addEventListener("click", saveSettings);
$("#test-connection").addEventListener("click", testConnection);
$("#viewer").addEventListener("click", () => { URL.revokeObjectURL($("#viewer-img").src); $("#viewer").hidden = true; });

window.addEventListener("online", resendPending);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") { keepAwake(); resendPending(); }
});
setInterval(resendPending, RETRY_INTERVAL_MS);
setInterval(() => {
  const now = new Date();
  $("#clock").textContent = `${now.getMonth() + 1}/${now.getDate()} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
}, 1000);

if ("serviceWorker" in navigator) navigator.serviceWorker.register("service-worker.js").catch(console.warn);
goIdle();
updateQueueBadge();
resendPending();
if (!settings.url || !settings.key) setStatus("最初に右上の ⚙ から設定してください（初期PIN: 1234）。", "warn");
