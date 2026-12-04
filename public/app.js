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
const DRIVE_FILES = "https://www.googleapis.com/drive/v3/files";
const FOLDER_MIME = "application/vnd.google-apps.folder";
const SHEET_MIME = "application/vnd.google-apps.spreadsheet";
const projectFlow = { folder: null, busy: false, draft: null, candidates: [] };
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
  const folder = projectFlow.folder || (state.folderId ? { id: state.folderId, name: state.folderName } : null);
  const target = $("folderStatus");
  target.textContent = folder ? `保存先: ${folder.name || folder.id}` : "保存先が選択されていません";
  target.classList.toggle("selected", Boolean(folder));
  const locked = projectFlow.busy;
  dom.selectSheetBtn.disabled = locked || !folder;
  $("createSheetBtn").disabled = locked || !projectFlow.folder || folder?.capabilities?.canAddChildren === false;
  for (const id of ["selectFolderBtn", "newProjectBtn", "selectProjectParentBtn", "changeStorageFolderBtn"])
    $(id).disabled = locked;
  for (const button of $("folderSheetList").querySelectorAll("button")) button.disabled = locked;
}
function storageStatus(message, error = false) {
  setupStatus(message, error);
  for (const id of ["storageFolderMessage", "storageFileMessage"]) {
    $(id).textContent = friendlyError(message);
    $(id).classList.toggle("error", error);
  }
}
function resetProjectFlow() {
  if (projectFlow.busy) return false;
  projectFlow.folder = null;
  projectFlow.candidates = [];
  $("projectCreatePane").hidden = true;
  $("newProjectBtn").setAttribute("aria-expanded", "false");
  $("folderSheetList").replaceChildren();
  $("storageFolderMessage").textContent = "";
  $("storageFileMessage").textContent = "";
  updateFolderUi();
  return true;
}
function rememberFolder(folder) {
  state.folderId = folder.id;
  state.folderName = folder.name || "選択済みフォルダ";
  localStorage.setItem("instachecklist-folder-id", state.folderId);
  localStorage.setItem("instachecklist-folder-name", state.folderName);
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
async function verifySheetFolder(id, folder) {
  const file = await driveFile(id, "id,parents,mimeType,trashed");
  if (file.trashed || file.mimeType !== SHEET_MIME || !(file.parents || []).includes(folder.id))
    throw new Error("選んだファイルはこの案件フォルダー直下のSpreadsheetではありません。");
}
async function listFolderSheets(folder) {
  const seen = new Map();
  let pageToken, incompleteSearch = false;
  do {
    const params = new URLSearchParams({
      q: `'${folder.id.replace(/[\\']/g, "\\$&")}' in parents and trashed = false and mimeType = '${SHEET_MIME}'`,
      fields: "nextPageToken,incompleteSearch,files(id,name,modifiedTime)",
      supportsAllDrives: "true",
      includeItemsFromAllDrives: "true",
      orderBy: "name_natural",
      pageSize: "100",
      corpora: folder.driveId ? "drive" : "user",
    });
    if (folder.driveId) params.set("driveId", folder.driveId);
    if (pageToken) params.set("pageToken", pageToken);
    const page = await api(`${DRIVE_FILES}?${params}`);
    for (const file of page.files || []) seen.set(file.id, file);
    incompleteSearch ||= page.incompleteSearch === true;
    pageToken = page.nextPageToken;
  } while (pageToken);
  return { files: [...seen.values()], incompleteSearch };
}
function renderFolderSheets(files) {
  $("folderSheetList").replaceChildren(...files.map((file) => {
    const button = document.createElement("button");
    button.type = "button";
    const time = file.modifiedTime ? `（更新: ${new Date(file.modifiedTime).toLocaleString("ja-JP")}）` : "";
    button.textContent = `${file.name || "無題のSpreadsheet"}${time}`;
    button.addEventListener("click", () => openFolderSheet(file.id, projectFlow.folder));
    return button;
  }));
  updateFolderUi();
}
async function withProjectFlow(task) {
  if (projectFlow.busy) return;
  projectFlow.busy = true;
  updateFolderUi();
  try { await task(); }
  catch (e) { storageStatus(e.message || "案件を開けませんでした。", true); }
  finally { projectFlow.busy = false; updateFolderUi(); }
}
async function openFolderSheet(id, folder) {
  if (!folder) return;
  await withProjectFlow(async () => {
    await verifySheetFolder(id, folder);
    await openSpreadsheet(id, { folder });
  });
}
async function resumeProjectFolder(folder) {
  projectFlow.folder = folder;
  projectFlow.candidates = [];
  renderFolderSheets([]);
  window.showStorageStep?.("file");
  storageStatus("フォルダー内のチェックシートを確認しています…");
  const result = await listFolderSheets(folder);
  projectFlow.candidates = result.files;
  renderFolderSheets(result.files);
  if (result.files.length === 1 && !result.incompleteSearch) {
    await verifySheetFolder(result.files[0].id, folder);
    await openSpreadsheet(result.files[0].id, { folder });
  } else if (result.incompleteSearch) {
    storageStatus("一覧をすべて確認できませんでした。一覧から選ぶか、「別のシートを選ぶ」を使ってください。");
  } else if (result.files.length) {
    storageStatus("再開するチェックシートを選んでください。");
  } else {
    storageStatus("アプリが開けるチェックシートは見つかりませんでした。既存のシートを選ぶか、新規作成してください。");
  }
}
async function chooseFolder(mode = "resume", projectName = "") {
  if (projectFlow.busy) return;
  try {
    if (mode === "create" && !projectName)
      throw new Error("案件名を入力してください。");
    await authorize();
    initGoogle();
    if (!state.pickerReady)
      throw new Error("Google Pickerを準備中です。数秒後に再試行してください。");
    const folderView = () => new google.picker.DocsView(google.picker.ViewId.FOLDERS)
      .setIncludeFolders(true)
      .setSelectFolderEnabled(true)
      .setMimeTypes(FOLDER_MIME);
    new google.picker.PickerBuilder()
      .addView(folderView())
      .addView(folderView().setEnableDrives(true))
      .setOAuthToken(state.token)
      .setDeveloperKey(GOOGLE_API_KEY)
      .setAppId(GOOGLE_APP_ID)
      .setOrigin(location.origin)
      .setTitle(mode === "create" ? "新しい案件フォルダーの作成先を選択" : "案件フォルダーを選択")
      .setCallback(async (data) => {
        if (data.action !== google.picker.Action.PICKED || !data.docs?.[0]?.id) return;
        await withProjectFlow(async () => {
          const folder = await driveFile(data.docs[0].id, "id,name,mimeType,driveId,shared,capabilities(canAddChildren)");
          if (folder.mimeType !== FOLDER_MIME) throw new Error("フォルダーを選んでください。");
          if (mode === "create") {
            if (folder.capabilities?.canAddChildren === false)
              throw new Error("この場所にフォルダーを作成する権限がありません。");
            await createProject(folder, projectName);
          } else if (mode === "storage-only") {
            if (folder.capabilities?.canAddChildren === false)
              throw new Error("このフォルダーへファイルを追加する権限がありません。");
            rememberFolder(folder);
            storageStatus("保存先フォルダーを変更しました");
            toast("保存先フォルダーを変更しました");
          } else {
            await resumeProjectFolder(folder);
          }
        });
      })
      .build()
      .setVisible(true);
  } catch (e) {
    storageStatus(e.message, true);
  }
}
async function chooseSheet(expectedId = "", folder = null) {
  if (projectFlow.busy) return;
  try {
    if (!state.folderId && !folder)
      throw new Error("先に案件フォルダーを選択してください。");
    await authorize();
    initGoogle();
    if (!state.pickerReady)
      throw new Error("Google Pickerを準備中です。数秒後に再試行してください。");
    const sheetView = () => new google.picker.DocsView()
      .setMimeTypes(SHEET_MIME)
      .setIncludeFolders(true)
      .setSelectFolderEnabled(false)
      .setMode(google.picker.DocsViewMode.LIST);
    const view = sheetView();
    if (expectedId) view.setFileIds(expectedId);
    else if (folder && !folder.driveId) view.setParent(folder.id);
    const builder = new google.picker.PickerBuilder().addView(view);
    if (!expectedId) builder.addView(sheetView().setEnableDrives(true));
    builder
      .setOAuthToken(state.token)
      .setDeveloperKey(GOOGLE_API_KEY)
      .setAppId(GOOGLE_APP_ID)
      .setOrigin(location.origin)
      .setCallback(async (data) => {
        if (data.action !== google.picker.Action.PICKED || !data.docs?.[0]?.id) return;
        await withProjectFlow(async () => {
          storageStatus("Spreadsheetを確認しています…");
          const id = data.docs[0].id;
          if (expectedId && id !== expectedId)
            throw new Error("共有リンクのSpreadsheetを選択してください。");
          if (folder) await verifySheetFolder(id, folder);
          await openSpreadsheet(id, { folder });
        });
      })
      .build()
      .setVisible(true);
  } catch (e) {
    storageStatus(e.message, true);
  }
}
async function openSpreadsheet(id, { folder = null, created = false } = {}) {
  await saveQueue.catch(() => {});
  const previous = {
    spreadsheetId: state.spreadsheetId, sheetTitle: state.sheetTitle,
    items: state.items, logs: state.logs, serial: state.serial,
    folderId: state.folderId, folderName: state.folderName,
  };
  state.spreadsheetId = id;
  state.serial = "";
  state.logs = new Map();
  if (folder) {
    state.folderId = folder.id;
    state.folderName = folder.name;
  }
  try {
    await Promise.all([loadUser(), loadWorkbook()]);
  } catch (e) {
    Object.assign(state, previous);
    throw e;
  }
  localStorage.setItem("instachecklist-sheet-id", id);
  if (folder) rememberFolder(folder);
  projectFlow.folder = null;
  dom.setup.hidden = true;
  dom.workspace.hidden = true;
  dom.scanner.hidden = false;
  dom.serialInput.value = "";
  $("storageFlowModal").classList.remove("is-open");
  $("storageFlowModal").setAttribute("aria-hidden", "true");
  $("sharingNotice").hidden = !created;
  setupStatus(created ? "新しいチェックシートを作成しました" : "接続済み");
  if (created) toast("複数人で使う場合は、案件フォルダーとシートを共有してください。");
  const serial = new URLSearchParams(location.search).get("serial")?.trim();
  if (serial && !created) await openDevice(serial);
  else startCamera();
}
async function createDriveFile(name, mimeType, parentId) {
  const query = new URLSearchParams({supportsAllDrives: "true", fields: "id,name,driveId"});
  const file = await api(`${DRIVE_FILES}?${query}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, mimeType, parents: [parentId] }),
  });
  if (!file.id) throw new Error("作成結果を確認できませんでした。Driveで作成済みか確認してください。");
  return file;
}
function exampleRows() {
  return [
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
  ];
}
async function initializeNewSpreadsheet(id, projectName) {
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(id)}`;
  const meta = await api(`${url}?fields=sheets.properties`);
  const existing = meta.sheets.map((s) => s.properties);
  const first = existing.find((s) => !s.hidden && s.title !== "記入例");
  if (!first) throw new Error("初期化する作業用シートが見つかりません。");
  // If the last batch succeeded but its response was lost, preserve the initialized workbook.
  if (existing.some((s) => s.title === "記入例") &&
      existing.some((s) => s.title === CHECKLIST_CORE.SHEETS.settings)) return;
  const ids = new Set(existing.map((s) => s.sheetId));
  function getSheet(title, hidden, requests) {
    const found = existing.find((s) => s.title === title);
    if (found) return found.sheetId;
    let sheetId = 1;
    while (ids.has(sheetId)) sheetId++;
    ids.add(sheetId);
    requests.push({ addSheet: { properties: { sheetId, title, hidden } } });
    return sheetId;
  }
  function put(sheetId, rowIndex, rows) {
    return { updateCells: {
      start: { sheetId, rowIndex, columnIndex: 0 },
      rows: rows.map((row) => ({ values: row.map((value) => ({
        userEnteredValue: { stringValue: String(value) },
      })) })),
      fields: "userEnteredValue",
    } };
  }
  const requests = [put(first.sheetId, 0, [TEMPLATE_HEADERS])];
  const example = getSheet("記入例", false, requests);
  const settings = getSheet(CHECKLIST_CORE.SHEETS.settings, true, requests);
  requests.push(put(example, 0, exampleRows()));
  requests.push(put(settings, 1, [["project", "", "", "", "", "", projectName, "", ""]]));
  [220, 520, 240].forEach((pixelSize, startIndex) => requests.push({
    updateDimensionProperties: {
      range: { sheetId: example, dimension: "COLUMNS", startIndex, endIndex: startIndex + 1 },
      properties: { pixelSize },
      fields: "pixelSize",
    },
  }));
  requests.push({ repeatCell: {
    range: { sheetId: example, startRowIndex: 0, endRowIndex: 12, startColumnIndex: 0, endColumnIndex: 3 },
    cell: { userEnteredFormat: { wrapStrategy: "WRAP", verticalAlignment: "TOP" } },
    fields: "userEnteredFormat(wrapStrategy,verticalAlignment)",
  } });
  await api(`${url}:batchUpdate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ requests }),
  });
}
async function createProject(parent, rawName) {
  const name = rawName.trim();
  if (!name) throw new Error("案件名を入力してください。");
  const key = `project:${parent.id}:${name}`;
  if (projectFlow.draft?.key !== key) projectFlow.draft = { key };
  const draft = projectFlow.draft;
  if (!draft.folder) {
    storageStatus("案件フォルダーを作成しています…");
    draft.folder = await createDriveFile(name, FOLDER_MIME, parent.id);
  }
  await makeProjectSpreadsheet(draft.folder, name, draft);
}
async function makeProjectSpreadsheet(folder, name, draft) {
  storageStatus("記入例付きのチェックシートを作成しています…");
  try {
    draft.sheet ||= await createDriveFile(name, SHEET_MIME, folder.id);
    await initializeNewSpreadsheet(draft.sheet.id, name);
    await openSpreadsheet(draft.sheet.id, { folder, created: true });
    projectFlow.draft = null;
  } catch (e) {
    throw new Error(`フォルダー「${folder.name || name}」のチェックシートを準備できませんでした。Driveの作成状況を確認して再試行してください。詳細: ${e.message}`);
  }
}
async function createSpreadsheet() {
  const folder = projectFlow.folder;
  const name = $("newProjectName").value.trim();
  await withProjectFlow(async () => {
    if (!folder) throw new Error("先に案件フォルダーを選択してください。");
    if (!name) throw new Error("チェックシート名を入力してください。");
    const key = `sheet:${folder.id}:${name}`;
    if (projectFlow.draft?.key !== key) projectFlow.draft = { key };
    await makeProjectSpreadsheet(folder, name, projectFlow.draft);
  });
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
  const systemSheets = new Set([...Object.values(CHECKLIST_CORE.SHEETS), "記入例"]);
  const visible = meta.sheets.find(
    (s) => !systemSheets.has(s.properties.title) && !s.properties.hidden,
  );
  if (!visible) throw new Error("作業用シートが見つかりません。");
  state.sheetTitle = visible.properties.title;
  await loadItems();
  await ensureLogSheet(meta.sheets);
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
$("selectFolderBtn").addEventListener("click", () => chooseFolder("resume"));
$("newProjectBtn").addEventListener("click", () => {
  $("projectCreatePane").hidden = false;
  $("newProjectBtn").setAttribute("aria-expanded", "true");
  $("projectFolderName").focus();
});
$("projectCreateForm").addEventListener("submit", (event) => {
  event.preventDefault();
  const name = $("projectFolderName").value.trim();
  if (!name) {
    storageStatus("案件名を入力してください。", true);
    $("projectFolderName").focus();
    return;
  }
  storageStatus("");
  chooseFolder("create", name);
});
dom.selectSheetBtn.addEventListener("click", () => chooseSheet("", projectFlow.folder));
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
