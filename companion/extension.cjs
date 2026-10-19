const vscode = require('vscode');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const run = promisify(execFile);

exports.activate = function activate(context) {
  const instanceId = randomUUID();
  const output = vscode.window.createOutputChannel('Paired Browser');
  let focusGeneration = 0;
  context.subscriptions.push(vscode.window.onDidChangeWindowState(() => { focusGeneration++; }));
  context.subscriptions.push(output);
  context.subscriptions.push(vscode.commands.registerCommand('paired-browser.register', async () => {
    try {
      if (process.platform !== 'win32') throw new Error('This local UI companion requires Windows.');
      const config = vscode.workspace.getConfiguration('paired-browser');
      const root = config.get('repositoryPath') || path.join(os.homedir(), 'workspace', 'paired-browser');
      const native = path.join(root, 'native', 'bin', 'Release', 'net9.0-windows', 'PairedBrowser.Native.exe');
      // Only a user-invoked command may use foreground capture. Normal browser routing never does.
      if (!vscode.window.state.focused) throw new Error('Invoke registration from the focused editor window.');
      const focus = focusGeneration;
      const captured = JSON.parse((await run(native, ['foreground-editor'], { windowsHide: true, timeout: 15000 })).stdout);
      if (!vscode.window.state.focused || focus !== focusGeneration) throw new Error('Editor focus changed during registration. Invoke the command again.');
      const workspace = vscode.workspace.workspaceFile?.fsPath || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (!workspace) throw new Error('Open a folder or saved workspace before registering.');
      const params = { workspace, editorHwnd: captured.window.hwnd, instanceId };
      const response = await run(config.get('nodePath') || 'node', [path.join(root, 'src', 'cli.js'), 'rpc', 'editor.register', '--json', JSON.stringify(params)], { windowsHide: true, timeout: 20000 });
      const result = JSON.parse(response.stdout);
      context.environmentVariableCollection.replace('PAIRED_BROWSER_WORKSPACE', workspace);
      context.environmentVariableCollection.replace('PAIRED_BROWSER_EDITOR_HWND', captured.window.hwnd);
      output.appendLine(JSON.stringify(result, null, 2));
      vscode.window.showInformationMessage(`Paired Browser registered editor ${captured.window.hwnd}. New integrated terminals inherit its workspace context.`);
    } catch (error) {
      output.appendLine(error.stderr || error.message);
      vscode.window.showErrorMessage(`Paired Browser registration failed: ${error.message}`);
    }
  }));
};
