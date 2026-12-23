/**
 * One stable single-line identity for a multiline check. Python heredocs keep their existing -c form;
 * any other script becomes the same script inside `eval $'...'`, so nobody has to rewrite a working check.
 */
export function missionValidationCommand(command: string): string {
  if (!/[\r\n]/u.test(command.trim())) return command;
  const heredoc = /^([^\r\n]*\bpython(?:\d(?:\.\d+)?)?)\s+-\s+<<\s*(['"])([A-Za-z_]\w*)\2\r?\n([\s\S]*)\r?\n\3\s*$/u.exec(command);
  if (heredoc) {
    const expression = `exec(${JSON.stringify(heredoc[4])})`;
    return `${heredoc[1]} -c '${expression.replaceAll("'", "'\\''")}'`;
  }
  const script = command.trim().replace(/\r\n?/gu, "\n").replaceAll("\\", "\\\\").replaceAll("'", "\\'").replaceAll("\n", "\\n");
  return `eval $'${script}'`;
}
