"use strict";
const GOOGLE_CLIENT_ID =
  "30097772627-p5tt4ma2vivtfk7erb2j3912eie0tv3o.apps.googleusercontent.com";
const GOOGLE_API_KEY = "AIzaSyBAYtRW9s0IQEFi4lEU7L9TZZqAKz5AjO0";
const GOOGLE_APP_ID = "30097772627";
const SCOPE =
  "https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/userinfo.profile";
const CHECKLIST_CORE = window.InstaCheckListCore;
if (!CHECKLIST_CORE) throw new Error("InstaCheckList core could not be loaded.");
const LOG_SHEET = CHECKLIST_CORE.SHEETS.log,
  ITEM_ID_HEADER = CHECKLIST_CORE.ITEM_ID_HEADER,
  TEMPLATE_HEADERS = CHECKLIST_CORE.TEMPLATE_HEADERS;
const $ = (id) => document.getElementById(id);
const dom = {
  setup: $("setup"),
  scanner: $("scanner"),
  workspace: $("workspace"),
  selectSheetBtn: $("selectSheetBtn"),
  changeSheetBtn: $("changeSheetBtn"),
  setupStatus: $("setupStatus"),
  video: $("video"),
  cameraMessage: $("cameraMessage"),
  serialInput: $("serialInput"),
  openDeviceBtn: $("openDeviceBtn"),
  cameraToggleBtn: $("cameraToggleBtn"),
  newScanBtn: $("newScanBtn"),
  serialLabel: $("serialLabel"),
  syncBar: $("syncBar"),
  progress: $("progress"),
  checklist: $("checklist"),
  emptyItems: $("emptyItems"),
  toast: $("toast"),
};
const state = {
  token: "",
  expires: 0,
  tokenClient: null,
  pickerReady: false,
  spreadsheetId: "",
  folderId: "",
  folderName: "",
  folderSelectionOnly: false,
  sheetTitle: "",
  items: [],
  logs: new Map(),
  serial: "",
  userName: "Googleユーザー",
  stream: null,
  reader: null,
  scanning: false,
  scanBusy: false,
  scanTimer: null,
  saving: false,
  pendingReload: false,
};
let saveQueue = Promise.resolve();
let checklistRepository;
const esc = (s) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
function toast(message) {
  dom.toast.textContent = message;
  dom.toast.classList.add("show");
  clearTimeout(toast.t);
  toast.t = setTimeout(() => dom.toast.classList.remove("show"), 2600);
}
function friendlyError(text) {
  return /service is currently unavailable|backend error|503/i.test(
    String(text),
  )
    ? "Googleサービスが一時的に利用できません。通信状態を確認し、しばらく待ってから再試行してください。"
    : text;
}
function status(text, kind = "ready") {
  const target = $("syncText");
  if (target) target.textContent = friendlyError(text);
  else dom.syncBar.textContent = friendlyError(text);
  dom.syncBar.dataset.kind = kind;
}
function setupStatus(text, error = false) {
  dom.setupStatus.textContent = text;
  dom.setupStatus.classList.toggle("error", error);
}
function updateFolderUi() {
  const ready = Boolean(state.folderId),
    status = $("folderStatus");
  status.textContent = ready
    ? `保存先: ${state.folderName || state.folderId}`
    : "保存先が選択されていません";
  status.classList.toggle("selected", ready);
  dom.selectSheetBtn.disabled = !ready;
  $("createSheetBtn").disabled = !ready;
}
function initGoogle() {
  if (window.google?.accounts?.oauth2 && !state.tokenClient)
    state.tokenClient = google.accounts.oauth2.initTokenClient({
      client_id: GOOGLE_CLIENT_ID,
      scope: SCOPE,
      include_granted_scopes: false,
      callback: () => {},
    });
  if (window.gapi && !state.pickerReady)
    gapi.load("picker", () => (state.pickerReady = true));
}
function authorize(forceAccount = false) {
  return new Promise((resolve, reject) => {
    initGoogle();
    if (!forceAccount && state.token && Date.now() < state.expires - 60000)
      return resolve();
    if (!state.tokenClient)
      return reject(
        new Error("Google認証の読み込み中です。数秒後に再試行してください。"),
      );
    if (forceAccount) {
      state.token = "";
      state.expires = 0;
    }
    state.tokenClient.callback = (r) => {
      if (r.error) return reject(new Error(r.error));
      state.token = r.access_token;
      state.expires = Date.now() + (Number(r.expires_in) || 3600) * 1000;
      localStorage.setItem("instachecklist-google-authorized-v2", "true");
      resolve();
    };
    const previouslyAuthorized =
      localStorage.getItem("instachecklist-google-authorized-v2") === "true";
    state.tokenClient.requestAccessToken({
      prompt: forceAccount
        ? "select_account"
        : state.token || previouslyAuthorized
          ? ""
          : "consent",
    });
  });
}
async function api(url, options = {}) {
  await authorize();
  const response = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${state.token}`,
      ...(options.headers || {}),
    },
  });
  if (!response.ok) {
    let detail = "";
    try {
      detail = (await response.json()).error?.message || "";
    } catch {}
    throw new Error(detail || `Google API error (${response.status})`);
  }
  return response.status === 204 ? {} : response.json();
}
async function loadUser() {
  try {
    const u = await api("https://www.googleapis.com/oauth2/v3/userinfo");
    state.userName = u.name || u.email || state.userName;
  } catch {}
}
async function driveFile(id, fields = "id,name,parents,driveId") {
  return api(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}?supportsAllDrives=true&fields=${encodeURIComponent(fields)}`,
  );
}
async function verifySheetFolder(id) {
  if (!state.folderId)
    throw new Error("先に保存先フォルダを選択してください。");
  const file = await driveFile(id);
  if (!(file.parents || []).includes(state.folderId))
    throw new Error(
      "選択したSpreadsheetは指定した保存先フォルダ直下にありません。",
    );
}
async function chooseFolder() {
  try {
    await authorize();
    initGoogle();
    if (!state.pickerReady)
      throw new Error(
        "Google Pickerを準備中です。数秒後に再試行してください。",
      );
    const view = new google.picker.DocsView(google.picker.ViewId.FOLDERS)
      .setIncludeFolders(true)
      .setSelectFolderEnabled(true)
      .setMimeTypes("application/vnd.google-apps.folder");
    new google.picker.PickerBuilder()
      .addView(view)
      .setOAuthToken(state.token)
      .setDeveloperKey(GOOGLE_API_KEY)
      .setAppId(GOOGLE_APP_ID)
      .setOrigin(location.origin)
      .setTitle("保存先の共有フォルダを選択")
      .setCallback(async (data) => {
        if (data.action !== google.picker.Action.PICKED) {
          state.folderSelectionOnly = false;
          return;
        }
        try {
          const folder = await driveFile(
            data.docs[0].id,
            "id,name,driveId,shared,capabilities(canAddChildren)",
          );
          if (!folder.driveId && !folder.shared)
            throw new Error(
              "共有設定されていないフォルダです。共有フォルダまたは共有ドライブを選択してください。",
            );
          if (folder.capabilities?.canAddChildren === false)
            throw new Error(
              "このフォルダへファイルを追加する権限がありません。",
            );
          state.folderId = folder.id;
          state.folderName = folder.name || "選択済みフォルダ";
          localStorage.setItem("instachecklist-folder-id", state.folderId);
          localStorage.setItem("instachecklist-folder-name", state.folderName);
          updateFolderUi();
          if (!state.folderSelectionOnly) window.showStorageStep?.("file");
          setupStatus("保存先フォルダを選択しました");
        } catch (e) {
          setupStatus(e.message, true);
        } finally {
          state.folderSelectionOnly = false;
        }
      })
      .build()
      .setVisible(true);
  } catch (e) {
    state.folderSelectionOnly = false;
    setupStatus(e.message, true);
  }
}
async function chooseSheet(expectedId = "") {
  try {
    if (!state.folderId)
      throw new Error("先に保存先の共有フォルダを選択してください。");
    await authorize();
    initGoogle();
    if (!state.pickerReady)
      throw new Error(
        "Google Pickerを準備中です。数秒後に再試行してください。",
      );
    const view = new google.picker.DocsView()
      .setMimeTypes("application/vnd.google-apps.spreadsheet")
      .setIncludeFolders(true)
      .setSelectFolderEnabled(false)
      .setMode(google.picker.DocsViewMode.LIST);
    if (expectedId) view.setFileIds(expectedId);
    const builder = new google.picker.PickerBuilder().addView(view);
    if (!expectedId) builder.addView(new google.picker.DocsView()
      .setMimeTypes("application/vnd.google-apps.spreadsheet")
      .setIncludeFolders(true)
      .setSelectFolderEnabled(false)
      .setMode(google.picker.DocsViewMode.LIST)
      .setEnableDrives(true));
    builder
      .setOAuthToken(state.token)
      .setDeveloperKey(GOOGLE_API_KEY)
      .setAppId(GOOGLE_APP_ID)
      .setOrigin(location.origin)
      .setCallback(async (data) => {
        if (data.action !== google.picker.Action.PICKED) return;
        setupStatus("Spreadsheetを確認しています…");
        try {
          if (expectedId && data.docs[0].id !== expectedId)
            throw new Error("共有リンクのSpreadsheetを選択してください。");
          state.spreadsheetId = data.docs[0].id;
          localStorage.setItem("instachecklist-sheet-id", state.spreadsheetId);
          await Promise.all([loadUser(), loadWorkbook()]);
          dom.setup.hidden = true;
          dom.scanner.hidden = false;
          document
            .getElementById("storageFlowModal")
            ?.classList.remove("is-open");
          document
            .getElementById("storageFlowModal")
            ?.setAttribute("aria-hidden", "true");
          setupStatus("接続済み");
          const serial = new URLSearchParams(location.search).get("serial")?.trim();
          if (serial) await openDevice(serial);
          else startCamera();
        } catch (e) {
          setupStatus(e.message, true);
        }
      })
      .build()
      .setVisible(true);
  } catch (e) {
    setupStatus(e.message, true);
  }
}
async function createSpreadsheet() {
  const createButton = $("createSheetBtn");
  dom.selectSheetBtn.disabled = true;
  createButton.disabled = true;
  setupStatus("新しいSpreadsheetを作成しています…");
  try {
    if (!state.folderId)
      throw new Error("先に保存先の共有フォルダを選択してください。");
    const projectName = $("newProjectName").value.trim();
    if (!projectName) throw new Error("案件名を入力してください。");
    await authorize();
    const metadata = {
        name: projectName,
        mimeType: "application/vnd.google-apps.spreadsheet",
        parents: [state.folderId],
      };
    const created = await api(
      "https://www.googleapis.com/drive/v3/files?supportsAllDrives=true&fields=id",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(metadata),
      },
    );
    state.spreadsheetId = created.id;
    state.sheetTitle = "シート1";
    localStorage.setItem("instachecklist-sheet-id", state.spreadsheetId);
    const meta = await api(sheetsUrl("?fields=sheets.properties"));
    state.sheetTitle = meta.sheets[0].properties.title;
    await valuesUpdate(`${state.sheetTitle}!A1:I1`, [TEMPLATE_HEADERS]);
    await batchUpdate([{ addSheet: { properties: { title: "記入例" } } }]);
    await valuesUpdate("記入例!A1:C12", [
      ["記入例（説明専用・作業対象ではありません）", "実際の項目は最初の作業用シートに入力してください。"],
      ["列・項目", "入力内容と形式", "具体例"],
      ["A 有効/無効", "表示する項目は有効。無効・空欄は表示されません。true、1、yes、on、✓も有効です。", "有効"],
      ["B 順番", "表示順を数値で指定。空欄は行順を使用します。", "1"],
      ["C 大項目", "項目をまとめる見出し。任意。", "BIOS設定"],
      ["D 中項目/参照値", "中項目または参照情報。任意。", "セキュリティ設定"],
      ["E 小項目/参照値", "チェックする項目の名前。空欄なら中項目を表示します。", "Secure Boot"],
      ["F 作業指示補足", "作業者に表示する手順や確認内容。任意。", "Enabledであることを確認"],
      ["G 作業確認", "項目定義の補足欄。通常のチェック画面には表示されません。任意。", "設定画面で確認"],
      ["H 固有値(MACアドレスなど)", "true、1、yes、onで作業メモの入力を必須にします（項目設定がある場合はそちらが優先）。任意。", "true"],
      ["I 作業メモ", "作業メモの初期値。任意。", "設定値を記録"],
      ["ID列", "アプリが項目識別用IDを自動管理します。入力・変更しないでください。", "自動生成"]
    ]);
    await batchUpdate([{ addSheet: { properties: { title: CHECKLIST_CORE.SHEETS.settings, hidden: true } } }]);
    await valuesUpdate(`${CHECKLIST_CORE.SHEETS.settings}!A2:I2`, [["project", "", "", "", "", "", projectName, "", ""]]);
    await Promise.all([loadUser(), loadWorkbook()]);
    dom.setup.hidden = true;
    dom.scanner.hidden = false;
    $("sharingNotice").hidden = false;
    setupStatus("新しいチェックシートを作成しました");
    toast("同時作業する方を共有設定をしてください。");
    startCamera();
  } catch (e) {
    setupStatus(e.message || "Spreadsheetを作成できませんでした。", true);
  } finally {
    updateFolderUi();
  }
}
const sheetsUrl = (path = "") =>
  `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(state.spreadsheetId)}${path}`;
async function batchUpdate(requests) {
  return api(sheetsUrl(":batchUpdate"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ requests }),
  });
}
async function valuesGet(range) {
  return api(
    sheetsUrl(`/values/${encodeURIComponent(range)}?majorDimension=ROWS`),
  );
}
async function valuesUpdate(range, values) {
  return api(
    sheetsUrl(`/values/${encodeURIComponent(range)}?valueInputOption=RAW`),
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ values }),
    },
  );
}
function repository() {
  if (!checklistRepository) {
    const Repository = window.InstaCheckListGoogleRepository.GoogleWorkspaceRepository;
    checklistRepository = new Repository({
      getSheetTitle: () => state.sheetTitle,
      valuesGet,
      valuesUpdate,
      createId: uuid,
      batchValuesUpdate: (data) => api(sheetsUrl("/values:batchUpdate"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ valueInputOption: "RAW", data }),
      }),
    });
  }
  return checklistRepository;
}
async function loadWorkbook() {
  const meta = await api(sheetsUrl("?fields=sheets.properties"));
  const visible = meta.sheets.find(
    (s) => s.properties.title !== LOG_SHEET && s.properties.title !== "記入例" && !s.properties.hidden,
  );
  if (!visible) throw new Error("作業用シートが見つかりません。");
  state.sheetTitle = visible.properties.title;
  await ensureLogSheet(meta.sheets);
  await loadItems();
  await window.loadChecklistSettings?.();
  if (state.serial) await loadLogs();
}
async function ensureLogSheet(sheets) {
  if (sheets.some((s) => s.properties.title === LOG_SHEET)) return;
  await batchUpdate([
    { addSheet: { properties: { title: LOG_SHEET, hidden: true } } },
  ]);
  await valuesUpdate(`${LOG_SHEET}!A1:H1`, [
    [
      "シリアル番号",
      "項目ID",
      "完了日時",
      "ユーザー名",
      "固有値",
      "作業メモ",
      "大項目",
      "項目名",
    ],
  ]);
}
function uuid() {
  return crypto.randomUUID
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}
async function loadItems() {
  state.items = await repository().listItems();
}
async function loadLogs(renderNow = true) {
  state.logs = await repository().listDeviceResults(state.serial);
  if (renderNow) render();
}
function render() {
  let lastMajor = "";
  dom.checklist.innerHTML = state.items
    .map((item) => {
      const log = state.logs.get(item.id),
        configured=window.getChecklistItemAction?.(item.id),needsMemo=configured?configured==="input":/^(true|1|yes|on)$/i.test(String(item.uniqueLabel).trim()),
        audit = log
          ? `<span class="check-audit">${esc(log.date)}<br>${esc(log.user)}</span>`
          : "";
      const heading =
        item.major !== lastMajor
          ? `<h2 class="group-title">${esc(item.major || "チェック項目")}</h2>`
          : "";
      lastMajor = item.major;
      const result = needsMemo
        ? `<div class="fields"><label>作業メモ <span class="required">必須</span><textarea class="memo" rows="2">${esc(log?.memo || item.memoDefault)}</textarea></label></div>${log ? `<p class="audit">✓ ${esc(log.date)}　${esc(log.user)}</p>` : ""}`
        : `<div class="check-cluster"><button class="check-btn" aria-label="完了を切り替える">✓</button>${audit}</div>`;
      return `${heading}<article class="item ${log ? "done" : ""} ${needsMemo ? "memo-required" : ""}" data-id="${esc(item.id)}"><div class="item-top"><div><span class="order">${esc(item.order)}</span><h3>${esc(item.small || item.middle || "名称未設定")}</h3>${item.middle && item.small ? `<p class="middle">${esc(item.middle)}</p>` : ""}${item.instruction ? `<p class="instruction">${esc(item.instruction)}</p>` : ""}</div></div><div class="worker-area">${result}</div></article>`;
    })
    .join("");
  dom.emptyItems.hidden = state.items.length > 0;
  dom.checklist
    .querySelectorAll(".check-btn")
    .forEach((b) =>
      b.addEventListener("click", () => toggleItem(b.closest(".item"))),
    );
  dom.checklist
    .querySelectorAll(".memo-required .memo")
    .forEach((m) =>
      m.addEventListener("change", () => saveMemoItem(m.closest(".item"))),
    );
  updateProgress();
}
function updateProgress() {
  const done = dom.checklist.querySelectorAll(".item.done").length,
    total = state.items.length;
  dom.progress.firstElementChild.style.width = `${total ? (done / total) * 100 : 0}%`;
  const label = $("syncProgress");
  if (label) label.textContent = `${done}/${total} 確認済み`;
}
function enqueueSave(task) {
  state.saving = true;
  saveQueue = saveQueue.then(task, task).finally(() => {
    state.saving = false;
  });
  return saveQueue;
}
function localDate() {
  return new Intl.DateTimeFormat("ja-JP", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
    timeZone: "Asia/Tokyo",
  }).format(new Date());
}
function toggleItem(el) {
  const id = el.dataset.id;
  el.classList.toggle("done");
  updateProgress();
  status("保存中…", "saving");
  enqueueSave(async () => {
    try {
      await loadItems();
      await loadLogs(false);
      const item = state.items.find((x) => x.id === id),
        existing = state.logs.get(id);
      if (!item)
        throw new Error(
          "この項目はSpreadsheet側で削除または無効化されました。",
        );
      if (existing) {
        await batchUpdate([
          {
            deleteDimension: {
              range: {
                sheetId: await logSheetId(),
                dimension: "ROWS",
                startIndex: existing.row - 1,
                endIndex: existing.row,
              },
            },
          },
        ]);
        state.logs.delete(id);
      } else {
        const date = localDate();
        await api(
          sheetsUrl(
            `/values/${encodeURIComponent(LOG_SHEET + "!A:H")}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
          ),
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              values: [
                [
                  state.serial,
                  id,
                  date,
                  state.userName,
                  "",
                  "",
                  item.major,
                  item.small || item.middle,
                ],
              ],
            }),
          },
        );
        state.logs.set(id, {
          date,
          user: state.userName,
          unique: "",
          memo: "",
        });
      }
      await loadItems();
      await loadLogs();
      status(`保存済み · ${new Date().toLocaleTimeString("ja-JP")}`, "saved");
    } catch (e) {
      await loadLogs().catch(() => render());
      status(`保存失敗: ${e.message}`, "error");
      toast(e.message || "保存できませんでした。");
    }
  });
}
function saveMemoItem(el) {
  const id = el.dataset.id,
    input = el.querySelector(".memo"),
    memo = input.value.trim();
  let error = el.querySelector(".item-validation-error");
  if (!error) {
    error = document.createElement("p");
    error.className = "validation-error item-validation-error";
    input.after(error);
  }
  if (!memo) {
    error.textContent = "作業メモを入力してください。";
    toast(error.textContent);
    return;
  }
  const validation = window.validateItemValue?.(id, memo);
  error.textContent = validation || "";
  if (validation) {
    toast(validation);
    input.focus();
    return;
  }
  el.classList.add("done");
  updateProgress();
  status("保存中…", "saving");
  enqueueSave(async () => {
    try {
      await loadItems();
      await loadLogs(false);
      const item = state.items.find((x) => x.id === id),
        existing = state.logs.get(id);
      if (!item)
        throw new Error(
          "この項目はSpreadsheet側で削除または無効化されました。",
        );
      const date = localDate(),
        row = [
          state.serial,
          id,
          date,
          state.userName,
          "",
          memo,
          item.major,
          item.small || item.middle,
        ];
      if (existing)
        await valuesUpdate(`${LOG_SHEET}!A${existing.row}:H${existing.row}`, [
          row,
        ]);
      else
        await api(
          sheetsUrl(
            `/values/${encodeURIComponent(LOG_SHEET + "!A:H")}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
          ),
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ values: [row] }),
          },
        );
      state.logs.set(id, {
        row: existing?.row,
        date,
        user: state.userName,
        unique: "",
        memo,
      });
      await loadItems();
      await loadLogs();
      status(`保存済み · ${new Date().toLocaleTimeString("ja-JP")}`, "saved");
    } catch (e) {
      await loadLogs().catch(() => render());
      status(`保存失敗: ${e.message}`, "error");
      toast(e.message || "保存できませんでした。");
    }
  });
}
async function logSheetId() {
  const m = await api(sheetsUrl("?fields=sheets.properties"));
  return m.sheets.find((s) => s.properties.title === LOG_SHEET).properties
    .sheetId;
}
async function openDevice(serial = dom.serialInput.value.trim()) {
  const error = $("serialValidationError");
  if (!serial) {
    if (error) error.textContent = "シリアル番号を入力してください。";
    return toast("シリアル番号を入力してください。");
  }
  const validation = window.validateSerial?.(serial);
  if (error) error.textContent = validation || "";
  if (validation) {
    toast(validation);
    dom.serialInput.focus();
    return;
  }
  state.serial = serial;
  dom.serialLabel.textContent = serial;
  dom.scanner.hidden = true;
  dom.workspace.hidden = false;
  stopCamera();
  status("最新データを読み込み中…");
  try {
    await loadItems();
    await window.loadChecklistSettings?.();
    await loadLogs();
    status("準備完了");
  } catch (e) {
    status(e.message, "error");
  }
}
async function startCamera() {
  if (state.stream) return;
  try {
    state.stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 } },
      audio: false,
    });
    dom.video.srcObject = state.stream;
    await dom.video.play();
    dom.cameraMessage.hidden = true;
    state.scanning = true;
    state.scanTimer = window.setInterval(scanFrame, 650);
  } catch {
    dom.cameraMessage.textContent =
      "カメラを利用できません。手入力してください。";
  }
}
function stopCamera() {
  state.scanning = false;
  clearInterval(state.scanTimer);
  state.scanTimer = null;
  state.reader?.reset?.();
  state.reader = null;
  state.stream?.getTracks().forEach((t) => t.stop());
  state.stream = null;
  dom.video.srcObject = null;
}
function decodeWithQuagga(canvas) {
  return new Promise((resolve) => {
    if (!window.Quagga) return resolve("");
    Quagga.decodeSingle({
      src: canvas.toDataURL("image/jpeg", 0.92), numOfWorkers: 0, locate: true,
      inputStream: { size: 1280 }, locator: { patchSize: "medium", halfSample: false },
      decoder: { readers: ["code_128_reader", "code_39_reader", "ean_reader", "ean_8_reader", "i2of5_reader"] },
    }, (result) => resolve(result?.codeResult?.code || ""));
  });
}
async function scanFrame() {
  if (!state.scanning || dom.video.readyState < 2 || state.scanBusy) return;
  state.scanBusy = true;
  let rawValue = "";
  try {
    if ("BarcodeDetector" in window) try {
      const detector =
        scanFrame.detector ||
        (scanFrame.detector = new BarcodeDetector({
          formats: [
            "code_128",
            "code_39",
            "ean_13",
            "ean_8",
            "qr_code",
            "data_matrix",
          ],
        }));
      const codes = await detector.detect(dom.video);
      rawValue = codes[0]?.rawValue || "";
    } catch {}
    const canvas = document.createElement("canvas");
    const sourceWidth = dom.video.videoWidth || 640;
    const sourceHeight = dom.video.videoHeight || 480;
    const scale = Math.min(1, 1280 / sourceWidth);
    canvas.width = Math.round(sourceWidth * scale);
    canvas.height = Math.round(sourceHeight * scale);
    const context = canvas.getContext("2d", { willReadFrequently: true });
    context.drawImage(dom.video, 0, 0, canvas.width, canvas.height);
    if (!rawValue && window.jsQR) {
      const image = context.getImageData(0, 0, canvas.width, canvas.height);
      rawValue = window.jsQR(image.data, image.width, image.height)?.data || "";
    }
    if (!rawValue && window.ZXing) try {
      if (!state.reader) {
        const hints = new Map();
        hints.set(ZXing.DecodeHintType.POSSIBLE_FORMATS, [ZXing.BarcodeFormat.CODE_128, ZXing.BarcodeFormat.CODE_39, ZXing.BarcodeFormat.EAN_13, ZXing.BarcodeFormat.EAN_8, ZXing.BarcodeFormat.ITF]);
        hints.set(ZXing.DecodeHintType.TRY_HARDER, true);
        state.reader = new ZXing.MultiFormatReader();
        state.reader.setHints(hints);
      }
      const source = new ZXing.HTMLCanvasElementLuminanceSource(canvas);
      const bitmap = new ZXing.BinaryBitmap(new ZXing.HybridBinarizer(source));
      rawValue = state.reader.decodeWithState(bitmap)?.getText?.() || "";
    } catch {}
    if (!rawValue) rawValue = await decodeWithQuagga(canvas);
    if (!rawValue || !state.scanning) return;
    dom.serialInput.value = rawValue;
    stopCamera();
    openDevice(rawValue);
  } catch {}
  finally { state.scanBusy = false; }
}
function moveToNextDevice() {
  state.serial = "";
  state.logs.clear();
  dom.workspace.hidden = true;
  dom.scanner.hidden = false;
  dom.serialInput.value = "";
  startCamera();
}
$("selectFolderBtn").addEventListener("click", chooseFolder);
dom.selectSheetBtn.addEventListener("click", () => chooseSheet());
dom.changeSheetBtn.addEventListener("click", () => chooseSheet());
dom.openDeviceBtn.addEventListener("click", () => openDevice());
dom.serialInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") openDevice();
});
dom.cameraToggleBtn.addEventListener("click", () =>
  state.stream ? stopCamera() : startCamera(),
);
dom.newScanBtn.addEventListener("click", () => {
  const pending = state.items.filter((i) => !state.logs.has(i.id));
  if (!pending) return moveToNextDevice();
  $("incompleteList").innerHTML = pending
    .map((i) => `<li>${esc(i.small || i.middle || "名称未設定")}</li>`)
    .join("");
  $("incompleteModal").classList.add("is-open");
});
$("cancelNewDeviceBtn").addEventListener("click", () =>
  $("incompleteModal").classList.remove("is-open"),
);
$("confirmNewDeviceBtn").addEventListener("click", () => {
  $("incompleteModal").classList.remove("is-open");
  moveToNextDevice();
});
window.addEventListener("load", initGoogle);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) stopCamera();
});
