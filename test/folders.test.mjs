import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { folderFixture } from './folder-fixture.mjs';
import { hash } from '../src/codex.mjs';
import { inspectTarget } from '../src/target.mjs';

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
