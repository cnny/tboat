import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'

export interface BrowserCliShimResult {
  binDir: string
  cliPath: string
}

const CLI_SHIM_SCRIPT = `#!/usr/bin/env node
'use strict';

const http = require('node:http');
const https = require('node:https');

const HELP_TEXT = \`TBoat Browser CLI

Usage:
  tboat-browser <command> [args] [options]

Commands:
  tabs                              List open browser tabs
  open <url> [--new-tab] [--no-activate]
                                    Open URL without changing panel visibility
  goto <url> [--tab <id>]           Navigate tab to URL
  back [--tab <id>]                 Navigate back
  forward [--tab <id>]              Navigate forward
  reload [--tab <id>] [--ignore-cache]
                                    Reload current page
  snapshot [--tab <id>] [--selector <css>] [--interactive] [--compact] [--delta] [--urls] [--max-length <n>]
                                    Capture ARIA/DOM snapshot with @eN refs
  screenshot [--tab <id>] [--format png|jpeg] [--quality <n>] [--include-base64]
                                    Capture screenshot and save to disk
  click [<ref>] [--ref <@eN>] [--selector <css>] [--x <n> --y <n>] [--double] [--button left|middle|right] [--expect-url <url>] [--tab <id>]
                                    Click element or coordinates
  fill [<ref>] [<value>] [--ref <@eN>] [--selector <css>] [--value <text>] [--no-clear] [--submit] [--expect-url <url>] [--tab <id>]
                                    Fill input/textarea/contenteditable
  type <text> [--ref <@eN>] [--selector <css>] [--delay <ms>] [--submit] [--expect-url <url>] [--tab <id>]
                                    Type text into focused or targeted element
  press <key> [--modifiers shift,meta] [--ref <@eN>] [--selector <css>] [--tab <id>]
                                    Press keyboard key
  select [<ref>] [--ref <@eN>] [--selector <css>] [--value <v>] [--label <l>] [--index <n>] [--tab <id>]
                                    Select option in <select>
  hover [<ref>] [--ref <@eN>] [--selector <css>] [--x <n> --y <n>] [--tab <id>]
                                    Hover pointer over element or coordinates
  scroll [up|down|left|right|top|bottom] [--amount <px>] [--x <n>] [--y <n>] [--ref <@eN>] [--selector <css>] [--tab <id>]
                                    Scroll viewport or container
  wait [--text <str>] [--selector <css>] [--url <str>] [--load-state loading|interactive|complete] [--timeout <ms>] [--tab <id>]
                                    Wait for condition
  eval <expression> [--no-await] [--tab <id>]
                                    Evaluate JavaScript in page context
  text [--ref <@eN>] [--selector <css>] [--max-length <n>] [--tab <id>]
                                    Extract visible text
  console [--limit <n>] [--level log|info|warn|error|debug] [--clear] [--tab <id>]
                                    Read captured console messages
  network [--limit <n>] [--status <code>] [--failed] [--url <substr>] [--clear] [--tab <id>]
                                    Read captured network requests
  call <tool> [--args '<json>'] [--caller <id>]
                                    Invoke any raw browser_* tool

Environment:
  TBOAT_BROWSER_URL      Loopback base URL (e.g. http://127.0.0.1:xxxxx)
  TBOAT_BROWSER_TOKEN    Bearer authentication token
  TBOAT_BROWSER_CALLER_ID Optional caller affinity ID
\`;

function parseArgv(argv) {
  const positionals = [];
  const flags = Object.create(null);
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      if (eqIdx !== -1) {
        const key = token.slice(2, eqIdx);
        flags[key] = token.slice(eqIdx + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else if (token === '-h') {
      flags.help = true;
    } else {
      positionals.push(token);
    }
  }
  return { positionals, flags };
}

function asNum(val) {
  if (val === undefined || val === true || val === false) return undefined;
  const n = Number(val);
  return Number.isFinite(n) ? n : undefined;
}

function asStr(val) {
  if (typeof val === 'string' && val.length > 0) return val;
  return undefined;
}

function buildRequest(cmd, positionals, flags) {
  const tabId = asStr(flags.tab);
  const commonTarget = () => {
    const out = {};
    if (tabId) out.tabId = tabId;
    const ref = asStr(flags.ref);
    const selector = asStr(flags.selector);
    if (ref) out.ref = ref;
    if (selector) out.selector = selector;
    return out;
  };

  switch (cmd) {
    case 'tabs':
      return { tool: 'browser_tabs', args: {} };

    case 'open': {
      const url = positionals[0] || asStr(flags.url);
      if (!url) throw new Error('Usage: tboat-browser open <url> [--new-tab] [--no-activate]');
      return {
        tool: 'browser_open_url',
        args: {
          url,
          ...(flags['new-tab'] ? { newTab: true } : {}),
          ...(flags['no-activate'] ? { activate: false } : {})
        }
      };
    }

    case 'goto':
    case 'navigate': {
      const url = positionals[0] || asStr(flags.url);
      if (!url) throw new Error('Usage: tboat-browser goto <url> [--tab <id>]');
      return {
        tool: 'browser_navigate',
        args: { url, ...(tabId ? { tabId } : {}) }
      };
    }

    case 'back':
      return { tool: 'browser_back', args: tabId ? { tabId } : {} };

    case 'forward':
      return { tool: 'browser_forward', args: tabId ? { tabId } : {} };

    case 'reload':
      return {
        tool: 'browser_reload',
        args: {
          ...(tabId ? { tabId } : {}),
          ...(flags['ignore-cache'] ? { ignoreCache: true } : {})
        }
      };

    case 'snapshot':
      return {
        tool: 'browser_snapshot',
        args: {
          ...(tabId ? { tabId } : {}),
          ...(asStr(flags.selector) ? { selector: asStr(flags.selector) } : {}),
          ...(flags.interactive ? { interactiveOnly: true } : {}),
          ...(flags['no-compact'] ? { compact: false } : flags.compact ? { compact: true } : {}),
          ...(flags.delta ? { delta: true } : {}),
          ...(flags.urls ? { includeUrls: true } : {}),
          ...(asNum(flags['max-length']) !== undefined ? { maxLength: asNum(flags['max-length']) } : {})
        }
      };

    case 'screenshot':
      return {
        tool: 'browser_screenshot',
        args: {
          ...(tabId ? { tabId } : {}),
          ...(asStr(flags.format) ? { format: asStr(flags.format) } : {}),
          ...(asNum(flags.quality) !== undefined ? { quality: asNum(flags.quality) } : {})
        }
      };

    case 'click': {
      const args = commonTarget();
      if (!args.ref && !args.selector && positionals[0]) {
        if (positionals[0].startsWith('@e') || /^e\\d+$/.test(positionals[0])) {
          args.ref = positionals[0];
        } else {
          args.selector = positionals[0];
        }
      }
      if (asNum(flags.x) !== undefined) args.x = asNum(flags.x);
      if (asNum(flags.y) !== undefined) args.y = asNum(flags.y);
      if (flags.double) args.doubleClick = true;
      if (asStr(flags.button)) args.button = asStr(flags.button);
      if (asStr(flags['expect-url'])) args.expectUrl = asStr(flags['expect-url']);
      return { tool: 'browser_click', args };
    }

    case 'fill': {
      const args = commonTarget();
      let value = typeof flags.value === 'string' ? flags.value : undefined;
      if (positionals.length >= 2 && !args.ref && !args.selector) {
        if (positionals[0].startsWith('@e') || /^e\\d+$/.test(positionals[0])) {
          args.ref = positionals[0];
        } else {
          args.selector = positionals[0];
        }
        if (value === undefined) value = positionals[1];
      } else if (positionals.length === 1 && value === undefined) {
        value = positionals[0];
      }
      if (value === undefined) {
        throw new Error('Usage: tboat-browser fill <ref|selector> <value> (or --ref/--selector --value <text>)');
      }
      args.value = value;
      if (flags['no-clear']) args.clear = false;
      if (flags.submit) args.submit = true;
      if (asStr(flags['expect-url'])) args.expectUrl = asStr(flags['expect-url']);
      return { tool: 'browser_fill', args };
    }

    case 'type': {
      const text = typeof flags.text === 'string' ? flags.text : positionals[0];
      if (text === undefined) throw new Error('Usage: tboat-browser type <text> [--ref <@eN>] [--selector <css>]');
      const args = commonTarget();
      args.text = text;
      if (asNum(flags.delay) !== undefined) args.delayMs = asNum(flags.delay);
      if (flags.submit) args.submit = true;
      if (asStr(flags['expect-url'])) args.expectUrl = asStr(flags['expect-url']);
      return { tool: 'browser_type', args };
    }

    case 'press': {
      const key = positionals[0] || asStr(flags.key);
      if (!key) throw new Error('Usage: tboat-browser press <key> [--modifiers shift,meta]');
      const args = commonTarget();
      args.key = key;
      if (asStr(flags.modifiers)) {
        args.modifiers = asStr(flags.modifiers).split(',').map((s) => s.trim()).filter(Boolean);
      }
      return { tool: 'browser_press', args };
    }

    case 'select': {
      const args = commonTarget();
      if (!args.ref && !args.selector && positionals[0]) {
        if (positionals[0].startsWith('@e') || /^e\\d+$/.test(positionals[0])) {
          args.ref = positionals[0];
        } else {
          args.selector = positionals[0];
        }
      }
      if (typeof flags.value === 'string') args.value = flags.value;
      if (typeof flags.label === 'string') args.label = flags.label;
      if (asNum(flags.index) !== undefined) args.index = asNum(flags.index);
      return { tool: 'browser_select', args };
    }

    case 'hover': {
      const args = commonTarget();
      if (!args.ref && !args.selector && positionals[0]) {
        if (positionals[0].startsWith('@e') || /^e\\d+$/.test(positionals[0])) {
          args.ref = positionals[0];
        } else {
          args.selector = positionals[0];
        }
      }
      if (asNum(flags.x) !== undefined) args.x = asNum(flags.x);
      if (asNum(flags.y) !== undefined) args.y = asNum(flags.y);
      return { tool: 'browser_hover', args };
    }

    case 'scroll': {
      const args = commonTarget();
      const dir = asStr(flags.direction) || positionals[0];
      if (dir) args.direction = dir;
      if (asNum(flags.amount) !== undefined) args.amount = asNum(flags.amount);
      if (asNum(flags.x) !== undefined) args.x = asNum(flags.x);
      if (asNum(flags.y) !== undefined) args.y = asNum(flags.y);
      return { tool: 'browser_scroll', args };
    }

    case 'wait':
      return {
        tool: 'browser_wait',
        args: {
          ...(tabId ? { tabId } : {}),
          ...(asStr(flags.text) ? { text: asStr(flags.text) } : {}),
          ...(asStr(flags.selector) ? { selector: asStr(flags.selector) } : {}),
          ...(asStr(flags.url) ? { url: asStr(flags.url) } : {}),
          ...(asStr(flags['load-state']) ? { loadState: asStr(flags['load-state']) } : {}),
          ...(asNum(flags.timeout) !== undefined ? { timeoutMs: asNum(flags.timeout) } : {})
        }
      };

    case 'eval': {
      const expression = positionals.join(' ') || asStr(flags.expression);
      if (!expression) throw new Error('Usage: tboat-browser eval <expression> [--tab <id>]');
      return {
        tool: 'browser_eval',
        args: {
          ...(tabId ? { tabId } : {}),
          expression,
          ...(flags['no-await'] ? { awaitPromise: false } : {})
        }
      };
    }

    case 'text': {
      const args = commonTarget();
      if (asNum(flags['max-length']) !== undefined) args.maxLength = asNum(flags['max-length']);
      return { tool: 'browser_get_text', args };
    }

    case 'console':
      return {
        tool: 'browser_console',
        args: {
          ...(tabId ? { tabId } : {}),
          ...(asNum(flags.limit) !== undefined ? { limit: asNum(flags.limit) } : {}),
          ...(asStr(flags.level) ? { level: asStr(flags.level) } : {}),
          ...(flags.clear ? { clear: true } : {})
        }
      };

    case 'network':
      return {
        tool: 'browser_network',
        args: {
          ...(tabId ? { tabId } : {}),
          ...(asNum(flags.limit) !== undefined ? { limit: asNum(flags.limit) } : {}),
          ...(asNum(flags.status) !== undefined ? { status: asNum(flags.status) } : {}),
          ...(flags.failed ? { failedOnly: true } : {}),
          ...(asStr(flags.url) ? { urlIncludes: asStr(flags.url) } : {}),
          ...(flags.clear ? { clear: true } : {})
        }
      };

    case 'call': {
      const tool = positionals[0] || asStr(flags.tool);
      if (!tool) throw new Error('Usage: tboat-browser call <tool> [--args \\'<json>\\']');
      let args = {};
      if (typeof flags.args === 'string') {
        args = JSON.parse(flags.args);
      }
      return { tool, args };
    }

    default:
      throw new Error('Unknown command "' + cmd + '". Run "tboat-browser --help" for usage.');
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
  const { positionals, flags } = parseArgv(rawArgs.slice(1));
  if (flags.help) {
    process.stdout.write(HELP_TEXT);
    process.exit(0);
  }

  const baseUrl = (process.env.TBOAT_BROWSER_URL || '').trim().replace(/\\/+$/, '');
  const token = (process.env.TBOAT_BROWSER_TOKEN || '').trim();
  if (!baseUrl || !token) {
    process.stderr.write(
      JSON.stringify({
        ok: false,
        code: 'browser_env_missing',
        error: 'TBOAT_BROWSER_URL and TBOAT_BROWSER_TOKEN environment variables are required.'
      }) + '\\n'
    );
    process.exit(1);
  }

  let reqSpec;
  try {
    reqSpec = buildRequest(cmd, positionals, flags);
  } catch (err) {
    process.stderr.write(
      JSON.stringify({
        ok: false,
        code: 'browser_invalid_args',
        error: err instanceof Error ? err.message : String(err)
      }) + '\\n'
    );
    process.exit(1);
  }

  const callerId = asStr(flags.caller) || (process.env.TBOAT_BROWSER_CALLER_ID || '').trim() || ('cli-' + process.ppid);

  try {
    const response = await postJson(baseUrl + '/api/browser/call', token, {
      tool: reqSpec.tool,
      args: reqSpec.args,
      callerId
    });
    const out = response.body;
    if (
      reqSpec.tool === 'browser_screenshot' &&
      !flags['include-base64'] &&
      out &&
      out.ok &&
      out.result &&
      typeof out.result === 'object' &&
      'base64' in out.result
    ) {
      const trimmed = Object.assign({}, out.result);
      trimmed.base64 = '<omitted; pass --include-base64 to include>';
      out.result = trimmed;
    }
    process.stdout.write(JSON.stringify(out, null, 2) + '\\n');
    process.exit(response.statusCode >= 200 && response.statusCode < 300 && out && out.ok ? 0 : 1);
  } catch (err) {
    process.stderr.write(
      JSON.stringify({
        ok: false,
        code: 'browser_connection_error',
        error: err instanceof Error ? err.message : String(err)
      }) + '\\n'
    );
    process.exit(1);
  }
}

void main();
`

const WINDOWS_CMD_WRAPPER = `@echo off\r\nnode "%~dp0tboat-browser" %*\r\n`

export async function ensureBrowserCliShim(userDataPath: string): Promise<BrowserCliShimResult> {
  const binDir = path.join(userDataPath, 'bin')
  const cliPath = path.join(binDir, 'tboat-browser')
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
    const cmdPath = path.join(binDir, 'tboat-browser.cmd')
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
