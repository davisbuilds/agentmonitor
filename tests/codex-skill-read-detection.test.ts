import assert from 'node:assert/strict';
import test from 'node:test';
import { extractCodexSkillReads } from '../src/skills/invocation-detection.js';

const alpha = '/skills/alpha/SKILL.md';
const beta = '~/.agents/skills/beta/SKILL.md';

test('detects concrete skill files read by native Codex shell calls', () => {
  const command = `cd /workspace && cat "${alpha}" && cat < "${beta}" && sed -n '1,12p' '/custom root/third/SKILL.md' | tail -n 5`;
  assert.deepEqual(extractCodexSkillReads('exec_command', command), [
    { command, skillNames: ['alpha', 'beta', 'third'], wrapped: false },
  ]);
  const repo = "sed -ne '1,7p' .agents/skills/local/SKILL.md";
  assert.deepEqual(extractCodexSkillReads('exec_command', repo), [
    { command: repo, skillNames: ['local'], wrapped: false },
  ]);
  for (const tool of ['exec', 'shell', 'shell_command']) {
    const legacy = `head -20 ${alpha}`;
    assert.deepEqual(extractCodexSkillReads(tool, legacy), [
      { command: legacy, skillNames: ['alpha'], wrapped: false },
    ]);
  }
});

test('disregards skill paths supplied as fixture data, write targets, and dynamic paths', () => {
  for (const command of [
    `printf '%s\\n' '${alpha}'`,
    `cat >/dev/null <<'SCRIPT'\ncat ${alpha}\nSCRIPT`,
    `python3 -c "open('${alpha}').read()"`,
    `sh -c "cat ${alpha}"`,
    `echo x # ; cat ${alpha}`,
    `cat > ${alpha}`,
    `cat ${alpha} > ${alpha}`,
    `cat /tmp/data < ${alpha}`,
    `cat 3< ${alpha}`,
    `cat < ${alpha} </tmp/data`,
    `less -P ${alpha}`,
    `sed -i '' -e 's/a/b/' ${alpha}`,
    `sed -n '${alpha}'`,
    `sed -f ${alpha} /tmp/data`,
    `head -n ${alpha}`,
    `cat /skills/*/SKILL.md "/skills/$dir/alpha/SKILL.md"`,
    `echo $(printf 'sample'; cat ${alpha})`,
  ]) {
    assert.deepEqual(extractCodexSkillReads('exec_command', command), [], command);
  }
  assert.deepEqual(extractCodexSkillReads('apply_patch', `cat ${alpha}`), []);
});

test('unwraps static exec commands without changing the shell text or collapsing separate calls', () => {
  const first = ` cat "${alpha}"\n`;
  const second = `sed -n '1,4p' ${beta}`;
  const command = [
    `const r = await tools.exec_command({cmd: ${JSON.stringify(first)}, max_output_tokens: 1000});`,
    'text(r.output);',
    'const results = await Promise.allSettled([',
    `  tools.exec_command({workdir: '/workspace', 'cmd': "${second}"}),`,
    `  tools.exec_command({cmd: ${JSON.stringify(first)}}),`,
    `  tools.exec_command({cmd: "echo ${alpha}"}),`,
    ']);',
    'text(results);',
    `text(await tools.exec_command({cmd:"cat ${beta}"}));`,
  ].join('\n');
  assert.deepEqual(extractCodexSkillReads('exec', command), [
    { command: first, skillNames: ['alpha'], wrapped: true },
    { command: second, skillNames: ['beta'], wrapped: true },
    { command: first, skillNames: ['alpha'], wrapped: true },
    { command: `cat ${beta}`, skillNames: ['beta'], wrapped: true },
  ]);
});

test('does not unwrap strings, comments, dormant code or dynamic exec arguments', () => {
  const call = `await tools.exec_command({cmd:"cat ${alpha}"})`;
  for (const command of [
    `text(${JSON.stringify(call)});`,
    `const fixture = \`\ncat ${alpha}\n\`; text(fixture);`,
    `/*\ncat ${alpha}\n*/\n// ${call}\ntext('fixture');`,
    `const fixture = () => { ${call.replace('await ', '')}; }; text(fixture);`,
    `if (false) ${call};`,
    `text('fixture');\nconst result = false && ${call};`,
    `await tools.exec_command({cmd: "cat ${alpha}" + suffix});`,
    `await tools.exec_command({cmd: \`cat ${alpha} \${suffix}\`});`,
    `await tools.exec_command({cmd: "cat ${alpha}", ...options});`,
  ]) {
    assert.deepEqual(extractCodexSkillReads('exec', command), [], command);
  }
});
