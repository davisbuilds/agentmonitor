export function isFailedCodexToolResult(result: Record<string, unknown>, wrapped?: boolean): boolean {
  const exitCode = result.exit_code;
  if (result.is_error === true || result.success === false || result.outcome === 'failure'
    || (typeof exitCode === 'number' && Number.isInteger(exitCode) && exitCode !== 0)) return true;

  const output = result.output ?? result.content_preview;
  const block: unknown = Array.isArray(output) ? output[0] : undefined;
  const first = block !== null && typeof block === 'object' && 'text' in block ? block.text : output;
  if (typeof first !== 'string') return false;
  const header = first.slice(0, 4096);
  const scriptFailed = /^Script failed\r?\nWall time:? \d+(?:\.\d+)? seconds\r?\n(?:Output:|Final output:)(?:\r?\n|$)/;
  if (wrapped === true) return scriptFailed.test(header);
  if (wrapped === undefined && scriptFailed.test(header)) return true;

  const shell = /^Exit code: (-?\d+)\r?\nWall time: \d+(?:\.\d+)? seconds\r?\nOutput:(?:\r?\n|$)/.exec(header);
  if (shell) return Number(shell[1]) !== 0;
  const direct = header.replace(/^Command: [\w./-]+ -[a-z]+ (?:'[^'\r\n]*'|"(?:[^"\\\r\n]|\\[^\r\n])*")\r?\n(?=Chunk ID: )/, '');
  const unified = /^(?:Chunk ID: [a-f0-9]+\r?\n)?Wall time: \d+(?:\.\d+)? seconds\r?\nProcess exited with code (-?\d+)\r?\n(?:Original token count: \d+\r?\n)?(?:Output:|Final output:)(?:\r?\n|$)/.exec(direct);
  return unified !== null && Number(unified[1]) !== 0;
}
