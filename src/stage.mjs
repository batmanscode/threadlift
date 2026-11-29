import { readFile, writeFile, mkdir, lstat, realpath, rm } from 'node:fs/promises';
import { join, dirname, basename, resolve, relative } from 'node:path';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { discoverCodex, readConversation, workspaceInventory, hash, inside, expand, localFileLinks, projectFileHref, rewriteFileLinks, LIMITS } from './codex.mjs';
import { inspectTarget, makeThread, makeProject, attachmentRecord, projectDefaults, atomicJson, noProjectRoot } from './target.mjs';

export const defaultJobRoot = () => join(homedir(), 'Library/Application Support/Threadlift/jobs');

export async function stageJob(index, t3Home, selections, { jobRoot = defaultJobRoot(), acceptMissing = false, plannedProjects = [], plannedFiles = new Map() } = {}) {
  if (!Array.isArray(selections) || selections.length < 1 || selections.length > 20) throw new Error('Select between 1 and 20 chats.');
  if (new Set(selections.map(s => s.id)).size !== selections.length) throw new Error('A chat was selected twice.');
  index = await discoverCodex(index.codexHome, { days: 0 });
  const target = await inspectTarget(t3Home);
  const id = randomUUID(), directory = join(expand(jobRoot), id);
  await mkdir(dirname(directory), { recursive: true, mode: 0o700 });
  await mkdir(directory, { mode: 0o700 });
  try {
    const job = { format: 'threadlift-job-v1', codexHome: index.codexHome, id, createdAt: new Date().toISOString(),
      target: { home: target.home, state: target.state, dbPath: target.dbPath, fingerprint: target.fingerprint, version: target.version, formatVersion: target.formatVersion },
      compatibilityWarnings: target.warnings,
      batch: { projects: [], threads: [] }, files: [], expectedExisting: [], linkedFiles: [], missing: [], skipped: [], sources: [] };
    let stagedBytes = 0, historyBytes = 0;
    const projects = new Map(target.projects.map(p => [resolve(p.root), p.id]));
    for (const p of plannedProjects) {
      const root = resolve(p.payload.workspaceRoot), existing = projects.get(root);
      if (existing && existing !== p.aggregateId) throw new Error('A project for this folder changed during preparation. Rescan before importing.');
      projects.set(root, p.aggregateId);
    }
    async function stageBytes(bytes, destination, displayName, kind, root, mode) {
      const planned = job.files.find(f => f.destination === destination);
      if (planned) {
        if (planned.sha256 !== hash(bytes)) throw new Error(`Selected chats contain conflicting files: ${destination}`);
        return;
      }
      stagedBytes += bytes.length;
      if (stagedBytes > LIMITS.stagedBytes) throw Object.assign(new Error('Selected recovery exceeds the 1 GiB staging limit for one batch.'), { code: 'THREADLIFT_BATCH_LIMIT' });
      const sha256 = hash(bytes), staged = join(directory, 'files', `${job.files.length}-${sha256}`);
      await mkdir(dirname(staged), { recursive: true, mode: 0o700 });
      await writeFile(staged, bytes, { mode: 0o600, flag: 'wx' });
      job.files.push({ staged, destination, sha256, sizeBytes: bytes.length, displayName, kind, ...(root ? { root, mode } : {}) });
    }
    async function stageProjectFile(bytes, destination, displayName, kind, root, chat, mode) {
      if (!inside(root, destination)) throw new Error('Recovery path escapes its destination.');
      if (plannedFiles.has(destination)) {
        if (plannedFiles.get(destination) !== hash(bytes)) throw new Error(`Selected chats contain conflicting files: ${destination}`);
        if (!job.expectedExisting.some(f => f.destination === destination)) job.expectedExisting.push({ destination, sha256: hash(bytes), displayName });
        return;
      }
      const existing = await lstat(destination).catch(e => { if (e.code === 'ENOENT') return null; throw e; });
      if (existing) {
        if (!existing.isFile() || existing.isSymbolicLink() || hash(await readFile(destination)) !== hash(bytes))
          throw new Error(`Recovery would overwrite ${destination}. Choose an empty folder or keep files in place.`);
        if (!job.expectedExisting.some(f => f.destination === destination)) job.expectedExisting.push({ destination, sha256: hash(bytes), displayName });
        job.skipped.push({ chat, file: displayName, reason: 'identical file already present' });
        return;
      }
      await stageBytes(bytes, destination, displayName, kind, root, mode);
    }
    for (const selected of selections) {
      if (selected?.root !== undefined && (typeof selected.root !== 'string' || !selected.root.trim()))
        throw new Error(`Invalid chat selection: choose a project folder for “${index.chats.find(c => c.id === selected.id)?.title || 'this chat'}”.`);
      if (!selected || typeof selected.id !== 'string' ||
        (selected.recoverWorkspace !== undefined && typeof selected.recoverWorkspace !== 'boolean') ||
        (selected.assets !== undefined && (!Array.isArray(selected.assets) || selected.assets.some(a => typeof a !== 'string')))) throw new Error('Invalid chat selection.');
      const meta = index.chats.find(c => c.id === selected.id);
      if (!meta) throw new Error('Selected chat is not in this scan. Rescan first.');
      if (target.owners[meta.id]) throw new Error(`“${meta.title}” is already in T3. Existing or partial imports will not be overwritten.`);
      const conversation = await readConversation(meta, index);
      if (conversation.isHelper) throw new Error('This is an internal Codex helper session. Import the main chat instead.');
      if (selected.sourceHash && selected.sourceHash !== conversation.sourceHash) throw new Error(`“${meta.title}” changed after preview. Review it again.`);
      const rootValue = selected.root ?? conversation.root;
      if (!rootValue) throw new Error(`Choose the current project folder for “${conversation.title}”.`);
      const root = expand(rootValue);
      if (!root || root === '/') throw new Error('Choose the project folder for this chat.');
      if (!(await lstat(root).catch(() => null))?.isDirectory()) throw new Error(`Project folder not found for “${conversation.title}”: ${root}. Locate its current path before importing.`);
      if ((await realpath(root)) !== resolve(root)) throw new Error('Choose the real project folder rather than a symlink.');
      const projectRoot = conversation.projectKind === 'none' ? await noProjectRoot(target) : root;
      const projectTitle = conversation.projectKind === 'none' ? 'No project'
        : conversation.projectTitle === 'Project folder unavailable' ? basename(root) : conversation.projectTitle;
      let projectId = projects.get(projectRoot);
      if (!projectId) {
        projectId = `threadlift-project-${randomUUID()}`; projects.set(projectRoot, projectId);
        job.batch.projects.push(makeProject(projectId, projectRoot, projectTitle));
      }
      const defaults = projectDefaults(target.settings, projectId);
      const providerHome = await realpath(expand(defaults.codexHome || join(homedir(), '.codex'))).catch(() => null);
      if (providerHome !== index.codexHome) throw new Error('The selected Codex home differs from the home used by T3’s default Codex instance. Choose matching homes first; Threadlift does not move credentials or provider histories.');
      const threadId = `import:codex:${conversation.id}`, attachments = [];
      if (selected.assets?.some(k => !conversation.assets.some(a => a.key === k))) throw new Error('A selected file is no longer in this conversation. Review it again.');
      const chosen = selected.assets === undefined ? new Set(conversation.assets.map(a => a.key)) : new Set(selected.assets);
      let inventory;
      if (selected.recoverWorkspace) {
        if (resolve(conversation.cwd) === root) throw new Error('The files are already in the selected folder.');
        if (inside(conversation.cwd, root) || inside(root, conversation.cwd)) throw new Error('Choose a destination that does not contain or sit inside the original workspace.');
        inventory = await workspaceInventory(conversation.cwd);
        job.skipped.push(...inventory.skipped.map(s => ({ chat: conversation.title, file: s.path, reason: s.reason })));
      }
      const generated = conversation.assets.filter(a => chosen.has(a.key) && !a.error && (a.kind === 'reference' || a.role === 'assistant'));
      const workspaceFiles = new Map(inventory?.files.map(f => [f.source, f]));
      const paths = generated.filter(a => a.path && !inside(root, a.path) && !workspaceFiles.has(a.path)).map(a => a.path);
      // One tree for selected companions preserves e.g. report.html -> assets/logo.png.
      let sourceBase = paths.length ? dirname(paths[0]) : '';
      for (const path of paths) while (!inside(sourceBase, path)) sourceBase = dirname(sourceBase);
      const recoveredByMessage = new Map(), extraByMessage = new Map();
      const messageLinks = conversation.messages.map(message => new Set(localFileLinks(message.text, message.cwd).map(link => link.sourcePath)));
      for (const asset of conversation.assets) {
        if (!chosen.has(asset.key)) { job.skipped.push({ chat: conversation.title, file: asset.name, reason: 'not selected' }); continue; }
        if (asset.error) { job.missing.push({ chat: conversation.title, file: asset.name, reason: asset.error }); continue; }
        if (asset.kind === 'reference' || asset.role === 'assistant') {
          const workspaceFile = asset.path ? workspaceFiles.get(asset.path) : null;
          const useWorkspace = Boolean(workspaceFile);
          const destination = asset.path && inside(root, asset.path) ? asset.path : useWorkspace
            ? join(root, relative(conversation.cwd, asset.path))
            : join(root, 'Threadlift files', conversation.id, asset.path ? relative(sourceBase, asset.path) : join('inline', asset.sha256.slice(0,12) + '-' + (basename(asset.name) || 'file')));
          await stageProjectFile(asset.bytes, destination, asset.name, workspaceFile ? 'workspace' : 'linked', root, conversation.title, workspaceFile?.mode);
          const href = projectFileHref(root, destination);
          if (!job.linkedFiles.some(f => f.path === destination)) job.linkedFiles.push({ chat: conversation.title, name: asset.name, path: destination });
          if (!recoveredByMessage.has(asset.messageIndex)) recoveredByMessage.set(asset.messageIndex, new Map());
          if (asset.path) recoveredByMessage.get(asset.messageIndex).set(asset.path, href);
          const message = conversation.messages[asset.messageIndex];
          if (message.role === 'assistant' && (!asset.path || !messageLinks[asset.messageIndex].has(asset.path))) {
            if (!extraByMessage.has(asset.messageIndex)) extraByMessage.set(asset.messageIndex, new Map());
            const label = asset.name.replace(/[\r\n]/g, ' ').replace(/[\\[\]*_&`<>]/g, '\\$&');
            extraByMessage.get(asset.messageIndex).set(href, `[${label}](${href})`);
          }
          continue;
        }
        const identity = attachmentRecord(threadId, asset);
        await stageBytes(asset.bytes, join(target.state, 'attachments', identity.fileName), asset.name, 'attachment');
        attachments.push({ messageIndex: asset.messageIndex, attachment: identity.attachment });
      }
      for (const [messageIndex] of conversation.messages.entries()) {
        const a = attachments.filter(a => a.messageIndex === messageIndex).map(a => a.attachment);
        if (a.length > 100 || a.filter(a => a.type === 'image').reduce((sum,a) => sum+a.sizeBytes,0) > 80*1024*1024) throw new Error('A message exceeds T3 attachment limits; reduce its selected attachments.');
      }
      if (inventory) {
        for (const file of inventory.files) {
          const destination = join(root, file.path);
          const bytes = await readFile(file.source);
          await stageProjectFile(bytes, destination, file.path, 'workspace', root, conversation.title, file.mode);
        }
      }
      const messages = conversation.messages.map((message, index) => {
        const recovered = recoveredByMessage.get(index), extra = extraByMessage.get(index);
        let text = recovered ? rewriteFileLinks(message.text, message.cwd, recovered) : message.text;
        if (extra) text = [...extra.values()].join('\n') + (text ? '\n\n' + text : '');
        return { ...message, text };
      });
      const thread = makeThread({ ...conversation, messages }, projectId, root, attachments, defaults);
      thread.projectRoot = projectRoot;
      thread.projectKind = conversation.projectKind;
      historyBytes += Buffer.byteLength(JSON.stringify(thread));
      if (historyBytes > LIMITS.batchHistoryBytes) throw Object.assign(new Error('Selected history exceeds the 256 MiB event limit for one batch.'), { code: 'THREADLIFT_BATCH_LIMIT' });
      job.batch.threads.push(thread);
      job.sources.push({ id: conversation.id, title: conversation.title, sourceHash: conversation.sourceHash,
        sourcePath: conversation.path, originalFolder: conversation.cwd, destinationFolder: root,
        projectId, projectRoot, projectTitle: target.projects.find(p => p.id === projectId)?.title
          || [...plannedProjects, ...job.batch.projects].find(p => p.aggregateId === projectId)?.payload.title || projectTitle,
        projectKind: conversation.projectKind, messageCount: conversation.messages.length });
      await writeFile(join(directory, `conversation-${conversation.id}.json`), JSON.stringify({
        id: conversation.id, title: conversation.title, originalFolder: conversation.cwd, sourceHash: conversation.sourceHash,
        messages: conversation.messages.map(({ refs, response, ...m }) => m),
      }, null, 2), { mode: 0o600, flag: 'wx' });
    }
    if (job.missing.length && !acceptMissing) throw new Error('Some selected files are unavailable. Review and acknowledge them before preparing the import.');
    await atomicJson(join(directory, 'job.json'), job);
    await atomicJson(join(directory, 'status.json'), { phase: 'prepared', detail: 'Prepared. No changes have been made to T3.', updatedAt: new Date().toISOString() });
    return { path: join(directory, 'job.json'), directory, job };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}
