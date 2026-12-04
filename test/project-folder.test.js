const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const app = fs.readFileSync('public/app.js','utf8');
const fn = app.slice(app.indexOf('async function verifySheetFolder('), app.indexOf('async function chooseFolder('));
const create = app.slice(app.indexOf('async function createProject('), app.indexOf('const sheetsUrl'));
const sheetMime='application/vnd.google-apps.spreadsheet', folderMime='application/vnd.google-apps.folder';
const folder={ id:'folder001', name:'案件', driveId:'shared001' };
const file={ id:'sheet001', name:'<b>Sheet</b>' };
const trace=[];
let pages=[]; let failInit=false;
const button=()=>({addEventListener(){},type:'',textContent:''});
const nodes={folderSheetList:{replaceChildren(...items){ trace.push(['render',items.map(i=>i.textContent)]); } }};
const ctx={
  URLSearchParams,Map,Date,Set,Error, projectFlow:{ folder:null,busy:false,draft:null },
  SHEET_MIME:sheetMime,FOLDER_MIME:folderMime, DRIVE_FILES:'https://www.googleapis.com/drive/v3/files',
  $:id=>nodes[id], updateFolderUi(){}, document:{createElement:button},
  window:{showStorageStep(step){trace.push(['step',step]);}},
  storageStatus(message,error){trace.push(['status',message,error]);},
  api:async url=>{ trace.push(['list',Object.fromEntries(new URL(url).searchParams)]); if(typeof pages[0]==='string') throw new Error(pages.shift()); return pages.shift(); },
  driveFile:async id=>({id,mimeType:sheetMime,parents:[id==='wrong'?'other':folder.id]}),
  openSpreadsheet:async (id,opts)=>{trace.push(['open',id,opts.folder.id,opts.created===true]);},
  createDriveFile:async (name,mime,parent)=>{trace.push(['create',name,mime,parent]);return {id:mime===folderMime?'newfolder':'newsheet',name};},
  initializeNewSpreadsheet:async (id,name)=>{trace.push(['init',id,name]);if(failInit){ failInit=false;throw new Error('503'); }},
};
vm.createContext(ctx);
vm.runInContext(fn+'\n'+create,ctx);
const of = type => trace.filter(x=>x[0]===type);

(async()=>{
  pages=[{files:[file],nextPageToken:'p2'},{files:[{id:'sheet002',name:'二件目'}]}];
  await ctx.resumeProjectFolder(folder);
  assert.deepEqual(of('list').map(x=>[x[1].corpora,x[1].driveId,x[1].pageToken]),[['drive','shared001',undefined],['drive','shared001','p2']]);
  assert.match(of('list')[0][1].q,/'folder001' in parents and trashed = false/);
  assert.equal(of('open').length,0);
  assert.equal(of('render').at(-1)[1][0], '<b>Sheet</b>');
  await ctx.openFolderSheet('sheet002',folder);
  assert.deepEqual(of('open').at(-1),['open','sheet002','folder001',false]);
  trace.length=0;pages=[{files:[file]}];
  await ctx.resumeProjectFolder({id:folder.id,name:folder.name});
  assert.deepEqual(of('open').at(-1),['open','sheet001','folder001',false]);
  assert.equal(of('list')[0][1].corpora,'user');
  trace.length=0;pages=[{files:[],nextPageToken:'after-empty'},{files:[file],incompleteSearch:true}];
  await ctx.resumeProjectFolder(folder);
  assert.equal(of('open').length,0);
  assert.equal(of('list').length,2);
  trace.length=0;pages=[{files:[]}];
  await ctx.resumeProjectFolder(folder);
  assert.match(of('status').at(-1)[1],/見つかりません/);
  assert.equal(of('create').length,0);
  await ctx.openFolderSheet('wrong',folder);
  assert.equal(of('status').at(-1)[2],true);
  assert.equal(of('open').length,0);
  trace.length=0;pages=['permission denied'];
  await assert.rejects(()=>ctx.resumeProjectFolder(folder),/permission denied/);
  assert.equal(of('open').length,0);
  assert.equal(of('create').length,0);
  trace.length=0;failInit=true;
  await assert.rejects(()=>ctx.createProject(folder,' 東京支店 '),/503/);
  assert.deepEqual(of('create'),[['create','東京支店',folderMime,folder.id],['create','東京支店',sheetMime,'newfolder']]);
  await ctx.createProject(folder,' 東京支店 ');
  assert.equal(of('create').length,2);
  assert.deepEqual(of('open').at(-1),['open','newsheet','newfolder',true]);
  await assert.rejects(()=>ctx.createProject(folder,'   '),/案件名/);
  console.log('project folder tests passed');
})().catch(e=>{ console.error(e);process.exitCode=1; });
