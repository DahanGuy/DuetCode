import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const EVENTS = ['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'UserPromptSubmit', 'UserPromptExpansion', 'Stop', 'StopFailure', 'Interrupt', 'SessionStart', 'SessionEnd', 'PreCompact', 'PermissionRequest', 'PermissionDenied', 'SubagentStart', 'SubagentStop'];
export const LOOP_EVENTS = ['UserPromptSubmit', 'UserPromptExpansion', 'Stop', 'StopFailure', 'Interrupt', 'PreCompact'];

/** A throwaway project, config folder and API. Nothing touches the real ~/.claude. */
export async function sandbox({ reply = () => 'ok', hooks = {} } = {}) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'duetcode-')));
  const project = join(root, 'project');
  const hookLog = join(root, 'hooks.log');
  const file = (path, content) => { mkdirSync(join(root, path, '..'), { recursive: true }); writeFileSync(join(root, path), content); };

  for (const key of Object.keys(process.env)) if (/^(CLAUDE|ANTHROPIC)/.test(key)) delete process.env[key];
  const seen = [];
  const api = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    seen.push({ url: req.url, headers: req.headers, body });
    if (req.url.includes('count_tokens')) return res.writeHead(200, { 'content-type': 'application/json' }).end('{"input_tokens":1}');
    const text = reply(body);
    const message = { id: 'msg_x', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
    if (!body.stream) return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(message));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    send('message_start', { message: { ...message, content: [], stop_reason: null } });
    send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    send('content_block_delta', { index: 0, delta: { type: 'text_delta', text } });
    send('content_block_stop', { index: 0 });
    send('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } });
    send('message_stop', {});
    res.end();
  });
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));

  Object.assign(process.env, {
    CLAUDE_CONFIG_DIR: join(root, 'config'), DUETCODE_HOME: join(root, 'duetcode'), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    ANTHROPIC_API_KEY: 'sk-ant-test', ANTHROPIC_BASE_URL: `http://127.0.0.1:${api.address().port}`,
  });
  file('config/.claude.json', JSON.stringify({
    hasCompletedOnboarding: true,
    projects: { [project.replaceAll('\\', '/')]: { hasTrustDialogAccepted: true, mcpServers: { echo: { type: 'stdio', command: process.execPath, args: [fileURLToPath(new URL('echo-mcp.mjs', import.meta.url))] } } } },
  }));
  file('project/CLAUDE.md', 'The secret word is PINEAPPLE.\n');
  file('project/.claude/settings.json', JSON.stringify({
    permissions: { deny: ['Bash(rm *)'], allow: ['Bash(echo *)'] },
    hooks: { ...Object.fromEntries(EVENTS.map((event) => [event, [{ hooks: [{ type: 'command', command: `echo ${event} >> '${hookLog}'${event === 'UserPromptSubmit' ? `; cat >> '${hookLog}.prompts'` : ''}` }] }]])), ...hooks },
  }));
  file('project/.claude/skills/greet/SKILL.md', '---\nname: greet\ndescription: Greets someone\nargument-hint: <name>\n---\nSay hello to $ARGUMENTS politely.\n');
  file('project/.claude/skills/forked/SKILL.md', '---\nname: forked\ndescription: Runs in a subagent\ncontext: fork\n---\nDo things.\n');
  file('project/.claude/agents/reviewer.md', '---\nname: reviewer\ndescription: Reviews code\ntools: Bash, Read\nskills: greet\nmodel: haiku\n---\nREVIEWER-RULES: be strict.\n');
  file('project/.claude/agents/worker.md', '---\nname: worker\ndescription: Does work\n---\nWORKER-RULES\n');
  file('project/.claude/commands/example.md', '---\ndescription: Example command\nargument-hint: <thing>\ndisable-model-invocation: true\n---\nExample ran with: $ARGUMENTS. Shell: !`echo hi`\n');

  return {
    root, project, seen, file,
    hooks: () => { try { return readFileSync(hookLog, 'utf8').trim().split('\n'); } catch { return []; } },
    /** What UserPromptSubmit hooks were given. Should stay empty. */
    prompts: () => { try { return readFileSync(`${hookLog}.prompts`, 'utf8'); } catch { return ''; } },
    cleanup: () => {
      api.close();
      api.closeAllConnections();
      try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch (error) { if (process.platform !== 'win32') throw error; } // Windows keeps folders of running commands locked
    },
  };
}

export const textOf = (result) => (result.content ?? []).map((block) => block.text ?? '').join('\n');
