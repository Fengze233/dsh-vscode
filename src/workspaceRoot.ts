// 启动目录、面板自动绑定和文件授权必须使用同一套 URI 规则。
type WorkspaceUri = { scheme: string; authority?: string; fsPath: string };

export function isSupportedWorkspaceUri(uri: WorkspaceUri, remoteName?: string): boolean {
  if (uri.scheme === 'file') return !uri.authority;
  if (uri.scheme !== 'vscode-remote' || !remoteName || !uri.authority) return false;
  const separator = uri.authority.indexOf('+');
  return separator > 0 && separator < uri.authority.length - 1
    && uri.authority.slice(0, separator) === remoteName;
}

/** 先按原始索引选目录。仅索引越界时回退第一个，不把虚拟根替换为另一个工作区。 */
export function resolveWorkspaceRoot(
  folders: readonly { uri: WorkspaceUri }[],
  index: number,
  remoteName?: string,
): string | undefined {
  const folder = folders[index] ?? folders[0];
  return folder && isSupportedWorkspaceUri(folder.uri, remoteName) ? folder.uri.fsPath : undefined;
}

/** 仅空窗口使用空后缀。不支持的根不参与会话恢复和保存。 */
export function resolveLastSessionKey(
  folders: readonly { uri: WorkspaceUri }[],
  index: number,
  remoteName?: string,
): string | undefined {
  const root = resolveWorkspaceRoot(folders, index, remoteName);
  if (folders.length > 0 && !root) return undefined;
  return `dsh.lastSessionId:${root ?? ''}`;
}
