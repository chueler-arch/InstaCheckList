const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright');
const core = require('../public/core/checklist-core');
const base = path.resolve('public');
const types = { '.html':'text/html','.js':'text/javascript','.css':'text/css','.png':'image/png','.svg':'image/svg+xml','.json':'application/json' };
const folderMime = 'application/vnd.google-apps.folder';
const sheetMime = 'application/vnd.google-apps.spreadsheet';
const fakeFolder = (id, driveId) => ({ id, name: 'テスト案件', mimeType: folderMime, driveId, capabilities: { canAddChildren: true } });
const exampleRows = [{ properties: { sheetId: 0, title: '作業用' } }];
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function main() {
  const server = http.createServer(async (req, res) => {
    const p = path.resolve(base, '.' + new URL(req.url, 'http://localhost').pathname.replace(/^\/$/,'/index.html'));
    if (!p.startsWith(base + path.sep)) { res.writeHead(400).end(); return; }
    try { res.writeHead(200, { 'Content-Type': types[path.extname(p)] || 'application/octet-stream' }).end(await fs.readFile(p)); }
    catch { if (!res.headersSent) res.writeHead(404); res.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let browser;
  try {
    browser = await chromium.launch({
      ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
      args: ['--no-sandbox'],
    });
  } catch (error) { server.close(); throw error; }
  const app = 'http://127.0.0.1:' + server.address().port;
  const checks = [];
  async function scenario(name, fixture, run) {
    const page = await browser.newPage({ viewport: { width: 390, height: 780 } });
    const trace = { drivePosts: [], searches: [], worksheetReads: [], writes: [], errors: [], pageErrors: [] };
    let initialized = false, initializedRequests = 0;
    const completionRows = [];
    page.on('pageerror', error => trace.pageErrors.push(error.message));
    await page.addInitScript(() => {
      let callback;
      const view = class {
        constructor() {} setIncludeFolders() {return this;} setSelectFolderEnabled(){return this;}
        setMimeTypes(){return this;} setMode(){return this;} setEnableDrives(){return this;}
        setParent(){return this;} setFileIds(id){window.__expected = id; return this;}
      };
      const builder = class {
        addView(){return this;} setOAuthToken(){return this;} setDeveloperKey(){return this;}
        setAppId(){return this;} setOrigin(){return this;} setTitle(s){window.__pickerTitle = s;return this;}
        setCallback(fn){callback=fn;return this;} build(){return this;} setVisible(){return this;}
      };
      window.gapi = { load: (_name, fn) => fn() };
      window.google = { accounts:{oauth2:{initTokenClient: () => ({
        requestAccessToken(){queueMicrotask(() => this.callback({access_token:'fake-test-token',expires_in:3600}));},
      })}}, picker:{DocsView:view, PickerBuilder:builder, DocsViewMode:{LIST:'list'}, ViewId:{FOLDERS:'folders'}, Action:{PICKED:'picked'}} };
      window.__pick = (id) => callback(id ? { action:'picked', docs:[{id}] } : { action:'cancel' });
      Object.defineProperty(navigator, 'mediaDevices', { value: undefined });
    });
    await page.route('**/*', async route => {
      const req = route.request(), u = new URL(req.url());
      if (u.origin === app) return route.continue();
      const cors = { 'access-control-allow-origin': app, 'access-control-allow-headers':'authorization, content-type', 'access-control-allow-methods':'GET, POST, PUT, OPTIONS' };
      const reply = (json, status = 200) => route.fulfill({status, json, headers:cors});
      if (req.method() === 'OPTIONS') return route.fulfill({status:204,headers:cors});
      if (!['www.googleapis.com','sheets.googleapis.com'].includes(u.hostname)) return route.abort();
      if (u.pathname === '/oauth2/v3/userinfo') return reply({name:'Test User'});
      if (u.pathname === '/drive/v3/files') {
        if (req.method() === 'POST') {
          const data = req.postDataJSON(); trace.drivePosts.push(data);
          return reply({id: data.mimeType === folderMime ? 'folderNew001' : 'sheetNew00001',name:data.name});
        }
        const token = u.searchParams.get('pageToken') || '';
        trace.searches.push(Object.fromEntries(u.searchParams));
        if (fixture.searchError) return reply({error:{message:'fixture list failure'}},403);
        return reply(fixture.pages?.[token] || {files:[]});
      }
      if (u.pathname.startsWith('/drive/v3/files/')) {
        const id = u.pathname.split('/').pop();
        if (id === 'folderTest001' || id === 'folderParent01') {
          const folder = fakeFolder(id,fixture.driveId);
          if (fixture.readOnlyParent && id === 'folderParent01') folder.capabilities.canAddChildren = false;
          return reply(folder);
        }
        return reply({id, name:id, mimeType:sheetMime, parents:[id === 'wrongFolder01' ? 'otherParent01' : 'folderTest001']});
      }
      if (u.pathname.startsWith('/v4/spreadsheets/')) {
        const parts = u.pathname.split('/');
        const id = parts[3].split(':')[0];
        if (parts[3].endsWith(':batchUpdate')) {
          const ops = req.postDataJSON().requests;
          trace.writes.push({id,ops});
          if (ops.some(r => r.addSheet?.properties.title === '記入例')) {
            initializedRequests++;
            if (fixture.initErrorOnce && initializedRequests === 1)
              return reply({error:{message:'fixture initialization failure'}},503);
            initialized = true;
          }
          return reply({});
        }
        if (parts[4] === 'values') {
          const range = decodeURIComponent(parts[5] || '');
          if (req.method() === 'PUT') { trace.writes.push({id,range}); return reply({}); }
          if (range === '作業用!A:J') return reply({values:[
            fixture.invalidHeaders ? ['other'] : [...core.TEMPLATE_HEADERS,core.ITEM_ID_HEADER],
            ...(fixture.checkItem ? [['有効',1,'設定','','テスト項目','','','','','itemTest1']] : []),
          ]});
          if (range === core.SHEETS.log+'!A:H:append' && req.method() === 'POST') {
            completionRows.push(...req.postDataJSON().values);
            trace.writes.push({id,range});
            return reply({});
          }
          if (range === core.SHEETS.log+'!A:H') return reply({values:[['シリアル番号'],...completionRows]});
          return reply({values:[]});
        }
        trace.worksheetReads.push(id);
        return reply({sheets: [
          ...exampleRows, ...(initialized ? [
            {properties:{sheetId:1,title:'記入例'}},
            {properties:{sheetId:2,title:core.SHEETS.settings,hidden:true}},
          ] : []), {properties:{sheetId:9,title:core.SHEETS.log,hidden:true}},
        ]});
      }
      trace.errors.push(u.pathname); return reply({error:{message:'Unexpected test request'}},500);
    });
    try {
      await page.goto(app + (fixture.search || ''));
      await delay(580);
      await page.click('#driveStartBtn');
      await run(page,trace);
      assert.deepEqual(trace.errors,[]);
      assert.deepEqual(trace.pageErrors,[]);
      checks.push(name);
    } finally { await page.close(); }
  }
  const one = { id:'sheetTest001', name:'作業チェック' };
  const two = { id:'sheetTest002', name:'<img src=x onerror=alert(1)>' };
  const count = (page,n) => page.waitForFunction(x => document.querySelectorAll('#folderSheetList button').length === x,n);
  const pickFolder = async page => { await page.click('#selectFolderBtn'); await page.evaluate(() => window.__pick('folderTest001')); };
  const assertOpened = async (page,id) => {
    await page.waitForFunction(expected => localStorage.getItem('instachecklist-sheet-id') === expected, id);
    await page.locator('#scanner').waitFor({state:'visible'});
  };
  try {
    await scenario('new project creates named folder, then sheet with examples', {}, async (page,t) => {
      const dialog = page.getByRole('dialog',{name:'保存先を設定', exact:true});
      await dialog.waitFor({state:'visible'});
      const create = dialog.getByRole('button',{name:'新しい案件を作成',exact:true});
      assert.equal(await dialog.getByRole('button',{name:'既存の案件フォルダーを選ぶ',exact:true}).isVisible(),true);
      assert.equal(await create.getAttribute('aria-expanded'),'false');
      assert.equal(t.drivePosts.length,0);
      await create.click();
      assert.equal(await create.getAttribute('aria-expanded'),'true');
      await dialog.getByRole('textbox',{name:'案件名',exact:true}).fill(' 東京支店 PC設定 ');
      await dialog.getByRole('button',{name:'作成先を選んで案件を作成',exact:true}).click();
      await page.evaluate(() => window.__pick('folderParent01'));
      await assertOpened(page,'sheetNew00001');
      assert.deepEqual(t.drivePosts,[
        {name:'東京支店 PC設定',mimeType:folderMime,parents:['folderParent01']},
        {name:'東京支店 PC設定',mimeType:sheetMime,parents:['folderNew001']},
      ]);
      const ops=t.writes[0].ops;
      const id=ops.find(x=>x.addSheet?.properties.title==='記入例').addSheet.properties.sheetId;
      assert.equal(ops.find(x=>x.updateCells?.start.sheetId===id).updateCells.rows.length,12);
      assert.equal(await page.evaluate(()=>localStorage.getItem('instachecklist-folder-id')),'folderNew001');
    });
    await scenario('empty name and picker cancellation never create files', {}, async(page,t)=>{
      await page.getByRole('button',{name:'新しい案件を作成',exact:true}).click();
      await page.fill('#projectFolderName','   ');
      await page.click('#selectProjectParentBtn');
      assert.equal(await page.evaluate(()=>window.__pickerTitle),undefined);
      assert.match(await page.locator('#storageFolderMessage').textContent(),/案件名を入力/);
      await page.fill('#projectFolderName','中止する案件');
      await page.click('#selectProjectParentBtn');
      await page.evaluate(()=>window.__pick(null));
      assert.equal(await page.getByRole('dialog',{name:'保存先を設定',exact:true}).isVisible(),true);
      assert.equal(t.drivePosts.length,0);
    });
    await scenario('read-only parent is rejected before writing to Drive', {readOnlyParent:true}, async(page,t)=>{
      await page.getByRole('button',{name:'新しい案件を作成',exact:true}).click();
      await page.fill('#projectFolderName','権限のテスト');
      await page.click('#selectProjectParentBtn');
      await page.evaluate(()=>window.__pick('folderParent01'));
      await page.waitForFunction(()=>document.querySelector('#storageFolderMessage').classList.contains('error'));
      assert.match(await page.locator('#storageFolderMessage').textContent(),/作成する権限がありません/);
      assert.equal(t.drivePosts.length,0);
    });
    await scenario('retry of example initialization reuses folder and sheet', {initErrorOnce:true}, async (page,t) => {
      await page.click('#newProjectBtn'); await page.fill('#projectFolderName','再試行');
      await page.click('#selectProjectParentBtn'); await page.evaluate(() => window.__pick('folderParent01'));
      await page.waitForFunction(() => document.querySelector('#storageFolderMessage').classList.contains('error'));
      await page.click('#selectProjectParentBtn'); await page.evaluate(() => window.__pick('folderParent01'));
      await assertOpened(page,'sheetNew00001');
      assert.equal(t.drivePosts.length,2);
    });
    await scenario('one visible file opens automatically', {pages:{'':{files:[one]}}}, async(page,t)=>{
      await pickFolder(page); await assertOpened(page,one.id);
      assert.match(t.searches[0].q,/'folderTest001' in parents.*trashed = false/);
      assert.equal(t.searches[0].corpora,'user'); assert.equal(t.drivePosts.length,0);
    });
    await scenario('multiple shared-drive pages wait for selection', {driveId:'sharedDrive001',pages:{'':{files:[one],nextPageToken:'p2'}, p2:{files:[two]}}}, async(page,t)=>{
      await pickFolder(page); await count(page,2);
      assert.equal(await page.locator('#folderSheetList img').count(),0);
      assert.equal(t.worksheetReads.length,0);
      assert.equal(t.searches[0].driveId,'sharedDrive001');
      assert.equal(t.searches[0].includeItemsFromAllDrives,'true');
      assert.equal(t.searches[1].pageToken,'p2');
      await page.locator('#folderSheetList button').nth(1).click(); await assertOpened(page,two.id);
    });
    await scenario('zero files keeps fallback and does not create anything', {}, async(page,t)=>{
      await pickFolder(page);
      await page.waitForFunction(()=>document.querySelector('#storageFileMessage').textContent.includes('見つかりません'));
      assert.equal(await page.locator('#createSheetBtn').isEnabled(),true);
      await page.click('#selectSheetBtn'); await page.evaluate(()=>window.__pick('wrongFolder01'));
      await page.waitForFunction(()=>document.querySelector('#storageFileMessage').classList.contains('error'));
      assert.equal(t.drivePosts.length,0); assert.equal(t.worksheetReads.length,0);
      await page.click('#selectSheetBtn'); await page.evaluate(id=>window.__pick(id),one.id); await assertOpened(page,one.id);
    });
    await scenario('incomplete and denied search do not auto-open', {pages:{'':{files:[one],incompleteSearch:true}}}, async(page,t)=>{
      await pickFolder(page); await count(page,1);
      await page.waitForFunction(()=>document.querySelector('#storageFileMessage').textContent.includes('すべて確認'));
      assert.equal(t.worksheetReads.length,0);
    });
    await scenario('Drive error is not reported as zero files', {searchError:true}, async(page,t)=>{
      await pickFolder(page);
      await page.waitForFunction(()=>document.querySelector('#storageFileMessage').classList.contains('error'));
      assert.match(await page.locator('#storageFileMessage').textContent(),/fixture list failure/);
      assert.equal(t.drivePosts.length,0);
    });
    await scenario('unrelated spreadsheet is rejected before writes', {invalidHeaders:true,pages:{'':{files:[one]}}}, async(page,t)=>{
      await pickFolder(page);
      await page.waitForFunction(()=>document.querySelector('#storageFileMessage').classList.contains('error'));
      assert.equal(t.writes.length,0);
      assert.equal(await page.evaluate(()=>localStorage.getItem('instachecklist-sheet-id')),null);
    });
    await scenario('QR still requires the exact shared spreadsheet', {search:'?sheet=sheetTest001&folder=folderTest001'}, async(page,t)=>{
      await page.waitForFunction(()=>window.__expected==='sheetTest001');
      await page.evaluate(()=>window.__pick('sheetOther01'));
      await page.waitForFunction(()=>document.querySelector('#setupStatus').textContent.includes('共有リンク'));
      assert.equal(t.worksheetReads.length,0);
      await page.evaluate(()=>window.__pick('sheetTest001')); await assertOpened(page,one.id);
    });
    await scenario('completed check writes to the selected workbook log', {checkItem:true,pages:{'':{files:[one]}}}, async(page,t)=>{
      await pickFolder(page); await assertOpened(page,one.id);
      await page.fill('#serialInput','TEST-0001'); await page.click('#openDeviceBtn');
      await page.locator('.check-btn').click();
      await page.waitForFunction(()=>document.querySelector('#syncBar').dataset.kind === 'saved');
      assert.equal(t.writes.some(w=>w.id===one.id && w.range===core.SHEETS.log+'!A:H:append'),true);
      assert.equal(await page.locator('.item.done').count(),1);
    });
    console.log('Chromium (Google APIs simulated), ' + checks.length + ' scenarios passed:\n' + checks.join('\n'));
  } finally { await browser.close(); server.close(); }
}
main().catch(err=>{ console.error(err); process.exitCode=1; });
