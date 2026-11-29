import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile, readdir, rm, mkdir, writeFile } from 'node:fs/promises';
import vm from 'node:vm';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { folderFixture } from './folder-fixture.mjs';
import { fixture } from './fixtures.mjs';
import { hash, discoverCodex } from '../src/codex.mjs';
import { inspectTarget } from '../src/target.mjs';
import { servePicker } from '../src/server.mjs';
import { stageJobs, applyJobs } from '../src/jobs.mjs';

test('rescanning keeps valid folder choices but resets them when the source assignment or working folder changes', async t => {
  const f = await fixture(t), globalPath = join(f.source, '.codex-global-state.json');
  const desktop = JSON.parse(await readFile(globalPath, 'utf8'));
  const assignment = desktop['thread-project-assignments'][f.id];
  delete desktop['thread-project-assignments'][f.id];
  await writeFile(globalPath, JSON.stringify(desktop));
  const override = join(f.root, 'corrected-folder'), otherProject = join(f.root, 'other-project'), otherCwd = join(f.root, 'other-original-folder');
  await Promise.all([override, otherProject, otherCwd].map(path => mkdir(path)));
  await writeFile(join(otherCwd, 'workspace-copy.txt'), 'Do not copy a different workspace under the old choice.');
  const picker = await servePicker({ codexHome:f.source, t3Home:f.target, openBrowser:false, reopen:false });
  t.after(() => new Promise(resolve => picker.server.close(resolve)));
  const [base, token] = picker.url.split('#');
  const call = async (path, data) => {
    const response = await fetch(base+'api/'+path, { method:data?'POST':'GET', headers:{ Authorization:'Bearer '+token, 'Content-Type':'application/json' }, body:data?JSON.stringify(data):undefined });
    assert.equal(response.status,200);return response.json();
  };
  // Exercise the shipped picker code against its real API without opening a browser in CI.
  const nodes = new Map();
  const document = { getElementById(id) {
    if(!nodes.has(id))nodes.set(id,{ value:'', innerHTML:'', textContent:'', addEventListener(){}, querySelectorAll(){return[];} });
    return nodes.get(id);
  }, querySelectorAll(){return[];} };
  const context = vm.createContext({ document, location:{hash:'#'+token,pathname:'/'}, sessionStorage:{getItem(){return token;},setItem(){}}, history:{replaceState(){}}, fetch:(path,options)=>fetch(new URL(path,base),options), setTimeout });
  const script = (await readFile(new URL('../web/app.mjs',import.meta.url),'utf8')).replace(/\nrefresh\(\);\s*$/,'');
  vm.runInContext(script+'\nglobalThis.picker={selectChat,applyFolder,selected,setState:value=>state=value};',context);
  const ui = context.picker;
  const refresh = async () => {
    const state=await call('scan',{}),previous=ui.selected.get(f.id);ui.setState(state);
    await ui.selectChat(f.id,state.scanId,previous);return ui.selected.get(f.id);
  };
  let current=await refresh();
  current.assetsSelected.delete(current.assets[0].key);
  const chosen=[...current.assetsSelected];
  const chooseOverride = async () => { await ui.applyFolder(current,override);current.recoverWorkspace=true; };
  await chooseOverride();
  current=await refresh();
  assert.equal(current.destination,override);assert.equal(current.recoverWorkspace,true);
  desktop['thread-project-assignments'][f.id]=assignment;
  await writeFile(globalPath,JSON.stringify(desktop));
  current=await refresh();
  const checkReset = folder => {
    assert.equal(current.destination,folder);assert.equal(current.destinationOverride,undefined);
    assert.equal(current.recoverWorkspace,false);assert.equal(current.folderChoiceReset,true);
    assert.deepEqual([...current.assetsSelected],chosen);
  };
  checkReset(f.workspace);
  await chooseOverride();
  desktop['local-projects'][assignment.projectId].name='Renamed display title';
  await writeFile(globalPath,JSON.stringify(desktop));
  current=await refresh();
  assert.equal(current.destination,override);assert.equal(current.recoverWorkspace,true);
  desktop['local-projects'][assignment.projectId].rootPaths=[otherProject];
  await writeFile(globalPath,JSON.stringify(desktop));
  current=await refresh();checkReset(otherProject);
  await chooseOverride();
  const records=(await readFile(f.path,'utf8')).trim().split('\n').map(JSON.parse);
  records[0].payload.cwd=otherCwd;
  await writeFile(f.path,records.map(JSON.stringify).join('\n')+'\n');
  current=await refresh();checkReset(otherProject);
  await chooseOverride();
  const sameProjectKey=current.projectAssignmentKey,sameProjectHash=current.sourceHash;
  const databasePath=join(f.source,'state_5.sqlite'),database=new DatabaseSync(databasePath);
  database.exec('CREATE TABLE threads(id TEXT,project_id TEXT,cwd TEXT,updated_at INTEGER,rollout_path TEXT);CREATE TABLE project_roots(project_id TEXT,path TEXT,position INTEGER)');
  database.prepare('INSERT INTO threads VALUES(?,?,?,?,?)').run(f.id,assignment.projectId,otherCwd,Math.floor(Date.now()/1000),f.path);
  database.prepare('INSERT INTO project_roots VALUES(?,?,?)').run(assignment.projectId,otherProject,0);database.close();
  current=await refresh();
  assert.equal(current.projectAssignmentKey,sameProjectKey);assert.equal(current.sourceHash,sameProjectHash);
  assert.equal(current.destination,override);assert.equal(current.recoverWorkspace,true);
  await rm(databasePath);
  const savedProject=structuredClone(desktop['local-projects'][assignment.projectId]);
  for(const withRecords of [true,false]) {
    desktop['thread-project-assignments'][f.id]=assignment;
    if(withRecords) {
      desktop['local-projects'][assignment.projectId]={name:'Shared unresolved title',rootPaths:[]};
      desktop['local-projects'].unresolved={name:'Shared unresolved title',rootPaths:[]};
    } else { delete desktop['local-projects'][assignment.projectId];delete desktop['local-projects'].unresolved; }
    await writeFile(globalPath,JSON.stringify(desktop));current=await refresh();await chooseOverride();
    if(withRecords) {
      desktop['local-projects'][assignment.projectId].name='Renamed unresolved title';
      desktop['local-projects'].unresolved.name='Renamed unresolved title';
      await writeFile(globalPath,JSON.stringify(desktop));current=await refresh();
      assert.equal(current.destination,override);assert.equal(current.recoverWorkspace,true);
    }
    const before=current;
    desktop['thread-project-assignments'][f.id]={projectKind:'local',projectId:'unresolved'};
    await writeFile(globalPath,JSON.stringify(desktop));
    await assert.rejects(stageJobs(await discoverCodex(f.source),f.target,[{id:f.id,root:override,sourceHash:before.sourceHash,recoverWorkspace:true}],{jobRoot:join(f.root,'stale-jobs')}),/changed after preview/);
    current=await refresh();checkReset('');
    assert.equal(current.projectTitle,before.projectTitle);assert.notEqual(current.projectAssignmentKey,before.projectAssignmentKey);
    assert.notEqual(current.sourceHash,before.sourceHash);assert.ok(current.folderError);
  }
  desktop['thread-project-assignments'][f.id]=assignment;
  desktop['local-projects'][assignment.projectId]=savedProject;
  await writeFile(globalPath,JSON.stringify(desktop));current=await refresh();
  assert.equal(current.destination,otherProject);assert.equal(current.recoverWorkspace,false);
  const index=await discoverCodex(f.source),sourceHash=hash(await readFile(f.path));
  const staged=await stageJobs(index,f.target,[{id:f.id,root:current.destination,sourceHash:current.sourceHash,assets:[...current.assetsSelected],recoverWorkspace:current.recoverWorkspace}],{jobRoot:join(f.root,'jobs')});
  assert.equal(staged.job.sources[0].destinationFolder,otherProject);
  const receipt=await applyJobs(staged.path),target=await inspectTarget(f.target);
  assert.equal(target.projects.length,1);assert.equal(target.projects[0].root,otherProject);
  assert.equal(target.projects[0].title,'Renamed display title');assert.equal(receipt.fileCounts.workspace,0);
  assert.equal(hash(await readFile(f.path)),sourceHash);
  assert.deepEqual(await readdir(override),[]);
});

test('folder omissions require explicit previewed choices and remain retryable after verified import', async t => {
  let child, f;
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      await new Promise(resolve => { child.once('exit', resolve); if (!child.kill()) resolve(); });
    }
    if (f) await rm(join(process.env.HOME, 'Library/Application Support/Threadlift/worker-locks', hash(f.target)), { recursive: true, force: true });
  });
  f = await folderFixture(t);
  const sources = await Promise.all(f.paths.map(p => readFile(p).then(hash)));
  child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { servePicker } from './src/server.mjs';
    const picker = await servePicker({ codexHome:process.argv[1], t3Home:process.argv[2], jobRoot:process.argv[3], openBrowser:false, reopen:false, directWorker:true });
    console.log(picker.url);
  `, f.source, f.target, join(f.root, 'jobs')], { stdio: ['ignore', 'pipe', 'inherit'] });
  const url = await new Promise((resolve, reject) => {
    child.stdout.once('data', data => resolve(String(data).trim()));
    child.once('error', reject); child.once('exit', code => reject(new Error(`Picker exited: ${code}`)));
  });
  const call = async (url, path, data, expected = 200) => {
    const [base, token] = url.split('#');
    const response = await fetch(base + 'api/' + path, { method: data ? 'POST' : 'GET', headers: { Authorization:'Bearer ' + token, ...(data ? { 'Content-Type':'application/json' } : {}) }, body:data ? JSON.stringify(data) : undefined });
    const result = await response.json();
    if (expected === null) return { ...result, responseStatus:response.status };
    assert.equal(response.status, expected, JSON.stringify(result)); return result;
  };
  assert.equal((await call(url, 'folder', { root:f.workspace })).folderError, null);
  assert.match((await call(url, 'folder', { root:f.missingRoot })).folderError, /missing/);
  assert.match((await call(url, 'folder', { root:'/' })).folderError, /Choose/);
  const previews = await Promise.all(f.ids.slice(0, 3).map(id => call(url, 'preview', { id })));
  assert.ok(previews.slice(1).every(c => c.folderError));
  await call(url, 'preview', { id:f.ids[4] }, 400);
  const selections = [{ id:f.ids[0], sourceHash:previews[0].sourceHash, root:f.workspace }];
  const omittedFolderChats = previews.slice(1).map(c => ({ id:c.id, sourceHash:c.sourceHash, root:f.missingRoot }));
  const request = { selections, omittedFolderChats, acceptFolderOmissions:true, omittedChats:[f.ids[4]], acceptOmitted:true, acceptMissing:true };
  assert.match((await call(url, 'prepare', { ...request, acceptFolderOmissions:false }, 400)).error, /Confirm/);
  assert.match((await call(url, 'prepare', { ...request, selections:[...selections, omittedFolderChats[0]] }, 400)).error, /Invalid skipped-folder/);
  assert.match((await call(url, 'prepare', { ...request, omittedFolderChats:[{ ...omittedFolderChats[0], sourceHash:'stale' }] }, 400)).error, /Invalid skipped-folder/);
  assert.match((await call(url, 'prepare', { ...request, omittedFolderChats:[{ ...omittedFolderChats[0], root:f.workspace }] }, 400)).error, /available folder/);
  assert.match((await call(url, 'prepare', { ...request, omittedFolderChats:[omittedFolderChats[0], omittedFolderChats[0]] }, 400)).error, /Invalid skipped-folder/);
  assert.match((await call(url, 'prepare', { ...request, selections:[] }, 400)).error, /Select at least one/);
  const concurrent = await Promise.all([call(url, 'prepare', request, null), call(url, 'prepare', request, null)]);
  assert.deepEqual(concurrent.map(r => r.responseStatus).sort(), [200, 400]);
  assert.match(concurrent.find(r => r.responseStatus === 400).error, /already being prepared/);
  const prepared = concurrent.find(r => r.responseStatus === 200);
  let state;
  for (let i = 0; i < 100; i++) {
    state = await call(prepared.url, 'state');
    if (['complete', 'failed'].includes(state.status.phase)) break;
    await delay(50);
  }
  assert.equal(state.status.phase, 'complete', JSON.stringify(state.status));
  assert.equal((await readdir(join(f.root, 'jobs'))).length, 1);
  const receipt = state.status.result, target = await inspectTarget(f.target);
  assert.equal(receipt.threads.length, 1); assert.equal(receipt.files, 3); assert.equal(receipt.missing.length, 1);
  assert.deepEqual(new Set(receipt.omittedChats.map(c => c.id)), new Set([f.ids[1], f.ids[2], f.ids[4]]));
  assert.ok(receipt.omittedChats.filter(c => c.id !== f.ids[4]).every(c => c.error.startsWith('Skipped by user:')));
  assert.ok(target.owners[f.ids[0]]); assert.ok(target.owners[f.ids[3]]);
  for (const id of [f.ids[1], f.ids[2], f.ids[4]]) assert.equal(target.owners[id], undefined);
  assert.deepEqual(await Promise.all(f.paths.map(p => readFile(p).then(hash))), sources);
});
