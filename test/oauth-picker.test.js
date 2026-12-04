const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const app = fs.readFileSync('public/app.js', 'utf8');
const fn = app.slice(app.indexOf('async function chooseSheet('), app.indexOf('async function openSpreadsheet('));
let callback, requestedId, parentId, loaded = false, message = '';
class View {
  setMimeTypes() { return this; }
  setIncludeFolders() { return this; }
  setSelectFolderEnabled() { return this; }
  setMode() { return this; }
  setEnableDrives() { return this; }
  setParent(id) { parentId = id; return this; }
  setFileIds(id) { requestedId = id; return this; }
}
class Picker {
  addView() { return this; } setOAuthToken() { return this; }
  setDeveloperKey() { return this; } setAppId() { return this; }
  setOrigin() { return this; } setCallback(cb) { callback = cb; return this; }
  build() { return this; } setVisible() { return this; }
}
const ctx = { state: { folderId: 'folder', pickerReady: true }, projectFlow: { busy: false },
  google: { picker: { DocsView: View, DocsViewMode: { LIST: 'list' }, PickerBuilder: Picker, Action: { PICKED: 'picked' } } },
  authorize: async () => {}, initGoogle() {}, storageStatus: (s) => { message = s; },
  GOOGLE_API_KEY: '', GOOGLE_APP_ID: '', SHEET_MIME: 'application/vnd.google-apps.spreadsheet',
  location: { origin: 'https://example.test' }, withProjectFlow: async (fn) => { try { await fn(); } catch(e) { message = e.message; } },
  verifySheetFolder: async () => {}, openSpreadsheet: async (id) => { loaded = true; ctx.state.spreadsheetId = id; } };
vm.createContext(ctx);
vm.runInContext(fn, ctx);
(async () => {
  assert.doesNotMatch(app.slice(0, app.indexOf('const CHECKLIST_CORE')), /auth\/spreadsheets/);
  await ctx.chooseSheet('shared-id');
  assert.equal(requestedId, 'shared-id');
  await callback({ action: 'picked', docs: [{ id: 'other-id' }] });
  assert.equal(loaded, false);
  assert.match(message, /共有リンクのSpreadsheet/);
  await callback({ action: 'picked', docs: [{ id: 'shared-id' }] });
  assert.equal(loaded, true);
  assert.equal(ctx.state.spreadsheetId, 'shared-id');
  await ctx.chooseSheet();
  assert.equal(parentId, undefined);
  await ctx.chooseSheet('', { id: 'chosen-parent' });
  assert.equal(parentId, 'chosen-parent');
  console.log('OAuth picker tests passed');
})().catch((e) => { console.error(e); process.exitCode = 1; });
