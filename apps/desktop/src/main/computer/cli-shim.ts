import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'

export interface ComputerCliShimResult {
  binDir: string
  cliPath: string
}

const CLI_SHIM_SCRIPT = `#!/usr/bin/env node
'use strict';

const http = require('node:http');
const https = require('node:https');

const HELP_TEXT = \`TBoat Computer Use CLI

Usage:
  tboat-computer <command> [args] [options]

Commands:
  capabilities
                                    Query helper capabilities
  permissions [--id accessibility|screenshots] [--prompt] [--skip-granted]
                                    Check macOS Accessibility & Screen Recording permissions
  list-apps                         List running desktop apps
  launch-app <app> [--activate]     Launch an app in the background
  list-windows <app>                List windows of a running app
  get-app-state <app> [--window-id <n>] [--window-index <n>] [--element-index <n>]
                      [--query <str>] [--max-elements <n>] [--tree-diff] [--no-screenshot]
                      [--screenshot-format png|jpeg] [--screenshot-scale <n>] [--screenshot-max-edge <n>]
                      [--restore-window] [--session <s>] [--worktree <w>]
                                    Inspect accessibility tree and optional window screenshot
  screenshot <app> [--window-id <n>] [--window-index <n>] [--format png|jpeg]
                   [--screenshot-scale <n>] [--screenshot-max-edge <n>] [--restore-window] [--include-base64]
                                    Capture window screenshot to disk
  wait <app> [--text <str> | --enabled <str> | --window-title <str>]
             [--timeout <ms>] [--window-id <n>] [--window-index <n>] [--max-elements <n>]
                                    Poll until condition holds
  click <app> [--element-index <n> | --x <n> --y <n>] [--click-count <n>] [--double]
              [--mouse-button left|right|middle] [--modifiers <chord>] [observe options]
                                    Click element or window-local coordinates
  perform-secondary-action <app> --element-index <n> --action <name> [observe options]
                                    Invoke advertised AX secondary action
  scroll <app> <up|down|left|right> [--element-index <n> | --x <n> --y <n>] [--pages <n>] [observe options]
                                    Scroll window or container
  drag <app> [--from-element-index <n> --to-element-index <n> | --from-x <n> --from-y <n> --to-x <n> --to-y <n>] [observe options]
                                    Drag between elements or coordinates
  type-text <app> <text> [--element-index <n>] [observe options]
                                    Insert or type text
  press-key <app> <key> [--allow-system-shortcut] [observe options]
                                    Press a single key
  hotkey <app> <chord> [--allow-system-shortcut] [observe options]
                                    Send modifier+key chord (e.g. Cmd+L)
  paste-text <app> <text> [observe options]
                                    Paste text via clipboard
  set-value <app> --element-index <n> --value <text> [observe options]
                                    Semantically set element value with verification
  call <tool> [--args '<json>'] [--caller <id>]
                                    Invoke any raw computer_* tool

Observe options:
  --window-id <n> | --window-index <n>, --no-screenshot, --full-tree, --tree-diff,
  --screenshot-format png|jpeg, --screenshot-scale <n>, --screenshot-max-edge <n>,
  --restore-window, --session <s>, --worktree <w>

Environment:
  TBOAT_COMPUTER_URL        Loopback base URL (e.g. http://127.0.0.1:xxxxx?session=...)
  TBOAT_COMPUTER_TOKEN      Bearer authentication token
  TBOAT_COMPUTER_SESSION_ID Optional TBoat session ID for freeze & diff-cache isolation
  TBOAT_COMPUTER_CALLER_ID  Optional caller namespace ID
\`;

const BOOLEAN_FLAGS = new Set([
  'help',
  'prompt',
  'skip-granted',
  'activate',
  'restore-window',
  'full-tree',
  'tree-diff',
  'no-screenshot',
  'include-base64',
  'double',
  'allow-system-shortcut'
]);

const VALUE_FLAGS = new Set([
  'app',
  'window-id',
  'window-index',
  'session',
  'worktree',
  'screenshot-format',
  'screenshot-scale',
  'screenshot-max-edge',
  'id',
  'root-element-index',
  'element-index',
  'query',
  'max-elements',
  'format',
  'text',
  'enabled',
  'window-title',
  'timeout-ms',
  'timeout',
  'x',
  'y',
  'click-count',
  'mouse-button',
  'button',
  'modifiers',
  'action',
  'direction',
  'pages',
  'from-element-index',
  'to-element-index',
  'from-x',
  'from-y',
  'to-x',
  'to-y',
  'key',
  'value',
  'tool',
  'args',
  'caller'
]);

function parseArgv(argv) {
  const positionals = [];
  const flags = Object.create(null);
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token === '-h' || token === '--help') {
      if (positionals.length === 0) {
        flags.help = true;
      } else {
        positionals.push(token);
      }
      continue;
    }
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      if (eqIdx !== -1) {
        const key = token.slice(2, eqIdx);
        const rawVal = token.slice(eqIdx + 1);
        if (BOOLEAN_FLAGS.has(key)) {
          if (rawVal === 'true' || rawVal === '1') {
            flags[key] = true;
          } else if (rawVal === 'false' || rawVal === '0') {
            flags[key] = false;
          } else {
            throw new Error('Option "--' + key + '" must be true or false (got "' + rawVal + '").');
          }
        } else if (VALUE_FLAGS.has(key)) {
          flags[key] = rawVal;
        } else {
          throw new Error('Unknown option "--' + key + '".');
        }
      } else {
        const key = token.slice(2);
        if (BOOLEAN_FLAGS.has(key)) {
          flags[key] = true;
        } else if (VALUE_FLAGS.has(key)) {
          if (i + 1 >= argv.length) {
            throw new Error('Option "--' + key + '" requires a value.');
          }
          flags[key] = argv[i + 1];
          i += 1;
        } else {
          throw new Error('Unknown option "--' + key + '".');
        }
      }
    } else {
      positionals.push(token);
    }
  }
  return { positionals, flags };
}

function asNum(val, label) {
  if (val === undefined) return undefined;
  if (typeof val !== 'string' || val.trim() === '') {
    throw new Error('Option "' + label + '" must be a finite number.');
  }
  const n = Number(val.trim());
  if (!Number.isFinite(n)) {
    throw new Error('Option "' + label + '" must be a finite number (got "' + val + '").');
  }
  return n;
}

function asStr(val, label) {
  if (val === undefined) return undefined;
  if (typeof val !== 'string' || val.trim() === '') {
    throw new Error('Option "' + label + '" must be a non-empty string.');
  }
  return val;
}

function asRawStr(val) {
  if (typeof val === 'string') return val;
  return undefined;
}

function extractObserveArgs(positionals, flags) {
  const app = asStr(flags.app, '--app') || positionals[0];
  if (!app) {
    throw new Error('Missing required <app> argument (bundleId, app name, or pid:N).');
  }
  const out = { app };
  const windowId = asNum(flags['window-id'], '--window-id');
  const windowIndex = asNum(flags['window-index'], '--window-index');
  if (windowId !== undefined) out.windowId = windowId;
  if (windowIndex !== undefined) out.windowIndex = windowIndex;
  const session = asStr(flags.session, '--session');
  if (session !== undefined) out.session = session;
  const worktree = asStr(flags.worktree, '--worktree');
  if (worktree !== undefined) out.worktree = worktree;
  if (flags['restore-window']) out.restoreWindow = true;
  if (flags['full-tree']) out.treeDiff = false;
  else if (flags['tree-diff']) out.treeDiff = true;
  if (flags['no-screenshot']) out.noScreenshot = true;
  const screenshotFormat = asStr(flags['screenshot-format'], '--screenshot-format');
  if (screenshotFormat !== undefined) out.screenshotFormat = screenshotFormat;
  const screenshotScale = asNum(flags['screenshot-scale'], '--screenshot-scale');
  if (screenshotScale !== undefined) out.screenshotScale = screenshotScale;
  const screenshotMaxEdge = asNum(flags['screenshot-max-edge'], '--screenshot-max-edge');
  if (screenshotMaxEdge !== undefined) out.screenshotMaxEdge = screenshotMaxEdge;
  return out;
}

function buildRequest(cmd, positionals, flags) {
  switch (cmd) {
    case 'capabilities':
      return { tool: 'computer_capabilities', args: {} };

    case 'permissions': {
      const id = asStr(flags.id, '--id');
      return {
        tool: 'computer_permissions',
        args: {
          ...(id !== undefined ? { id } : {}),
          ...(flags.prompt ? { prompt: true } : {}),
          ...(flags['skip-granted'] ? { skipGranted: true } : {})
        }
      };
    }

    case 'list-apps':
      return { tool: 'computer_list_apps', args: {} };

    case 'launch-app': {
      const app = asStr(flags.app, '--app') || positionals[0];
      if (!app) throw new Error('Usage: tboat-computer launch-app <app> [--activate]');
      return {
        tool: 'computer_launch_app',
        args: {
          app,
          ...(flags.activate ? { activate: true } : {})
        }
      };
    }

    case 'list-windows': {
      const app = asStr(flags.app, '--app') || positionals[0];
      if (!app) throw new Error('Usage: tboat-computer list-windows <app>');
      return { tool: 'computer_list_windows', args: { app } };
    }

    case 'get-app-state': {
      const args = extractObserveArgs(positionals, flags);
      const rootIdx =
        asNum(flags['root-element-index'], '--root-element-index') ??
        asNum(flags['element-index'], '--element-index');
      if (rootIdx !== undefined) args.rootElementIndex = rootIdx;
      const query = asStr(flags.query, '--query');
      if (query !== undefined) args.query = query;
      const maxElements = asNum(flags['max-elements'], '--max-elements');
      if (maxElements !== undefined) args.maxElements = maxElements;
      return { tool: 'computer_get_app_state', args };
    }

    case 'screenshot': {
      const app = asStr(flags.app, '--app') || positionals[0];
      if (!app) throw new Error('Usage: tboat-computer screenshot <app> [--window-id <n>] [--format png|jpeg]');
      const args = { app };
      const windowId = asNum(flags['window-id'], '--window-id');
      if (windowId !== undefined) args.windowId = windowId;
      const windowIndex = asNum(flags['window-index'], '--window-index');
      if (windowIndex !== undefined) args.windowIndex = windowIndex;
      if (flags['restore-window']) args.restoreWindow = true;
      const fmt =
        asStr(flags['screenshot-format'], '--screenshot-format') ||
        asStr(flags.format, '--format');
      if (fmt !== undefined) {
        args.format = fmt;
        args.screenshotFormat = fmt;
      }
      const screenshotScale = asNum(flags['screenshot-scale'], '--screenshot-scale');
      if (screenshotScale !== undefined) args.screenshotScale = screenshotScale;
      const screenshotMaxEdge = asNum(flags['screenshot-max-edge'], '--screenshot-max-edge');
      if (screenshotMaxEdge !== undefined) args.screenshotMaxEdge = screenshotMaxEdge;
      return { tool: 'computer_screenshot', args };
    }

    case 'wait': {
      const app = asStr(flags.app, '--app') || positionals[0];
      if (!app) throw new Error('Usage: tboat-computer wait <app> [--text <str> | --enabled <str> | --window-title <str>]');
      const args = { app };
      const windowId = asNum(flags['window-id'], '--window-id');
      if (windowId !== undefined) args.windowId = windowId;
      const windowIndex = asNum(flags['window-index'], '--window-index');
      if (windowIndex !== undefined) args.windowIndex = windowIndex;
      const session = asStr(flags.session, '--session');
      if (session !== undefined) args.session = session;
      const worktree = asStr(flags.worktree, '--worktree');
      if (worktree !== undefined) args.worktree = worktree;
      const text = asStr(flags.text, '--text');
      if (text !== undefined) args.text = text;
      const enabled = asStr(flags.enabled, '--enabled');
      if (enabled !== undefined) args.enabled = enabled;
      const windowTitle = asStr(flags['window-title'], '--window-title');
      if (windowTitle !== undefined) args.windowTitle = windowTitle;
      const timeoutMs =
        asNum(flags['timeout-ms'], '--timeout-ms') ?? asNum(flags.timeout, '--timeout');
      if (timeoutMs !== undefined) args.timeoutMs = timeoutMs;
      const maxElements = asNum(flags['max-elements'], '--max-elements');
      if (maxElements !== undefined) args.maxElements = maxElements;
      return { tool: 'computer_wait', args };
    }

    case 'click': {
      const args = extractObserveArgs(positionals, flags);
      const elemIdx = asNum(flags['element-index'], '--element-index');
      if (elemIdx !== undefined) args.elementIndex = elemIdx;
      const x = asNum(flags.x, '--x');
      if (x !== undefined) args.x = x;
      const y = asNum(flags.y, '--y');
      if (y !== undefined) args.y = y;
      const clickCount = asNum(flags['click-count'], '--click-count');
      if (clickCount !== undefined) args.clickCount = clickCount;
      else if (flags.double) args.clickCount = 2;
      const btn =
        asStr(flags['mouse-button'], '--mouse-button') || asStr(flags.button, '--button');
      if (btn !== undefined) args.mouseButton = btn;
      const modifiers = asStr(flags.modifiers, '--modifiers');
      if (modifiers !== undefined) args.modifiers = modifiers;
      return { tool: 'computer_click', args };
    }

    case 'perform-secondary-action':
    case 'secondary-action': {
      const args = extractObserveArgs(positionals, flags);
      const posOffset = flags.app !== undefined ? 0 : 1;
      const elemIdx =
        flags['element-index'] !== undefined
          ? asNum(flags['element-index'], '--element-index')
          : asNum(positionals[posOffset], '<element-index>');
      const action =
        flags.action !== undefined
          ? asStr(flags.action, '--action')
          : flags['element-index'] !== undefined
            ? positionals[posOffset]
            : positionals[posOffset + 1];
      if (elemIdx === undefined || !action) {
        throw new Error('Usage: tboat-computer perform-secondary-action <app> --element-index <n> --action <name>');
      }
      args.elementIndex = elemIdx;
      args.action = action;
      return { tool: 'computer_secondary_action', args };
    }

    case 'scroll': {
      const args = extractObserveArgs(positionals, flags);
      const posOffset = flags.app !== undefined ? 0 : 1;
      const direction = asStr(flags.direction, '--direction') || positionals[posOffset];
      if (!direction) {
        throw new Error('Usage: tboat-computer scroll <app> <up|down|left|right> [--pages <n>]');
      }
      args.direction = direction;
      const elemIdx = asNum(flags['element-index'], '--element-index');
      if (elemIdx !== undefined) args.elementIndex = elemIdx;
      const x = asNum(flags.x, '--x');
      if (x !== undefined) args.x = x;
      const y = asNum(flags.y, '--y');
      if (y !== undefined) args.y = y;
      const pages = asNum(flags.pages, '--pages');
      if (pages !== undefined) args.pages = pages;
      return { tool: 'computer_scroll', args };
    }

    case 'drag': {
      const args = extractObserveArgs(positionals, flags);
      const fromElementIndex = asNum(flags['from-element-index'], '--from-element-index');
      if (fromElementIndex !== undefined) args.fromElementIndex = fromElementIndex;
      const toElementIndex = asNum(flags['to-element-index'], '--to-element-index');
      if (toElementIndex !== undefined) args.toElementIndex = toElementIndex;
      const fromX = asNum(flags['from-x'], '--from-x');
      if (fromX !== undefined) args.fromX = fromX;
      const fromY = asNum(flags['from-y'], '--from-y');
      if (fromY !== undefined) args.fromY = fromY;
      const toX = asNum(flags['to-x'], '--to-x');
      if (toX !== undefined) args.toX = toX;
      const toY = asNum(flags['to-y'], '--to-y');
      if (toY !== undefined) args.toY = toY;
      return { tool: 'computer_drag', args };
    }

    case 'type-text': {
      const args = extractObserveArgs(positionals, flags);
      const posOffset = flags.app !== undefined ? 0 : 1;
      const text = asRawStr(flags.text) !== undefined ? flags.text : positionals[posOffset];
      if (text === undefined) {
        throw new Error('Usage: tboat-computer type-text <app> <text> [--element-index <n>]');
      }
      args.text = text;
      const elemIdx = asNum(flags['element-index'], '--element-index');
      if (elemIdx !== undefined) args.elementIndex = elemIdx;
      return { tool: 'computer_type_text', args };
    }

    case 'press-key': {
      const args = extractObserveArgs(positionals, flags);
      const posOffset = flags.app !== undefined ? 0 : 1;
      const key = asStr(flags.key, '--key') || positionals[posOffset];
      if (!key) throw new Error('Usage: tboat-computer press-key <app> <key>');
      args.key = key;
      if (flags['allow-system-shortcut']) args.allowSystemShortcut = true;
      return { tool: 'computer_press_key', args };
    }

    case 'hotkey': {
      const args = extractObserveArgs(positionals, flags);
      const posOffset = flags.app !== undefined ? 0 : 1;
      const key = asStr(flags.key, '--key') || positionals[posOffset];
      if (!key) throw new Error('Usage: tboat-computer hotkey <app> <chord>');
      args.key = key;
      if (flags['allow-system-shortcut']) args.allowSystemShortcut = true;
      return { tool: 'computer_hotkey', args };
    }

    case 'paste-text': {
      const args = extractObserveArgs(positionals, flags);
      const posOffset = flags.app !== undefined ? 0 : 1;
      const text = asRawStr(flags.text) !== undefined ? flags.text : positionals[posOffset];
      if (text === undefined) throw new Error('Usage: tboat-computer paste-text <app> <text>');
      args.text = text;
      return { tool: 'computer_paste_text', args };
    }

    case 'set-value': {
      const args = extractObserveArgs(positionals, flags);
      const posOffset = flags.app !== undefined ? 0 : 1;
      const hasFlagIdx = flags['element-index'] !== undefined;
      const elemIdx = hasFlagIdx
        ? asNum(flags['element-index'], '--element-index')
        : asNum(positionals[posOffset], '<element-index>');
      const value =
        asRawStr(flags.value) !== undefined
          ? flags.value
          : hasFlagIdx
            ? positionals[posOffset]
            : positionals[posOffset + 1];
      if (elemIdx === undefined || value === undefined) {
        throw new Error('Usage: tboat-computer set-value <app> --element-index <n> --value <text>');
      }
      args.elementIndex = elemIdx;
      args.value = value;
      return { tool: 'computer_set_value', args };
    }

    case 'call': {
      const tool = asStr(flags.tool, '--tool') || positionals[0];
      if (!tool) throw new Error('Usage: tboat-computer call <tool> [--args \\'<json>\\']');
      let args = {};
      if (flags.args !== undefined) {
        const parsedArgs = JSON.parse(flags.args);
        if (!parsedArgs || typeof parsedArgs !== 'object' || Array.isArray(parsedArgs)) {
          throw new Error('Option "--args" must be a JSON object.');
        }
        args = parsedArgs;
      }
      return { tool, args };
    }

    default:
      throw new Error('Unknown command "' + cmd + '". Run "tboat-computer --help" for usage.');
  }
}

function postJson(endpointUrl, token, bodyObj) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(endpointUrl);
    const transport = parsed.protocol === 'https:' ? https : http;
    const body = Buffer.from(JSON.stringify(bodyObj), 'utf8');
    const req = transport.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname + parsed.search,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': body.length,
          Authorization: 'Bearer ' + token
        }
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let parsedJson = null;
          try {
            parsedJson = JSON.parse(raw);
          } catch {
            parsedJson = { ok: false, error: raw || ('HTTP ' + res.statusCode) };
          }
          resolve({ statusCode: res.statusCode || 500, body: parsedJson });
        });
      }
    );
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

async function main() {
  const rawArgs = process.argv.slice(2);
  if (rawArgs.length === 0 || rawArgs[0] === '--help' || rawArgs[0] === '-h' || rawArgs[0] === 'help') {
    process.stdout.write(HELP_TEXT);
    process.exit(0);
  }

  const cmd = rawArgs[0];
  let parsedArgv;
  try {
    parsedArgv = parseArgv(rawArgs.slice(1));
  } catch (err) {
    process.stderr.write(
      JSON.stringify({
        ok: false,
        code: 'invalid_argument',
        error: err instanceof Error ? err.message : String(err)
      }) + '\\n'
    );
    process.exit(1);
  }
  const { positionals, flags } = parsedArgv;
  if (flags.help) {
    process.stdout.write(HELP_TEXT);
    process.exit(0);
  }

  const baseUrlRaw = (process.env.TBOAT_COMPUTER_URL || '').trim();
  const token = (process.env.TBOAT_COMPUTER_TOKEN || '').trim();
  if (!baseUrlRaw || !token) {
    process.stderr.write(
      JSON.stringify({
        ok: false,
        code: 'computer_env_missing',
        error: 'TBOAT_COMPUTER_URL and TBOAT_COMPUTER_TOKEN environment variables are required.'
      }) + '\\n'
    );
    process.exit(1);
  }

  let endpointUrl;
  let sessionId = '';
  try {
    const endpoint = new URL(baseUrlRaw);
    endpoint.pathname = '/api/computer/call';
    const urlSessionId = (endpoint.searchParams.get('session') || '').trim();
    const envSessionId = (process.env.TBOAT_COMPUTER_SESSION_ID || '').trim();
    sessionId = urlSessionId || envSessionId || '';
    if (sessionId && !endpoint.searchParams.has('session')) {
      endpoint.searchParams.set('session', sessionId);
    }
    endpointUrl = endpoint.toString();
  } catch (err) {
    process.stderr.write(
      JSON.stringify({
        ok: false,
        code: 'invalid_argument',
        error: 'Invalid TBOAT_COMPUTER_URL: ' + (err instanceof Error ? err.message : String(err))
      }) + '\\n'
    );
    process.exit(1);
  }

  let reqSpec;
  let callerId;
  try {
    reqSpec = buildRequest(cmd, positionals, flags);
    callerId =
      asStr(flags.caller, '--caller') ||
      (process.env.TBOAT_COMPUTER_CALLER_ID || '').trim() ||
      (sessionId ? 'cli-session-' + sessionId : 'cli-' + process.ppid);
  } catch (err) {
    process.stderr.write(
      JSON.stringify({
        ok: false,
        code: 'invalid_argument',
        error: err instanceof Error ? err.message : String(err)
      }) + '\\n'
    );
    process.exit(1);
  }

  try {
    const requestPayload = {
      tool: reqSpec.tool,
      args: reqSpec.args,
      callerId
    };
    if (sessionId) {
      requestPayload.sessionId = sessionId;
    }
    const response = await postJson(endpointUrl, token, requestPayload);
    const out = response.body;
    if (!flags['include-base64'] && out && out.ok && out.result && typeof out.result === 'object') {
      if (reqSpec.tool === 'computer_screenshot' && 'base64' in out.result) {
        const trimmed = Object.assign({}, out.result);
        trimmed.base64 = '<omitted; pass --include-base64 to include>';
        out.result = trimmed;
      } else if (
        out.result.screenshot &&
        typeof out.result.screenshot === 'object' &&
        ('base64' in out.result.screenshot || 'data' in out.result.screenshot)
      ) {
        const trimmedShot = Object.assign({}, out.result.screenshot);
        delete trimmedShot.base64;
        delete trimmedShot.data;
        trimmedShot.dataOmitted = true;
        out.result = Object.assign({}, out.result, { screenshot: trimmedShot });
      }
    }
    process.stdout.write(JSON.stringify(out, null, 2) + '\\n');
    process.exit(response.statusCode >= 200 && response.statusCode < 300 && out && out.ok ? 0 : 1);
  } catch (err) {
    process.stderr.write(
      JSON.stringify({
        ok: false,
        code: 'computer_connection_error',
        error: err instanceof Error ? err.message : String(err)
      }) + '\\n'
    );
    process.exit(1);
  }
}

void main();
`

const WINDOWS_CMD_WRAPPER = `@echo off\r\nnode "%~dp0tboat-computer" %*\r\n`

export async function ensureComputerCliShim(userDataPath: string): Promise<ComputerCliShimResult> {
  const binDir = path.join(userDataPath, 'bin')
  const cliPath = path.join(binDir, 'tboat-computer')
  await mkdir(binDir, { recursive: true })

  let existing: string | null = null
  try {
    existing = await readFile(cliPath, 'utf8')
  } catch {
    existing = null
  }

  if (existing !== CLI_SHIM_SCRIPT) {
    await writeFile(cliPath, CLI_SHIM_SCRIPT, { encoding: 'utf8', mode: 0o755 })
  }

  if (process.platform !== 'win32') {
    await chmod(cliPath, 0o755)
  } else {
    const cmdPath = path.join(binDir, 'tboat-computer.cmd')
    let existingCmd: string | null = null
    try {
      existingCmd = await readFile(cmdPath, 'utf8')
    } catch {
      existingCmd = null
    }
    if (existingCmd !== WINDOWS_CMD_WRAPPER) {
      await writeFile(cmdPath, WINDOWS_CMD_WRAPPER, 'utf8')
    }
  }

  return { binDir, cliPath }
}
