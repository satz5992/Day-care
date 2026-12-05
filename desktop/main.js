const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const { autoUpdater } = require('electron-updater');
const path = require('path');
const fs = require('fs');
const { google } = require('googleapis');

const DATA_DIR = path.join(app.getPath('userData'), 'DayCareRecords');
const INDEX_FILE = path.join(DATA_DIR, '_index.json');
const CLOUD_CONFIG_FILE = path.join(app.getPath('userData'), 'cloud-config.json');
const APP_CONFIG_FILE = path.join(app.getPath('userData'), 'app-config.json');
const SHEET_TAB = 'DayCareRecords';
const SHEET_HEADERS = [
  'UHID','Name','AgeSex','Dx','Consultant','Date','Regimen','Cycle','ECOG','HOPI',
  'BP','PR','SpO2','Temp','PremedsJSON','ChemoJSON','PostmedsJSON',
  'AE','AENotes','Advice','NextCycle','SavedAt','DischargeDate'
];

// Serializes every cloud-sheet read-modify-write operation so two triggers firing close
// together (e.g. "Save this cycle's record" followed quickly by "Print", which also
// autosaves) can never race each other into appending duplicate rows. Each call waits
// for the previous one to fully finish before it even reads the sheet's current state.
let _sheetLock = Promise.resolve();
function withSheetLock(fn){
  const run = _sheetLock.then(fn, fn);
  _sheetLock = run.then(()=>{}, ()=>{});
  return run;
}

function ensureDataDir(){
  if(!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

function safeFileName(uhid){
  return uhid.replace(/[^a-zA-Z0-9_-]/g, '_') + '.json';
}

function readIndex(){
  ensureDataDir();
  if(!fs.existsSync(INDEX_FILE)) return [];
  try{ return JSON.parse(fs.readFileSync(INDEX_FILE, 'utf-8')); }catch(e){ return []; }
}

function writeIndex(index){
  ensureDataDir();
  fs.writeFileSync(INDEX_FILE, JSON.stringify(index, null, 2), 'utf-8');
}

// ---- Hospital/defaults settings (logo, standard meds, consultant list) ----
// These ship with sensible defaults for this install, but every field is editable
// from the app's Settings screen and saved per-installation, so the same build can
// be reused by a different hospital just by changing these values — no rebuild needed.

const DEFAULT_STANDARD_PREMEDS = [
  ['Tab. Famotidine', '20 mg', 'PO stat'],
  ['Inj. Pantoprazole', '40 mg', 'IV'],
  ['Inj. Dexamethasone', '8 mg', 'IV'],
  ['Inj. Avil (Pheniramine)', '1 amp', 'IV'],
  ['Inj. Ondansetron', '8 mg', 'IV'],
  ['Cap. Aprepitant (Aprecap)', '125 mg', 'PO'],
  ['Tab. Dolo (Paracetamol)', '650 mg', 'PO'],
];
const DEFAULT_STANDARD_POSTMEDS = [
  ['Tab. Dexamethasone', '4 mg', 'OD (PO)', '3 days'],
  ['Tab. Pantoprazole', '40 mg', 'OD (PO)', '3 days'],
  ['Tab. Ondansetron', '8 mg', 'OD (PO)', '3 days'],
  ['Cap. Aprepitant (Aprecap)', '80 mg', 'OD (PO)', '2 days'],
];
const DEFAULT_CONSULTANTS = [
  'Dr. Hari Menon MD, DM',
  'Dr. Ganesha MD, DM',
  'Dr. Annie K Baa MD, DM',
  'Dr. Sanal Fernandes MD, DM',
];

function loadAppConfig(){
  let saved = {};
  if(fs.existsSync(APP_CONFIG_FILE)){
    try{ saved = JSON.parse(fs.readFileSync(APP_CONFIG_FILE, 'utf-8')); }catch(e){ saved = {}; }
  }
  if(typeof saved !== 'object' || saved === null) saved = {};
  const isGoodList = (v) => Array.isArray(v) && v.length > 0;
  return {
    premeds: isGoodList(saved.premeds) ? saved.premeds : DEFAULT_STANDARD_PREMEDS,
    postmeds: isGoodList(saved.postmeds) ? saved.postmeds : DEFAULT_STANDARD_POSTMEDS,
    consultants: isGoodList(saved.consultants) ? saved.consultants : DEFAULT_CONSULTANTS,
    logoDataUri: (typeof saved.logoDataUri === 'string' && saved.logoDataUri) ? saved.logoDataUri : null,
  };
}

function saveAppConfigToDisk(cfg){
  fs.writeFileSync(APP_CONFIG_FILE, JSON.stringify(cfg, null, 2), 'utf-8');
}

// ---- Google Sheets cloud sync ----

function loadCloudConfig(){
  if(!fs.existsSync(CLOUD_CONFIG_FILE)) return null;
  try{ return JSON.parse(fs.readFileSync(CLOUD_CONFIG_FILE, 'utf-8')); }catch(e){ return null; }
}

function saveCloudConfigToDisk(cfg){
  fs.writeFileSync(CLOUD_CONFIG_FILE, JSON.stringify(cfg, null, 2), 'utf-8');
}

async function getSheetsClient(cfg){
  const auth = new google.auth.GoogleAuth({
    keyFile: cfg.keyFilePath,
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });
  const client = await auth.getClient();
  return google.sheets({ version: 'v4', auth: client });
}

async function ensureSheetHeader(sheets, spreadsheetId){
  const res = await sheets.spreadsheets.values.get({ spreadsheetId, range: `${SHEET_TAB}!A1:W1` });
  const row = (res.data.values && res.data.values[0]) || [];
  if(row.length === 0){
    await sheets.spreadsheets.values.update({
      spreadsheetId, range: `${SHEET_TAB}!A1`,
      valueInputOption: 'RAW',
      requestBody: { values: [SHEET_HEADERS] }
    });
  }
}

function rowFromRecord(uhid, r){
  return [
    uhid, r.name||'', r.ageSex||'', r.dx||'', r.consultant||'', r.date||'', r.regimen||'', r.cycle||'', r.ecog||'', r.hopi||'',
    r.bp||'', r.pr||'', r.spo2||'', r.temp||'',
    JSON.stringify(r.premeds||[]), JSON.stringify(r.chemo||[]), JSON.stringify(r.postmeds||[]),
    (r.ae||[]).join('; '), r.aeNotes||'', r.advice||'', r.nextCycle||'', r.savedAt||new Date().toISOString(), r.dischargeDate||''
  ];
}

function recordFromRow(row){
  const g = (i) => row[i] || '';
  const parseJ = (s) => { try{ return JSON.parse(s || '[]'); }catch(e){ return []; } };
  return {
    name:g(1), ageSex:g(2), dx:g(3), consultant:g(4), date:g(5), regimen:g(6), cycle:g(7), ecog:g(8), hopi:g(9),
    bp:g(10), pr:g(11), spo2:g(12), temp:g(13),
    premeds:parseJ(g(14)), chemo:parseJ(g(15)), postmeds:parseJ(g(16)),
    ae: g(17) ? g(17).split(';').map(s=>s.trim()).filter(Boolean) : [],
    aeNotes:g(18), advice:g(19), nextCycle:g(20), savedAt:g(21), dischargeDate:g(22)
  };
}

async function upsertPatientToSheet(uhid, patient){
  const cfg = loadCloudConfig();
  if(!cfg || !cfg.spreadsheetId || !cfg.keyFilePath) return { ok:false, error:'Cloud sync not configured' };
  const sheets = await getSheetsClient(cfg);
  await ensureSheetHeader(sheets, cfg.spreadsheetId);

  const existing = await sheets.spreadsheets.values.get({ spreadsheetId: cfg.spreadsheetId, range: `${SHEET_TAB}!A2:W` });
  const rows = existing.data.values || [];

  for(const r of (patient.records || [])){
    const key = `${uhid}|${r.date}|${r.cycle}`;
    const rowIdx = rows.findIndex(row => `${row[0]}|${row[5]}|${row[7]}` === key);
    const values = rowFromRecord(uhid, r);
    if(rowIdx > -1){
      await sheets.spreadsheets.values.update({
        spreadsheetId: cfg.spreadsheetId, range: `${SHEET_TAB}!A${rowIdx+2}:W${rowIdx+2}`,
        valueInputOption: 'RAW', requestBody: { values: [values] }
      });
      rows[rowIdx] = values;
    }else{
      await sheets.spreadsheets.values.append({
        spreadsheetId: cfg.spreadsheetId, range: `${SHEET_TAB}!A2:W`,
        valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS', requestBody: { values: [values] }
      });
      rows.push(values);
    }
  }
  return { ok:true };
}

async function fetchPatientFromSheet(uhid){
  const cfg = loadCloudConfig();
  if(!cfg || !cfg.spreadsheetId || !cfg.keyFilePath) return { ok:false, error:'Cloud sync not configured' };
  const sheets = await getSheetsClient(cfg);
  await ensureSheetHeader(sheets, cfg.spreadsheetId);
  const res = await sheets.spreadsheets.values.get({ spreadsheetId: cfg.spreadsheetId, range: `${SHEET_TAB}!A2:W` });
  const rows = (res.data.values || []).filter(row => row[0] === uhid);
  const records = rows.map(recordFromRow);
  const name = records.length ? records[records.length-1].name : '';
  return { ok:true, name, records };
}

async function deletePatientRowsFromSheet(uhid){
  const cfg = loadCloudConfig();
  if(!cfg || !cfg.spreadsheetId || !cfg.keyFilePath) return { ok:false, error:'Cloud sync not configured' };
  const sheets = await getSheetsClient(cfg);
  await ensureSheetHeader(sheets, cfg.spreadsheetId);

  const meta = await sheets.spreadsheets.get({ spreadsheetId: cfg.spreadsheetId });
  const tabMeta = (meta.data.sheets || []).find(s => s.properties.title === SHEET_TAB);
  if(!tabMeta) return { ok:false, error:'Sheet tab not found' };
  const sheetId = tabMeta.properties.sheetId;

  const res = await sheets.spreadsheets.values.get({ spreadsheetId: cfg.spreadsheetId, range: `${SHEET_TAB}!A2:W` });
  const rows = res.data.values || [];
  const matchIdx = [];
  rows.forEach((row, i) => { if(row[0] === uhid) matchIdx.push(i); });
  if(!matchIdx.length) return { ok:true, deletedCount:0 };

  // Data row i (0-based within A2:V) sits at 0-based grid row i+1 (row 0 is the header).
  // Delete from bottom to top so earlier deletions don't shift the indices of later ones.
  const requests = matchIdx.sort((a,b) => b-a).map(i => ({
    deleteDimension: { range: { sheetId, dimension:'ROWS', startIndex: i+1, endIndex: i+2 } }
  }));
  await sheets.spreadsheets.batchUpdate({ spreadsheetId: cfg.spreadsheetId, requestBody: { requests } });
  return { ok:true, deletedCount: matchIdx.length };
}

async function deleteCycleRowFromSheet(uhid, date, cycle){
  const cfg = loadCloudConfig();
  if(!cfg || !cfg.spreadsheetId || !cfg.keyFilePath) return { ok:false, error:'Cloud sync not configured' };
  const sheets = await getSheetsClient(cfg);
  await ensureSheetHeader(sheets, cfg.spreadsheetId);

  const meta = await sheets.spreadsheets.get({ spreadsheetId: cfg.spreadsheetId });
  const tabMeta = (meta.data.sheets || []).find(s => s.properties.title === SHEET_TAB);
  if(!tabMeta) return { ok:false, error:'Sheet tab not found' };
  const sheetId = tabMeta.properties.sheetId;

  const res = await sheets.spreadsheets.values.get({ spreadsheetId: cfg.spreadsheetId, range: `${SHEET_TAB}!A2:W` });
  const rows = res.data.values || [];
  const idx = rows.findIndex(row => row[0] === uhid && row[5] === date && row[7] === cycle);
  if(idx === -1) return { ok:true, deletedCount:0 };

  await sheets.spreadsheets.batchUpdate({
    spreadsheetId: cfg.spreadsheetId,
    requestBody: { requests: [{ deleteDimension: { range: { sheetId, dimension:'ROWS', startIndex: idx+1, endIndex: idx+2 } } }] }
  });
  return { ok:true, deletedCount: 1 };
}

let mainWindow;

function createWindow(){
  mainWindow = new BrowserWindow({
    width: 1100,
    height: 900,
    minWidth: 760,
    title: "Chemotherapy Day Care Summary",
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    }
  });
  mainWindow.setMenuBarVisibility(false);
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

// ---- Auto-update (checks GitHub Releases for a newer version) ----
// Runs silently in the background. If offline or no update server configured,
// it fails quietly and the app just carries on working as normal.

autoUpdater.autoDownload = true;
autoUpdater.autoInstallOnAppQuit = true;

function sendUpdateStatus(status, extra){
  if(mainWindow && !mainWindow.isDestroyed()){
    mainWindow.webContents.send('update-status', { status, ...(extra || {}) });
  }
}

autoUpdater.on('checking-for-update', () => sendUpdateStatus('checking'));
autoUpdater.on('update-available', (info) => sendUpdateStatus('available', { version: info.version }));
autoUpdater.on('update-not-available', () => sendUpdateStatus('not-available'));
autoUpdater.on('error', (err) => sendUpdateStatus('error', { message: String(err && err.message || err) }));
autoUpdater.on('download-progress', (p) => sendUpdateStatus('downloading', { percent: Math.round(p.percent) }));
autoUpdater.on('update-downloaded', (info) => sendUpdateStatus('downloaded', { version: info.version }));

app.whenReady().then(() => {
  ensureDataDir();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
  // Silent background check on launch — never blocks startup or shows errors to the user
  autoUpdater.checkForUpdates().catch(() => {});
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

ipcMain.handle('check-for-updates', async () => {
  try{
    await autoUpdater.checkForUpdates();
    return { ok:true };
  }catch(err){
    return { ok:false, error: String(err.message || err) };
  }
});

ipcMain.handle('install-update-now', () => {
  autoUpdater.quitAndInstall();
});

ipcMain.handle('get-app-version', () => app.getVersion());

// ---- IPC: patient record storage (one JSON file per patient, on real disk) ----

ipcMain.handle('get-data-dir', () => DATA_DIR);

ipcMain.handle('get-index', () => readIndex());

ipcMain.handle('get-patient', (evt, uhid) => {
  ensureDataDir();
  const file = path.join(DATA_DIR, safeFileName(uhid));
  if(!fs.existsSync(file)) return null;
  try{ return JSON.parse(fs.readFileSync(file, 'utf-8')); }catch(e){ return null; }
});

ipcMain.handle('save-patient', async (evt, uhid, patientObj) => {
  ensureDataDir();
  const file = path.join(DATA_DIR, safeFileName(uhid));
  fs.writeFileSync(file, JSON.stringify(patientObj, null, 2), 'utf-8');
  let index = readIndex().filter(p => p.uhid !== uhid);
  index.push({ uhid, name: patientObj.name || '' });
  writeIndex(index);

  const cfg = loadCloudConfig();
  if(cfg && cfg.spreadsheetId && cfg.keyFilePath){
    try{
      await withSheetLock(() => upsertPatientToSheet(uhid, patientObj));
      return { ok:true, cloudSynced:true };
    }catch(err){
      return { ok:true, cloudSynced:false, cloudError: String(err.message || err) };
    }
  }
  return { ok:true, cloudSynced:false };
});

// ---- Cloud sync configuration ----

// ---- Hospital/defaults settings ----

ipcMain.handle('get-app-config', () => {
  try{
    return loadAppConfig();
  }catch(err){
    // Never let a corrupted settings file break app startup — fall back to factory defaults.
    return {
      premeds: DEFAULT_STANDARD_PREMEDS,
      postmeds: DEFAULT_STANDARD_POSTMEDS,
      consultants: DEFAULT_CONSULTANTS,
      logoDataUri: null,
    };
  }
});

ipcMain.handle('save-app-config', (evt, cfg) => {
  try{
    saveAppConfigToDisk(cfg);
    return { ok:true };
  }catch(err){
    return { ok:false, error: String(err.message || err) };
  }
});

ipcMain.handle('choose-logo-file', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: 'Select hospital logo / letterhead image',
    properties: ['openFile'],
    filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg'] }]
  });
  if(canceled || !filePaths.length) return null;
  try{
    const buf = fs.readFileSync(filePaths[0]);
    const ext = path.extname(filePaths[0]).toLowerCase().replace('.', '') || 'png';
    const mime = ext === 'jpg' ? 'jpeg' : ext;
    return { dataUri: `data:image/${mime};base64,${buf.toString('base64')}` };
  }catch(err){
    return null;
  }
});

ipcMain.handle('get-cloud-config', () => loadCloudConfig());

ipcMain.handle('choose-key-file', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: 'Select Google service account key file',
    properties: ['openFile'],
    filters: [{ name: 'JSON Key File', extensions: ['json'] }]
  });
  if(canceled || !filePaths.length) return null;
  return filePaths[0];
});

ipcMain.handle('save-cloud-config', async (evt, cfg) => {
  try{
    const sheets = await getSheetsClient(cfg);
    const meta = await sheets.spreadsheets.get({ spreadsheetId: cfg.spreadsheetId });
    await ensureSheetHeader(sheets, cfg.spreadsheetId);
    saveCloudConfigToDisk(cfg);
    return { ok:true, title: meta.data.properties && meta.data.properties.title };
  }catch(err){
    return { ok:false, error: String(err.message || err) };
  }
});

ipcMain.handle('test-cloud-connection', async () => {
  const cfg = loadCloudConfig();
  if(!cfg) return { ok:false, error:'No cloud configuration saved yet.' };
  try{
    const sheets = await getSheetsClient(cfg);
    const meta = await sheets.spreadsheets.get({ spreadsheetId: cfg.spreadsheetId });
    return { ok:true, title: meta.data.properties && meta.data.properties.title };
  }catch(err){
    return { ok:false, error: String(err.message || err) };
  }
});

ipcMain.handle('get-reviews-from-cloud', async () => {
  try{
    const cfg = loadCloudConfig();
    if(!cfg || !cfg.spreadsheetId || !cfg.keyFilePath) return { ok:false, notConfigured:true, error:'Cloud sync not configured' };
    const rows = await withSheetLock(async () => {
      const sheets = await getSheetsClient(cfg);
      await ensureSheetHeader(sheets, cfg.spreadsheetId);
      const res = await sheets.spreadsheets.values.get({ spreadsheetId: cfg.spreadsheetId, range: `${SHEET_TAB}!A2:W` });
      return res.data.values || [];
    });
    const latest = {};
    rows.forEach(r => { const u = r[0]; if(!u) return; const k = (r[5]||'') + '|' + (r[21]||''); if(!latest[u] || k >= latest[u].k) latest[u] = { k, row:r }; });
    const out = Object.keys(latest).map(u => { const r = latest[u].row; return { uhid:u, name:r[1]||'', consultant:r[4]||'', regimen:r[6]||'', cycle:r[7]||'', review:r[20]||'' }; }).filter(x => x.review);
    return { ok:true, rows: out };
  }catch(err){ return { ok:false, error: String(err.message || err) }; }
});

ipcMain.handle('pull-from-cloud', async (evt, uhid) => {
  try{
    const cloudResult = await withSheetLock(() => fetchPatientFromSheet(uhid));
    if(!cloudResult.ok) return cloudResult;
    if(!cloudResult.records.length) return { ok:true, count:0, name:'' };

    ensureDataDir();
    const file = path.join(DATA_DIR, safeFileName(uhid));
    let patient = { uhid, name: cloudResult.name, records: [] };
    if(fs.existsSync(file)){
      try{ patient = JSON.parse(fs.readFileSync(file, 'utf-8')); }catch(e){}
    }
    cloudResult.records.forEach(cr => {
      const idx = patient.records.findIndex(r => r.date === cr.date && r.cycle === cr.cycle);
      if(idx > -1) patient.records[idx] = cr; else patient.records.push(cr);
    });
    patient.name = cloudResult.name || patient.name;
    fs.writeFileSync(file, JSON.stringify(patient, null, 2), 'utf-8');
    let index = readIndex().filter(p => p.uhid !== uhid);
    index.push({ uhid, name: patient.name || '' });
    writeIndex(index);

    return { ok:true, count: patient.records.length, name: patient.name };
  }catch(err){
    return { ok:false, error: String(err.message || err) };
  }
});

ipcMain.handle('delete-patient', async (evt, uhid) => {
  let localDeleted = false;
  try{
    ensureDataDir();
    const file = path.join(DATA_DIR, safeFileName(uhid));
    if(fs.existsSync(file)){ fs.unlinkSync(file); localDeleted = true; }
    const index = readIndex().filter(p => p.uhid !== uhid);
    writeIndex(index);
  }catch(err){
    return { ok:false, error: String(err.message || err) };
  }

  const cfg = loadCloudConfig();
  if(cfg && cfg.spreadsheetId && cfg.keyFilePath){
    try{
      const result = await withSheetLock(() => deletePatientRowsFromSheet(uhid));
      if(!result.ok) return { ok:true, localDeleted, cloudDeleted:false, cloudError: result.error };
      return { ok:true, localDeleted, cloudDeleted:true, cloudCount: result.deletedCount };
    }catch(err){
      return { ok:true, localDeleted, cloudDeleted:false, cloudError: String(err.message || err) };
    }
  }
  return { ok:true, localDeleted, cloudDeleted:false };
});

ipcMain.handle('delete-cycle', async (evt, uhid, date, cycle) => {
  let localDeleted = false;
  try{
    ensureDataDir();
    const file = path.join(DATA_DIR, safeFileName(uhid));
    if(fs.existsSync(file)){
      let patient = JSON.parse(fs.readFileSync(file, 'utf-8'));
      const before = (patient.records || []).length;
      patient.records = (patient.records || []).filter(r => !(r.date === date && r.cycle === cycle));
      localDeleted = patient.records.length < before;
      fs.writeFileSync(file, JSON.stringify(patient, null, 2), 'utf-8');
      let index = readIndex().filter(p => p.uhid !== uhid);
      index.push({ uhid, name: patient.name || '' });
      writeIndex(index);
    }
  }catch(err){
    return { ok:false, error: String(err.message || err) };
  }

  const cfg = loadCloudConfig();
  if(cfg && cfg.spreadsheetId && cfg.keyFilePath){
    try{
      const result = await withSheetLock(() => deleteCycleRowFromSheet(uhid, date, cycle));
      if(!result.ok) return { ok:true, localDeleted, cloudDeleted:false, cloudError: result.error };
      return { ok:true, localDeleted, cloudDeleted: result.deletedCount > 0 };
    }catch(err){
      return { ok:true, localDeleted, cloudDeleted:false, cloudError: String(err.message || err) };
    }
  }
  return { ok:true, localDeleted, cloudDeleted:false };
});

ipcMain.handle('export-backup', async () => {
  const index = readIndex();
  const bundle = { exportedAt: new Date().toISOString(), patients: {} };
  index.forEach(p => {
    const file = path.join(DATA_DIR, safeFileName(p.uhid));
    if(fs.existsSync(file)){
      try{ bundle.patients[p.uhid] = JSON.parse(fs.readFileSync(file, 'utf-8')); }catch(e){}
    }
  });
  const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
    title: 'Export patient records backup',
    defaultPath: `DayCare_Records_Backup_${new Date().toISOString().slice(0,10)}.json`,
    filters: [{ name: 'JSON Backup', extensions: ['json'] }]
  });
  if(canceled || !filePath) return { ok:false, count:0 };
  fs.writeFileSync(filePath, JSON.stringify(bundle, null, 2), 'utf-8');
  return { ok:true, count: index.length, filePath };
});

ipcMain.handle('import-backup', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: 'Import patient records backup',
    properties: ['openFile'],
    filters: [{ name: 'JSON Backup', extensions: ['json'] }]
  });
  if(canceled || !filePaths || !filePaths.length) return { ok:false, count:0 };
  try{
    const bundle = JSON.parse(fs.readFileSync(filePaths[0], 'utf-8'));
    const patients = bundle.patients || {};
    let index = readIndex();
    Object.keys(patients).forEach(uhid => {
      const file = path.join(DATA_DIR, safeFileName(uhid));
      fs.writeFileSync(file, JSON.stringify(patients[uhid], null, 2), 'utf-8');
      index = index.filter(p => p.uhid !== uhid);
      index.push({ uhid, name: patients[uhid].name || '' });
    });
    writeIndex(index);
    return { ok:true, count: Object.keys(patients).length };
  }catch(e){
    return { ok:false, count:0, error: String(e) };
  }
});

ipcMain.handle('save-word-doc', async (evt, htmlContent, defaultName) => {
  const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
    title: 'Save day care summary',
    defaultPath: defaultName || 'DayCare_Summary.doc',
    filters: [{ name: 'Word Document', extensions: ['doc'] }]
  });
  if(canceled || !filePath) return { ok:false };
  fs.writeFileSync(filePath, '\ufeff' + htmlContent, 'utf-8');
  return { ok:true, filePath };
});

// ---- Export all patient records to a flat spreadsheet (CSV) ----

function csvEscape(val){
  const s = (val === undefined || val === null) ? '' : String(val);
  if(/[",\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}

const CSV_COLUMNS = [
  'UHID','Patient Name','Age / Sex','Diagnosis','Consultant','Date','Regimen','Cycle / Day','ECOG PS','HOPI',
  'Blood Pressure (mmHg)','Pulse Rate (/min)','SpO2 (%)','Temperature (°F)',
  'Pre-medication','Chemotherapy Administered','Post-medication',
  'Tolerance / Adverse Events','Tolerance Notes','Discharge Advice','Date of Discharge','Next Review Date','Saved At'
];

function medsToText(list, fields){
  return (list||[]).map(m => fields.map(f => m[f]).filter(Boolean).join(' ')).join(' | ');
}

ipcMain.handle('export-csv', async () => {
  const index = readIndex();
  const rows = [];
  index.forEach(p => {
    const file = path.join(DATA_DIR, safeFileName(p.uhid));
    if(!fs.existsSync(file)) return;
    let patient;
    try{ patient = JSON.parse(fs.readFileSync(file, 'utf-8')); }catch(e){ return; }
    (patient.records || []).forEach(r => {
      rows.push([
        r.uhid || p.uhid, r.name, r.ageSex, r.dx, r.consultant, r.date, r.regimen, r.cycle, r.ecog, r.hopi,
        r.bp, r.pr, r.spo2, r.temp,
        medsToText(r.premeds, ['drug','dose','route']),
        medsToText(r.chemo, ['drug','dose','route','diluent','duration']),
        medsToText(r.postmeds, ['drug','dose','route','duration']),
        (r.ae||[]).join('; '), r.aeNotes, r.advice, r.dischargeDate, r.nextCycle, r.savedAt
      ]);
    });
  });

  const csvLines = [CSV_COLUMNS.map(csvEscape).join(',')];
  rows.forEach(row => csvLines.push(row.map(csvEscape).join(',')));
  const csvContent = '\ufeff' + csvLines.join('\r\n');

  const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
    title: 'Export all records to spreadsheet',
    defaultPath: `DayCare_Records_${new Date().toISOString().slice(0,10)}.csv`,
    filters: [{ name: 'CSV Spreadsheet', extensions: ['csv'] }]
  });
  if(canceled || !filePath) return { ok:false, count:0 };
  fs.writeFileSync(filePath, csvContent, 'utf-8');
  return { ok:true, count: rows.length, filePath };
});
