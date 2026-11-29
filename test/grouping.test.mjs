import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { bulkFixture } from './bulk-fixture.mjs';
import { fixture } from './fixtures.mjs';
import { discoverCodex, hash, localFileLinks, readConversation } from '../src/codex.mjs';
import { stageJobs, applyJobs } from '../src/jobs.mjs';
import { stageJob } from '../src/stage.mjs';
import { applyJob, inspectTarget } from '../src/target.mjs';
import { resolveMarkdownFileLinkTarget } from '../vendor/t3.mjs';

test('distinct No project folders share one native group across batches and keep their own files and cwd', async t => {
  const f = await bulkFixture(t, 26), options = { jobRoot: join(f.root, 'jobs') };
  const globalPath = join(f.source, '.codex-global-state.json');
  const desktop = JSON.parse(await readFile(globalPath, 'utf8'));
  const seed = await stageJob(await discoverCodex(f.source), f.target, [{ id: f.ids[0] }], options);
  // A named job staged by older Threadlift versions has neither grouping field.
  delete seed.job.batch.threads[0].projectRoot;
  delete seed.job.batch.threads[0].projectKind;
  await writeFile(seed.path, JSON.stringify(seed.job));
  await applyJob(seed.path);
  const existing = (await inspectTarget(f.target)).projects.find(p => p.root === f.workspace);
  const db = new DatabaseSync(seed.job.target.dbPath, { readOnly: true });
  t.after(() => db.close());
  const storedThread = db.prepare('SELECT payload_json FROM orchestration_v2_projection_threads WHERE thread_id=?');
  const oldThread = storedThread.get(`import:codex:${f.ids[0]}`).payload_json;

  const moved = join(f.root, 'physical-directory'), nativeScratch = join(f.target, 'scratch');
  const remappedFolder = join(f.root, 'chosen-working-folder');
  await Promise.all([mkdir(moved), mkdir(remappedFolder)]);
  desktop['local-projects']['local-1'].name = 'Different name in Codex now';
  desktop['local-projects'].moved = { name: 'Studio lookbooks', rootPaths: [moved] };
  const chats = [];
  const laterChat = f.ids.at(-1);
  delete desktop['thread-project-assignments'][laterChat];
  for (let i = 1; i < f.ids.length - 1; i++) {
    const id = f.ids[i], cwd = join(f.scratch, `old-session-${i}`);
    await mkdir(cwd);
    const html = `<!doctype html><title>Lookbook ${i}</title>`;
    await writeFile(join(cwd, 'page.html'), html);
    const records = (await readFile(f.paths[i], 'utf8')).trim().split('\n').map(JSON.parse);
    records[0].payload.cwd = cwd;
    records.at(-1).payload.content[0].text = 'Read the [lookbook](./page.html).';
    await writeFile(f.paths[i], records.map(JSON.stringify).join('\n') + '\n');
    if (i <= 21) delete desktop['thread-project-assignments'][id];
    else if (i <= 23) desktop['thread-project-assignments'][id] = { projectKind: 'local', projectId: 'moved' };
    const group = i <= 21 ? nativeScratch : i <= 23 ? moved : f.workspace;
    chats.push({ id, cwd, group, html, override: i === 21 ? remappedFolder : undefined });
  }
  // The first chat in this named group has only the database assignment.
  delete desktop['thread-project-assignments'][f.ids[22]];
  const sourceDb = join(f.source, 'state_5.sqlite'), source = new DatabaseSync(sourceDb);
  source.exec('CREATE TABLE threads(id TEXT,project_id TEXT,cwd TEXT,updated_at INTEGER,rollout_path TEXT);CREATE TABLE project_roots(project_id TEXT,path TEXT,position INTEGER)');
  source.prepare('INSERT INTO threads VALUES(?,?,?,?,?)').run(f.ids[22], 'moved', join(f.scratch, 'old-session-22'), Math.floor(Date.now()/1000), f.paths[22]);
  source.prepare('INSERT INTO project_roots VALUES(?,?,?)').run('moved', moved, 0);
  source.close();
  await writeFile(globalPath, JSON.stringify(desktop));
  const sourcePaths = [...f.paths, globalPath, sourceDb], sourceHashes = await Promise.all(sourcePaths.map(p => readFile(p).then(hash)));
  const index = await discoverCodex(f.source, { days: 0 });
  const selections = chats.map(({ id, override }) => ({ id, root: override }));
  const staged = await stageJobs(index, f.target, selections, options);
  assert.equal(staged.job.jobs.length, 2);
  await assert.rejects(stat(nativeScratch), { code: 'ENOENT' });
  const result = await applyJobs(staged.path);
  assert.equal(result.threads.length, chats.length);
  assert.equal(result.missing.length, 0);
  const target = await inspectTarget(f.target);
  assert.equal(target.projects.length, 3);
  assert.deepEqual(target.projects.find(p => p.root === f.workspace), existing);
  assert.equal(target.projects.find(p => p.root === moved)?.title, 'Studio lookbooks');
  const noProject = target.projects.find(p => p.root === nativeScratch);
  assert.equal(noProject?.title, 'No project');
  assert.equal(storedThread.get(`import:codex:${f.ids[0]}`).payload_json, oldThread);
  const later = await stageJob(index, f.target, [{ id: laterChat }], options);
  assert.equal(later.job.batch.projects.length, 0);
  assert.equal(later.job.batch.threads[0].events[0].payload.projectId, noProject.id);

  const runtime = db.prepare('SELECT runtime_payload_json FROM provider_session_runtime WHERE thread_id=?');
  const message = db.prepare('SELECT payload_json FROM orchestration_v2_projection_messages WHERE thread_id=? AND role=?');
  for (const { id, cwd, group, html, override } of chats) {
    const threadId = target.owners[id];
    const shell = JSON.parse(storedThread.get(threadId).payload_json);
    const project = target.projects.find(p => p.id === shell.projectId);
    assert.equal(project.root, group);
    assert.equal(shell.worktreePath, group === nativeScratch ? (override ?? cwd) : null);
    const workingFolder = shell.worktreePath ?? project.root;
    assert.equal(JSON.parse(runtime.get(threadId).runtime_payload_json).cwd, workingFolder);
    const user = JSON.parse(message.get(threadId, 'user').payload_json);
    assert.deepEqual(user.attachments.map(a => a.name).sort(), ['brief.pdf', 'sample.png']);
    for (const asset of user.attachments) {
      const bytes = await readFile(join(f.target, 'userdata', 'attachments', asset.id + extname(asset.name)));
      assert.equal(hash(bytes), hash(await readFile(join(f.scratch, asset.name))));
    }
    const assistant = JSON.parse(message.get(threadId, 'assistant').payload_json);
    const links = localFileLinks(assistant.text, workingFolder);
    assert.equal(links.length, 1);
    assert.equal(await readFile(resolveMarkdownFileLinkTarget(links[0].href, workingFolder), 'utf8'), html);
    assert.equal(await readFile(join(cwd, 'page.html'), 'utf8'), html);
  }
  assert.deepEqual(await Promise.all(sourcePaths.map(p => readFile(p).then(hash))), sourceHashes);
});

test('a same-folder change of group invalidates the preview and an unresolved named assignment needs a folder', async t => {
  const f = await fixture(t), options = { jobRoot: join(f.root, 'jobs') };
  const path = join(f.source, '.codex-global-state.json');
  const desktop = JSON.parse(await readFile(path, 'utf8'));
  const assignment = desktop['thread-project-assignments'][f.id];
  delete desktop['thread-project-assignments'][f.id];
  await writeFile(path, JSON.stringify(desktop));
  // Full rollout parsing still recovers the working folder if the cheap first-line probe misses a BOM.
  await writeFile(f.path, '\uFEFF' + await readFile(f.path, 'utf8'));
  const index = await discoverCodex(f.source), before = await readConversation(index.chats[0], index);
  assert.equal(before.projectKind, 'none');
  assert.equal(before.root, f.scratch);
  assert.equal(before.projectRoot, null);
  assert.equal(before.projectTitle, 'No project');
  desktop['thread-project-assignments'][f.id] = assignment;
  desktop['local-projects'][assignment.projectId].rootPaths = [before.cwd];
  await writeFile(path, JSON.stringify(desktop));
  const assigned = await discoverCodex(f.source), after = await readConversation(assigned.chats[0], assigned);
  assert.equal(after.projectKind, 'project');
  assert.equal(after.projectRoot, before.cwd);
  assert.equal(after.root, before.root);
  assert.notEqual(after.sourceHash, before.sourceHash);
  await assert.rejects(stageJob(index, f.target, [{ id: f.id, sourceHash: before.sourceHash }], options), /changed after preview/i);

  desktop['local-projects'][assignment.projectId].rootPaths = [];
  await writeFile(path, JSON.stringify(desktop));
  const broken = await discoverCodex(f.source);
  const chat = await readConversation(broken.chats[0], broken);
  assert.equal(chat.projectKind, 'project');
  assert.equal(chat.root, '');
  assert.equal(chat.projectTitle, 'Moved project');
  await assert.rejects(stageJob(broken, f.target, [{ id: f.id }], options), /folder|root/i);

  desktop['local-projects'][assignment.projectId].rootPaths = [f.workspace];
  await writeFile(path, JSON.stringify(desktop));
  const relocated = join(f.root, 'new-directory-name');
  await rename(f.workspace, relocated);
  const remapped = await stageJob(await discoverCodex(f.source), f.target, [{ id: f.id, root: relocated }], options);
  await applyJob(remapped.path);
  assert.equal((await inspectTarget(f.target)).projects.find(p => p.root === relocated)?.title, 'Moved project');
});
