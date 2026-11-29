import { readFile, writeFile, appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { bulkFixture } from './bulk-fixture.mjs';
import { discoverCodex } from '../src/codex.mjs';
import { stageJobs, applyJobs } from '../src/jobs.mjs';

export async function folderFixture(t) {
  const f = await bulkFixture(t, 5), missingRoot = join(f.root, 'missing-project');
  const path = join(f.source, '.codex-global-state.json'), global = JSON.parse(await readFile(path, 'utf8'));
  global['local-projects'].missing = { name: 'Missing project', rootPaths: [missingRoot] };
  for (const id of f.ids.slice(1, 3)) global['thread-project-assignments'][id] = { projectKind: 'local', projectId: 'missing' };
  await writeFile(path, JSON.stringify(global));
  const names = ['Ready chat', 'Missing folder one', 'Missing folder two', 'Existing T3 chat', 'Unreadable chat'];
  await writeFile(join(f.source, 'session_index.jsonl'), f.ids.map((id, i) => JSON.stringify({ id, thread_name: names[i] })).join('\n') + '\n');
  const records = (await readFile(f.paths[0], 'utf8')).trim().split('\n').map(JSON.parse);
  records.at(-1).payload.content[0].text += `\n[Unavailable file](${join(f.scratch, 'missing.pdf')})`;
  await writeFile(f.paths[0], records.map(JSON.stringify).join('\n') + '\n');
  await appendFile(f.paths[4], '{broken JSON}\n');
  const existing = await stageJobs(await discoverCodex(f.source), f.target, [{ id: f.ids[3] }], { jobRoot: join(f.root, 'existing') });
  await applyJobs(existing.path);
  return { ...f, missingRoot };
}
