/** A correctable targeting error; never an approval or permission change. */
export const WORKSPACE_WRITE_PATH_DENIED = "WORKSPACE_WRITE_PATH_DENIED";

export function workspaceWritePathDenied(error: string, hint: string) {
  return { error, code: WORKSPACE_WRITE_PATH_DENIED, hint };
}

export const isWorkspaceWriteTool = (name: string) =>
  /^fs[._](?:writeFile|editFile|writeAsset)$/u.test(name);
