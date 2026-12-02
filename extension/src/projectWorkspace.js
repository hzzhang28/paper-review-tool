'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { describeProject, projectId } = require('./projects');
const same = (a, b) => process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b);
const key = root => 'paperReview.openProject.' + projectId(root, '');
const valid = record => record && Date.now() - record.at >= 0 && Date.now() - record.at < 15 * 60000 &&
  typeof record.file === 'string' && path.basename(record.file) === record.file &&
  typeof record.nonce === 'string' && ['approved', 'unreviewed', undefined].includes(record.initialReview);

// globalState is Profile-specific. A short-lived request beside the project's
// metadata lets the destination Profile resume even the first initialization.
function handoffFile(root) {
  const file = path.join(root, '.paper-manager/window-open.json');
  for (const target of [root, path.dirname(file), file]) {
    let stat;
    try { stat = fs.lstatSync(target); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    if (stat.isSymbolicLink() || !same(fs.realpathSync(target), target) ||
      (target === file ? !stat.isFile() : !stat.isDirectory())) throw Error('项目路径不能经过符号链接，项目元数据必须是普通文件。');
  }
  return file;
}
function readHandoff(file) {
  try {
    if (fs.statSync(file).size > 4096) return;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  }
  catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return; throw error; }
}
function writeHandoff(file, record) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = file + '.' + record.nonce + '.tmp';
  let written = false;
  try {
    fs.writeFileSync(temporary, JSON.stringify(record), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    written = true;
    fs.renameSync(temporary, file);
  } finally { if (written) fs.rmSync(temporary, { force: true }); }
}
class ProjectWorkspace {
  constructor(vscode, state) { this.vscode = vscode; this.state = state; }
  folders() { return this.vscode.workspace.workspaceFolders || []; }
  matches(root) { return this.folders().some(folder => folder.uri.scheme === 'file' && same(folder.uri.fsPath, root)); }
  async open(project) {
    const record = { file: project.file, initialReview: project.initialReview, at: Date.now(), nonce: randomUUID() };
    const pendingKey = key(project.root);
    const config = this.vscode.workspace.getConfiguration('paperReview');
    const value = config.get('workspace.profile', '');
    const profile = typeof value === 'string' ? value.trim() : '';
    const newWindow = this.folders().length > 0 && config.get('workspace.openMode') !== 'reuseWindow';
    const options = { forceNewWindow: newWindow, forceReuseWindow: !newWindow };
    const handoff = profile ? handoffFile(project.root) : undefined;
    try {
      if (profile) {
        options.forceProfile = profile;
        writeHandoff(handoff, record);
      } else await this.state.update(pendingKey, record);
      await this.vscode.commands.executeCommand('vscode.openFolder', this.vscode.Uri.file(project.root), options);
    } catch (error) {
      if (handoff && readHandoff(handoff)?.nonce === record.nonce) fs.unlinkSync(handoff);
      if (this.state.get(pendingKey)?.nonce === record.nonce) await this.state.update(pendingKey, undefined);
      throw error;
    }
  }
  pending() {
    for (const folder of this.folders()) {
      if (folder.uri.scheme !== 'file') continue;
      const root = folder.uri.fsPath, handoff = path.join(root, '.paper-manager/window-open.json');
      const sharedRecord = fs.existsSync(handoff) ? readHandoff(handoffFile(root)) : undefined, localRecord = this.state.get(key(root));
      const shared = valid(sharedRecord) && (!valid(localRecord) || sharedRecord.at > localRecord.at), record = shared ? sharedRecord : localRecord;
      if (valid(record)) {
        return { project: { ...describeProject(path.join(root, record.file)), initialReview: record.initialReview },
          ...(shared ? { handoff } : { key: key(root) }), nonce: record.nonce };
      }
    }
    if (this.folders().length !== 1 || this.vscode.workspace.getConfiguration('paperReview').get('workspace.autoOpenProject') === false) return;
    const folder = this.folders()[0]; if (folder.uri.scheme !== 'file') return;
    const root = folder.uri.fsPath, descriptor = path.join(root, '.paper-manager/project.json');
    if (!fs.existsSync(descriptor)) return;
    for (const target of [root, path.join(root, '.paper-manager'), descriptor]) {
      if (fs.lstatSync(target).isSymbolicLink() || !same(fs.realpathSync(target), target)) throw Error('项目路径不能经过符号链接。');
    }
    const file = JSON.parse(fs.readFileSync(descriptor, 'utf8')).masterFile;
    if (typeof file !== 'string' || path.basename(file) !== file) throw Error('项目描述文件无效。');
    return { project: describeProject(path.join(root, file)) };
  }
  async complete(pending) {
    if (pending.handoff && readHandoff(pending.handoff)?.nonce === pending.nonce) fs.unlinkSync(pending.handoff);
    if (pending.key && this.state.get(pending.key)?.nonce === pending.nonce) await this.state.update(pending.key, undefined);
  }
}
module.exports = { ProjectWorkspace, same, key };
