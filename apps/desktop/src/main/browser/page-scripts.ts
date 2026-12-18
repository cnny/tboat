export interface PageSnapshotScriptOptions {
  gen: number
  selector?: string
  interactiveOnly?: boolean
  compact?: boolean
  maxLength?: number
  includeUrls?: boolean
}

export interface PageViewportInfo {
  width: number
  height: number
  scrollX: number
  scrollY: number
}

export type PageSnapshotScriptResult =
  | {
      ok: true
      gen: number
      url: string
      title: string
      viewport: PageViewportInfo
      text: string
      lines: string[]
      refCount: number
      clickableFallbackCount: number
      truncated: boolean
    }
  | {
      ok: false
      code: string
      message: string
    }

export interface SnapshotDeltaResult {
  unchanged: boolean
  summary: string
  lines: string[]
  changedHunks: number
}

export interface PageRect {
  x: number
  y: number
  width: number
  height: number
}

export interface PageTargetArgs {
  gen: number
  ref?: string
  selector?: string
}

export type PageResolveResult =
  | {
      ok: true
      x: number
      y: number
      rect: PageRect
      tagName: string
      role: string | null
      text: string
      ref?: string
      selector?: string
      isEditable: boolean
    }
  | {
      ok: false
      code: 'browser_stale_ref' | 'browser_element_not_interactable' | 'browser_element_not_found' | 'browser_invalid_args'
      message: string
    }

export type PageFillResult =
  | {
      ok: true
      x: number
      y: number
      rect: PageRect
      tagName: string
      submitted: boolean
    }
  | {
      ok: false
      code: string
      message: string
    }

export type PageSelectResult =
  | {
      ok: true
      value: string
      label: string
      rect: PageRect
    }
  | {
      ok: false
      code: string
      message: string
    }

export type PageTextResult =
  | {
      ok: true
      text: string
      length: number
      truncated: boolean
    }
  | {
      ok: false
      code: string
      message: string
    }

export type PageScrollResult =
  | {
      ok: true
      scrollX: number
      scrollY: number
      scrollWidth: number
      scrollHeight: number
      viewportWidth: number
      viewportHeight: number
    }
  | {
      ok: false
      code: string
      message: string
    }

export interface PageWaitCheckOptions {
  text?: string
  selector?: string
  url?: string
  loadState?: 'loading' | 'interactive' | 'complete'
}

export interface PageWaitCheckResult {
  matched: boolean
  readyState: string
  url: string
  title: string
}

export type PageGrabResult =
  | { cancelled: true }
  | {
      cancelled: false
      selector: string
      tagName: string
      role: string | null
      text: string | null
      htmlSnippet: string | null
      rect: PageRect
    }

export interface AiCursorAnimationOptions {
  x: number
  y: number
  rect?: PageRect | null
  mode?: 'click' | 'hover' | 'fill' | 'select'
  label?: string
}

export interface PageEvalScriptResult {
  ok: true
  value: unknown
  type: string
}

export interface PageEvalScriptError {
  ok: false
  message: string
}

/**
 * Pure Orca-style line diff for DOM snapshots.
 * Returns `unchanged` when identical, or compact 1-indexed change hunks.
 */
export function computeSnapshotDelta(
  prevLines: string[],
  nextLines: string[]
): SnapshotDeltaResult {
  if (
    prevLines.length === nextLines.length &&
    prevLines.every((line, idx) => line === nextLines[idx])
  ) {
    return {
      unchanged: true,
      summary: 'unchanged',
      lines: ['unchanged'],
      changedHunks: 0
    }
  }

  // Trim identical prefix and suffix first to reduce work and keep diffs tight.
  let prefix = 0
  const minLen = Math.min(prevLines.length, nextLines.length)
  while (prefix < minLen && prevLines[prefix] === nextLines[prefix]) {
    prefix += 1
  }

  let prevEnd = prevLines.length - 1
  let nextEnd = nextLines.length - 1
  while (prevEnd >= prefix && nextEnd >= prefix && prevLines[prevEnd] === nextLines[nextEnd]) {
    prevEnd -= 1
    nextEnd -= 1
  }

  const midPrev = prevLines.slice(prefix, prevEnd + 1)
  const midNext = nextLines.slice(prefix, nextEnd + 1)

  interface Hunk {
    prevStart: number // 0-based index in prevLines
    prevCount: number
    nextSlice: string[]
  }

  const hunks: Hunk[] = []

  const MAX_LCS_CELLS = 200_000
  if (midPrev.length === 0 || midNext.length === 0) {
    hunks.push({
      prevStart: prefix,
      prevCount: midPrev.length,
      nextSlice: midNext
    })
  } else if (midPrev.length * midNext.length <= MAX_LCS_CELLS) {
    const m = midPrev.length
    const n = midNext.length
    const stride = n + 1
    const dp = new Uint32Array((m + 1) * (n + 1))

    for (let i = m - 1; i >= 0; i -= 1) {
      const rowOffset = i * stride
      const nextRowOffset = (i + 1) * stride
      const prevLine = midPrev[i]
      for (let j = n - 1; j >= 0; j -= 1) {
        if (prevLine === midNext[j]) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1] + 1
        } else {
          const down = dp[nextRowOffset + j]
          const right = dp[rowOffset + j + 1]
          dp[rowOffset + j] = down >= right ? down : right
        }
      }
    }

    // Reconstruct edits and coalesce contiguous changes into hunks.
    let i = 0
    let j = 0
    let activeHunk: Hunk | null = null

    const flushHunk = () => {
      if (activeHunk) {
        hunks.push(activeHunk)
        activeHunk = null
      }
    }

    while (i < m || j < n) {
      if (i < m && j < n && midPrev[i] === midNext[j]) {
        flushHunk()
        i += 1
        j += 1
      } else if (
        i < m &&
        (j === n || dp[(i + 1) * stride + j] >= dp[i * stride + j + 1])
      ) {
        if (!activeHunk) {
          activeHunk = { prevStart: prefix + i, prevCount: 0, nextSlice: [] }
        }
        activeHunk.prevCount += 1
        i += 1
      } else {
        if (!activeHunk) {
          activeHunk = { prevStart: prefix + i, prevCount: 0, nextSlice: [] }
        }
        activeHunk.nextSlice.push(midNext[j])
        j += 1
      }
    }
    flushHunk()
  } else {
    // Fallback for very large diffs: emit single trimmed hunk.
    hunks.push({
      prevStart: prefix,
      prevCount: midPrev.length,
      nextSlice: midNext
    })
  }

  const outLines: string[] = []
  for (const hunk of hunks) {
    const startLine = hunk.prevStart + 1
    const endLine = hunk.prevStart + hunk.prevCount
    if (hunk.prevCount === 0 && hunk.nextSlice.length > 0) {
      outLines.push(`insert after line ${hunk.prevStart}:`)
      for (const line of hunk.nextSlice) {
        outLines.push(`  + ${line}`)
      }
    } else if (hunk.prevCount > 0 && hunk.nextSlice.length === 0) {
      const range = startLine === endLine ? `line ${startLine}` : `lines ${startLine}-${endLine}`
      outLines.push(`remove ${range}`)
    } else {
      const range = startLine === endLine ? `line ${startLine}` : `lines ${startLine}-${endLine}`
      outLines.push(`replace ${range} with:`)
      for (const line of hunk.nextSlice) {
        outLines.push(`  ${line}`)
      }
    }
  }

  return {
    unchanged: false,
    summary: outLines.join('\n'),
    lines: outLines,
    changedHunks: hunks.length
  }
}

/**
 * Shared DOM helper snippet embedded inside injected page scripts.
 * Pure ES2020, zero external dependencies, SVG & Shadow DOM safe.
 */
const SHARED_DOM_HELPERS = `
  const TBOAT_OVERLAY_IDS = new Set([
    '__tboat-browser-ai-overlay',
    '__tboat-browser-grab-overlay'
  ]);

  const cssEscapeSafe = (value) => {
    const str = String(value);
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
      return CSS.escape(str);
    }
    return str.replace(/([^a-zA-Z0-9_-])/g, '\\\\$1');
  };

  const normalizeText = (value, maxLen = 120) => {
    if (!value) return '';
    const collapsed = String(value).replace(/\\s+/g, ' ').trim();
    if (collapsed.length <= maxLen) return collapsed;
    return collapsed.slice(0, Math.max(0, maxLen - 1)) + '…';
  };

  const getTagName = (el) => String(el && el.tagName ? el.tagName : '').toLowerCase();

  const isOverlayNode = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (el.id && TBOAT_OVERLAY_IDS.has(el.id)) return true;
    return false;
  };

  const isElementVisible = (el) => {
    if (!el || !el.isConnected) return false;
    if (isOverlayNode(el)) return false;
    if (el.getAttribute && el.getAttribute('aria-hidden') === 'true') return false;
    let style;
    try {
      style = window.getComputedStyle(el);
    } catch {
      return false;
    }
    if (!style) return false;
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') {
      return false;
    }
    const opacity = parseFloat(style.opacity || '1');
    if (Number.isFinite(opacity) && opacity <= 0) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 && rect.height <= 0) return false;
    return true;
  };

  const isElementInteractable = (el) => {
    if (!isElementVisible(el)) return false;
    if (el.disabled === true) return false;
    if (el.getAttribute && el.getAttribute('aria-disabled') === 'true') return false;
    try {
      const style = window.getComputedStyle(el);
      if (style && style.pointerEvents === 'none') return false;
    } catch {
      // ignore
    }
    const rect = el.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return false;
    return true;
  };

  const computeImplicitRole = (el) => {
    const explicit = el.getAttribute && el.getAttribute('role');
    if (explicit && explicit.trim()) {
      return explicit.trim().split(/\\s+/)[0].toLowerCase();
    }
    const tag = getTagName(el);
    switch (tag) {
      case 'a':
        return el.hasAttribute('href') ? 'link' : null;
      case 'button':
      case 'summary':
        return 'button';
      case 'textarea':
        return 'textbox';
      case 'select':
        return el.multiple ? 'listbox' : 'combobox';
      case 'option':
        return 'option';
      case 'img':
        return 'img';
      case 'nav':
        return 'navigation';
      case 'main':
        return 'main';
      case 'header':
        return 'banner';
      case 'footer':
        return 'contentinfo';
      case 'aside':
        return 'complementary';
      case 'form':
        return 'form';
      case 'dialog':
        return 'dialog';
      case 'ul':
      case 'ol':
        return 'list';
      case 'li':
        return 'listitem';
      case 'table':
        return 'table';
      case 'tr':
        return 'row';
      case 'th':
        return 'columnheader';
      case 'td':
        return 'cell';
      case 'article':
        return 'article';
      case 'section':
        return el.getAttribute('aria-label') || el.getAttribute('aria-labelledby') ? 'region' : null;
      case 'h1':
      case 'h2':
      case 'h3':
      case 'h4':
      case 'h5':
      case 'h6':
        return 'heading';
      case 'input': {
        const type = String(el.getAttribute('type') || 'text').toLowerCase();
        if (type === 'hidden') return null;
        if (type === 'button' || type === 'submit' || type === 'reset' || type === 'image') return 'button';
        if (type === 'checkbox') return 'checkbox';
        if (type === 'radio') return 'radio';
        if (type === 'search') return 'searchbox';
        if (type === 'range') return 'slider';
        if (type === 'number') return 'spinbutton';
        return 'textbox';
      }
      default:
        if (el.isContentEditable) return 'textbox';
        return null;
    }
  };

  const INTERACTIVE_ROLES = new Set([
    'button',
    'link',
    'textbox',
    'searchbox',
    'combobox',
    'listbox',
    'checkbox',
    'radio',
    'switch',
    'tab',
    'menuitem',
    'menuitemcheckbox',
    'menuitemradio',
    'option',
    'slider',
    'spinbutton',
    'treeitem'
  ]);

  const isSemanticInteractive = (el, role) => {
    if (role && INTERACTIVE_ROLES.has(role)) return true;
    const tag = getTagName(el);
    if (tag === 'button' || tag === 'select' || tag === 'textarea' || tag === 'summary') return true;
    if (tag === 'a' && el.hasAttribute('href')) return true;
    if (tag === 'input' && String(el.getAttribute('type') || 'text').toLowerCase() !== 'hidden') return true;
    if (el.isContentEditable) return true;
    return false;
  };

  const getAccessibleName = (el) => {
    if (!el) return '';
    const labelledBy = el.getAttribute && el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const parts = labelledBy
        .split(/\\s+/)
        .map((id) => document.getElementById(id))
        .filter(Boolean)
        .map((node) => node.innerText || node.textContent || '');
      const joined = normalizeText(parts.join(' '));
      if (joined) return joined;
    }
    const ariaLabel = el.getAttribute && el.getAttribute('aria-label');
    if (ariaLabel && ariaLabel.trim()) return normalizeText(ariaLabel);

    const tag = getTagName(el);
    if ((tag === 'input' || tag === 'textarea' || tag === 'select') && el.id) {
      try {
        const label = document.querySelector('label[for="' + cssEscapeSafe(el.id) + '"]');
        if (label) {
          const text = normalizeText(label.innerText || label.textContent || '');
          if (text) return text;
        }
      } catch {
        // ignore
      }
    }
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      const wrappingLabel = el.closest && el.closest('label');
      if (wrappingLabel) {
        const text = normalizeText(wrappingLabel.innerText || wrappingLabel.textContent || '');
        if (text) return text;
      }
    }
    const alt = el.getAttribute && el.getAttribute('alt');
    if (alt && alt.trim()) return normalizeText(alt);
    const placeholder = el.getAttribute && el.getAttribute('placeholder');
    if (placeholder && placeholder.trim()) return normalizeText(placeholder);
    const title = el.getAttribute && el.getAttribute('title');
    if (title && title.trim()) return normalizeText(title);
    if (tag === 'input') {
      const type = String(el.getAttribute('type') || 'text').toLowerCase();
      if ((type === 'submit' || type === 'button' || type === 'reset') && el.value) {
        return normalizeText(el.value);
      }
    }
    const rawText = el.innerText !== undefined ? el.innerText : el.textContent;
    return normalizeText(rawText || '');
  };

  const isUniqueSelector = (selector) => {
    try {
      return document.querySelectorAll(selector).length === 1;
    } catch {
      return false;
    }
  };

  const buildUniqueSelector = (el) => {
    if (!el || el.nodeType !== 1) return '';
    if (el.id) {
      const idSel = '#' + cssEscapeSafe(el.id);
      if (isUniqueSelector(idSel)) return idSel;
    }
    const tag = getTagName(el) || '*';
    const attrCandidates = ['data-testid', 'data-test', 'data-cy', 'name', 'aria-label', 'title', 'href'];
    for (const attr of attrCandidates) {
      const val = el.getAttribute && el.getAttribute(attr);
      if (val && val.length > 0 && val.length <= 80 && !val.includes('"') && !val.includes('\\n')) {
        const sel = tag + '[' + attr + '="' + val.replace(/\\\\/g, '\\\\\\\\') + '"]';
        if (isUniqueSelector(sel)) return sel;
      }
    }
    const parts = [];
    let current = el;
    let depth = 0;
    while (current && current.nodeType === 1 && depth < 5) {
      const cTag = getTagName(current) || '*';
      if (current.id) {
        parts.unshift('#' + cssEscapeSafe(current.id));
        const candidate = parts.join(' > ');
        if (isUniqueSelector(candidate)) return candidate;
        break;
      }
      let seg = cTag;
      const classAttr = (current.getAttribute && current.getAttribute('class')) || '';
      const classes = classAttr
        .trim()
        .split(/\\s+/)
        .filter((c) => c && c.length <= 40 && !/^[0-9]/.test(c) && !/[\\[\\]:\\/!]/.test(c))
        .slice(0, 2);
      if (classes.length > 0) {
        seg += classes.map((c) => '.' + cssEscapeSafe(c)).join('');
      }
      const parent = current.parentElement;
      if (parent) {
        const sameTagSiblings = Array.from(parent.children).filter((child) => getTagName(child) === cTag);
        if (sameTagSiblings.length > 1) {
          const idx = sameTagSiblings.indexOf(current) + 1;
          seg += ':nth-of-type(' + idx + ')';
        }
      }
      parts.unshift(seg);
      const candidate = parts.join(' > ');
      if (isUniqueSelector(candidate)) return candidate;
      current = parent;
      depth += 1;
    }
    return parts.join(' > ') || tag;
  };

  const resolveTargetElement = (args) => {
    const refInput = typeof args.ref === 'string' && args.ref.trim() ? args.ref.trim() : '';
    const selectorInput = typeof args.selector === 'string' && args.selector.trim() ? args.selector.trim() : '';
    if (!refInput && !selectorInput) {
      return {
        ok: false,
        code: 'browser_invalid_args',
        message: 'Either ref (@eN) or selector must be provided.'
      };
    }
    if (refInput) {
      const normalizedRef = refInput.startsWith('@') ? refInput : '@' + refInput;
      const store = window.__tboatBrowserRefs;
      if (!store || store.gen !== args.gen || !store.map) {
        return {
          ok: false,
          code: 'browser_stale_ref',
          message: 'Element ref ' + normalizedRef + ' is stale (navigation generation changed). Run browser_snapshot again.'
        };
      }
      const el = store.map[normalizedRef];
      if (!el || !el.isConnected) {
        return {
          ok: false,
          code: 'browser_stale_ref',
          message: 'Element ref ' + normalizedRef + ' is no longer connected to the DOM. Run browser_snapshot again.'
        };
      }
      return { ok: true, el, ref: normalizedRef };
    }
    let el = null;
    try {
      el = document.querySelector(selectorInput);
    } catch (err) {
      return {
        ok: false,
        code: 'browser_invalid_args',
        message: 'Invalid CSS selector "' + selectorInput + '": ' + (err && err.message ? err.message : String(err))
      };
    }
    if (!el) {
      return {
        ok: false,
        code: 'browser_element_not_found',
        message: 'No element matched selector "' + selectorInput + '".'
      };
    }
    return { ok: true, el, selector: selectorInput };
  };

  const showAiCursorOverlay = (opts) => {
    try {
      let host = document.getElementById('__tboat-browser-ai-overlay');
      if (!host) {
        host = document.createElement('div');
        host.id = '__tboat-browser-ai-overlay';
        host.setAttribute('aria-hidden', 'true');
        host.tabIndex = -1;
        Object.assign(host.style, {
          position: 'fixed',
          inset: '0',
          pointerEvents: 'none',
          zIndex: '2147483647',
          overflow: 'hidden'
        });
        const shadow = host.attachShadow({ mode: 'open' });
        shadow.innerHTML = \`
          <style>
            :host { all: initial; }
            .ring {
              position: fixed;
              border: 2px solid rgba(16, 185, 129, 0.9);
              background: rgba(16, 185, 129, 0.10);
              border-radius: 6px;
              box-sizing: border-box;
              pointer-events: none;
              transition: opacity 220ms ease, transform 180ms ease;
              opacity: 0;
            }
            .cursor {
              position: fixed;
              width: 14px;
              height: 14px;
              margin-left: -7px;
              margin-top: -7px;
              border-radius: 9999px;
              background: rgba(16, 185, 129, 0.95);
              border: 2px solid #ffffff;
              box-shadow: 0 2px 8px rgba(0, 0, 0, 0.28);
              pointer-events: none;
              transition: left 140ms cubic-bezier(0.22, 1, 0.36, 1), top 140ms cubic-bezier(0.22, 1, 0.36, 1), opacity 220ms ease, transform 120ms ease;
              opacity: 0;
            }
            .cursor.press {
              transform: scale(0.75);
            }
            .ripple {
              position: fixed;
              width: 28px;
              height: 28px;
              margin-left: -14px;
              margin-top: -14px;
              border-radius: 9999px;
              border: 2px solid rgba(16, 185, 129, 0.85);
              pointer-events: none;
              opacity: 0;
              transform: scale(0.4);
              transition: transform 320ms ease-out, opacity 320ms ease-out;
            }
            .ripple.active {
              opacity: 0;
              transform: scale(1.6);
            }
          </style>
          <div class="ring"></div>
          <div class="ripple"></div>
          <div class="cursor"></div>
        \`;
        (document.documentElement || document.body).appendChild(host);
      }
      const shadow = host.shadowRoot;
      if (!shadow) return;
      const ring = shadow.querySelector('.ring');
      const cursor = shadow.querySelector('.cursor');
      const ripple = shadow.querySelector('.ripple');

      const prev = window.__tboatAiCursorPos || { x: opts.x, y: opts.y };
      const targetX = Math.max(0, Math.min(window.innerWidth, Number(opts.x) || 0));
      const targetY = Math.max(0, Math.min(window.innerHeight, Number(opts.y) || 0));

      if (cursor) {
        cursor.style.left = prev.x + 'px';
        cursor.style.top = prev.y + 'px';
        cursor.style.opacity = '1';
        cursor.classList.remove('press');
      }

      if (ring) {
        if (opts.rect && opts.rect.width > 0 && opts.rect.height > 0) {
          ring.style.left = Math.max(0, opts.rect.x - 2) + 'px';
          ring.style.top = Math.max(0, opts.rect.y - 2) + 'px';
          ring.style.width = (opts.rect.width + 4) + 'px';
          ring.style.height = (opts.rect.height + 4) + 'px';
          ring.style.opacity = '1';
        } else {
          ring.style.opacity = '0';
        }
      }

      requestAnimationFrame(() => {
        if (cursor) {
          cursor.style.left = targetX + 'px';
          cursor.style.top = targetY + 'px';
          if (opts.mode === 'click') {
            cursor.classList.add('press');
          }
        }
        if (ripple && opts.mode === 'click') {
          ripple.classList.remove('active');
          ripple.style.left = targetX + 'px';
          ripple.style.top = targetY + 'px';
          ripple.style.opacity = '0.9';
          ripple.style.transform = 'scale(0.45)';
          requestAnimationFrame(() => {
            ripple.style.opacity = '0';
            ripple.style.transform = 'scale(1.65)';
          });
        }
      });

      window.__tboatAiCursorPos = { x: targetX, y: targetY };

      if (window.__tboatAiOverlayTimer) {
        clearTimeout(window.__tboatAiOverlayTimer);
      }
      window.__tboatAiOverlayTimer = setTimeout(() => {
        if (cursor) {
          cursor.classList.remove('press');
          cursor.style.opacity = '0';
        }
        if (ring) {
          ring.style.opacity = '0';
        }
      }, 950);
    } catch {
      // Never let overlay visualization break automation
    }
  };
`

export function buildDomSnapshotScript(options: PageSnapshotScriptOptions): string {
  const payload = JSON.stringify({
    gen: options.gen,
    selector: options.selector ?? null,
    interactiveOnly: Boolean(options.interactiveOnly),
    compact: options.compact !== false,
    maxLength: Math.max(1000, Math.min(200_000, options.maxLength ?? 40_000)),
    includeUrls: Boolean(options.includeUrls)
  })

  return `(() => {
    const opts = ${payload};
    ${SHARED_DOM_HELPERS}

    let root = document.body || document.documentElement;
    if (opts.selector) {
      try {
        root = document.querySelector(opts.selector);
      } catch (err) {
        return {
          ok: false,
          code: 'browser_invalid_args',
          message: 'Invalid CSS selector "' + opts.selector + '": ' + (err && err.message ? err.message : String(err))
        };
      }
      if (!root) {
        return {
          ok: false,
          code: 'browser_element_not_found',
          message: 'Scope selector "' + opts.selector + '" matched no element.'
        };
      }
    }

    const refMap = Object.create(null);
    const refElements = new Set();
    let refCounter = 0;

    const SKIP_TAGS = new Set([
      'script', 'style', 'noscript', 'template', 'meta', 'link', 'head', 'title', 'br', 'hr'
    ]);

    const LANDMARK_ROLES = new Set([
      'navigation', 'main', 'banner', 'contentinfo', 'complementary', 'form', 'dialog', 'region', 'article'
    ]);

    const STRUCTURAL_ROLES = new Set([
      'heading', 'img', 'list', 'listitem', 'table', 'row', 'columnheader', 'cell'
    ]);

    const lines = [];

    const getDirectText = (el) => {
      let out = '';
      for (const node of el.childNodes) {
        if (node.nodeType === 3) {
          out += node.nodeValue || '';
        }
      }
      return normalizeText(out, 140);
    };

    const formatAttrs = (el, role) => {
      const attrs = [];
      const tag = getTagName(el);
      if (role === 'heading' && /^h[1-6]$/.test(tag)) {
        attrs.push('[level=' + tag.slice(1) + ']');
      }
      if (tag === 'input' || tag === 'textarea' || tag === 'select') {
        const type = String(el.getAttribute('type') || 'text').toLowerCase();
        if (type === 'checkbox' || type === 'radio') {
          attrs.push(el.checked ? '[checked]' : '[unchecked]');
        } else if (type === 'password') {
          const len = String(el.value || '').length;
          if (len > 0) attrs.push('[value="••••••"]');
        } else if (tag === 'select') {
          const selectedOpt = el.options && el.selectedIndex >= 0 ? el.options[el.selectedIndex] : null;
          const valText = selectedOpt ? normalizeText(selectedOpt.text || selectedOpt.value, 60) : normalizeText(el.value, 60);
          if (valText) attrs.push('[value="' + valText.replace(/"/g, '\\\\"') + '"]');
        } else {
          const valText = normalizeText(el.value, 80);
          if (valText) attrs.push('[value="' + valText.replace(/"/g, '\\\\"') + '"]');
        }
      } else if (el.isContentEditable) {
        const valText = normalizeText(el.innerText || el.textContent || '', 80);
        if (valText) attrs.push('[value="' + valText.replace(/"/g, '\\\\"') + '"]');
      }
      const ariaChecked = el.getAttribute('aria-checked');
      if (ariaChecked === 'true') attrs.push('[checked]');
      else if (ariaChecked === 'false') attrs.push('[unchecked]');

      const ariaExpanded = el.getAttribute('aria-expanded');
      if (ariaExpanded === 'true') attrs.push('[expanded]');
      else if (ariaExpanded === 'false') attrs.push('[collapsed]');

      if (el.getAttribute('aria-selected') === 'true') attrs.push('[selected]');
      if (el.disabled === true || el.getAttribute('aria-disabled') === 'true') attrs.push('[disabled]');
      if (el.required === true || el.getAttribute('aria-required') === 'true') attrs.push('[required]');

      if (opts.includeUrls && tag === 'a' && el.getAttribute('href')) {
        const href = normalizeText(el.getAttribute('href'), 120);
        attrs.push('[href="' + href.replace(/"/g, '\\\\"') + '"]');
      }
      return attrs.length > 0 ? ' ' + attrs.join(' ') : '';
    };

    const getChildElements = (el) => {
      const children = [];
      if (el.shadowRoot) {
        for (const c of el.shadowRoot.children) children.push(c);
      }
      for (const c of el.children) children.push(c);
      return children;
    };

    const walk = (el, depth) => {
      if (!el || el.nodeType !== 1) return;
      if (isOverlayNode(el)) return;
      const tag = getTagName(el);
      if (SKIP_TAGS.has(tag)) return;
      if (!isElementVisible(el)) return;

      const role = computeImplicitRole(el);
      const interactive = isSemanticInteractive(el, role);
      const indent = '  '.repeat(Math.min(depth, 10));

      let emitted = false;
      if (interactive) {
        refCounter += 1;
        const refId = '@e' + refCounter;
        refMap[refId] = el;
        refElements.add(el);
        const displayRole = role || tag;
        const name = getAccessibleName(el).replace(/"/g, '\\\\"');
        const attrs = formatAttrs(el, displayRole);
        lines.push(indent + '- ' + displayRole + ' "' + name + '" [' + refId + ']' + attrs);
        emitted = true;
      } else if (!opts.interactiveOnly) {
        if (role && (LANDMARK_ROLES.has(role) || STRUCTURAL_ROLES.has(role))) {
          const name = (role === 'heading' || role === 'img' || role === 'columnheader' || role === 'cell')
            ? getAccessibleName(el)
            : normalizeText(el.getAttribute('aria-label') || '');
          const direct = name || getDirectText(el);
          if (!opts.compact || direct || LANDMARK_ROLES.has(role)) {
            const labelPart = direct ? ' "' + direct.replace(/"/g, '\\\\"') + '"' : '';
            const attrs = formatAttrs(el, role);
            lines.push(indent + '- ' + role + labelPart + attrs);
            emitted = true;
          }
        } else {
          const direct = getDirectText(el);
          if (direct) {
            lines.push(indent + '- text "' + direct.replace(/"/g, '\\\\"') + '"');
            emitted = true;
          }
        }
      }

      // Avoid duplicating children text inside leaf controls like <select> or <textarea>
      if (tag === 'select' || tag === 'textarea' || tag === 'svg') return;
      const nextDepth = emitted ? depth + 1 : depth;
      const children = getChildElements(el);
      for (const child of children) {
        walk(child, nextDepth);
      }
    };

    if (root) {
      walk(root, 0);
    }

    // Orca-style Additional clickable DOM items fallback (clickable elements lacking ARIA refs)
    const clickableFallbacks = [];
    const clickableFallbackEls = new Set();
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    const maxArea = vw * vh * 0.65;

    const hasRefAncestor = (el) => {
      let p = el.parentElement;
      while (p) {
        if (refElements.has(p) || clickableFallbackEls.has(p)) return true;
        p = p.parentElement;
      }
      return false;
    };

    const scanClickable = (container) => {
      if (!container || clickableFallbacks.length >= 40) return;
      const all = container.querySelectorAll('*');
      for (const el of all) {
        if (clickableFallbacks.length >= 40) break;
        if (refElements.has(el) || isOverlayNode(el)) continue;
        const tag = getTagName(el);
        if (SKIP_TAGS.has(tag) || tag === 'html' || tag === 'body' || tag === 'path' || tag === 'g') continue;
        if (!isElementVisible(el)) continue;

        let style;
        try {
          style = window.getComputedStyle(el);
        } catch {
          continue;
        }
        const hasExplicitClick =
          typeof el.onclick === 'function' ||
          el.hasAttribute('onclick') ||
          el.hasAttribute('ng-click') ||
          el.hasAttribute('@click') ||
          el.hasAttribute('data-action');
        const hasPointerCursor = style && style.cursor === 'pointer';
        const isHreflessAnchor = tag === 'a' && !el.hasAttribute('href');
        const hasTabIndex = el.hasAttribute('tabindex') && Number(el.getAttribute('tabindex')) >= 0;

        if (!hasExplicitClick && !hasPointerCursor && !isHreflessAnchor && !hasTabIndex) continue;
        if (hasRefAncestor(el) && !hasExplicitClick) continue;

        const rect = el.getBoundingClientRect();
        if (rect.width < 6 || rect.height < 6) continue;
        if (rect.width * rect.height > maxArea) continue;
        // Skip big containers that hold many interactive refs already
        if (!hasExplicitClick && el.querySelectorAll('a,button,input,select,textarea').length > 0) continue;

        const label =
          getAccessibleName(el) ||
          normalizeText(el.getAttribute('data-testid') || el.getAttribute('data-action') || el.id || '');
        const selector = buildUniqueSelector(el);
        if (!selector) continue;

        clickableFallbackEls.add(el);
        clickableFallbacks.push({
          tag,
          label: label.replace(/"/g, '\\\\"'),
          selector
        });
      }
    };

    if (root) {
      scanClickable(root);
    }

    if (clickableFallbacks.length > 0) {
      lines.push('');
      lines.push('Additional clickable DOM items (no accessibility ref; use selector):');
      for (const item of clickableFallbacks) {
        const labelPart = item.label ? ' "' + item.label + '"' : '';
        lines.push('  - <' + item.tag + '>' + labelPart + ' selector="' + item.selector.replace(/"/g, '\\\\"') + '"');
      }
    }

    window.__tboatBrowserRefs = {
      gen: opts.gen,
      map: refMap
    };

    let text = lines.join('\\n');
    let truncated = false;
    let finalLines = lines;
    if (text.length > opts.maxLength) {
      text = text.slice(0, opts.maxLength) + '\\n... (truncated)';
      finalLines = text.split('\\n');
      truncated = true;
    }

    return {
      ok: true,
      gen: opts.gen,
      url: window.location.href,
      title: document.title || '',
      viewport: {
        width: window.innerWidth || 0,
        height: window.innerHeight || 0,
        scrollX: Math.round(window.scrollX || 0),
        scrollY: Math.round(window.scrollY || 0)
      },
      text,
      lines: finalLines,
      refCount: refCounter,
      clickableFallbackCount: clickableFallbacks.length,
      truncated
    };
  })()`
}

export function buildResolveTargetScript(
  args: PageTargetArgs & { scrollIntoView?: boolean; requireInteractable?: boolean }
): string {
  const payload = JSON.stringify({
    gen: args.gen,
    ref: args.ref ?? null,
    selector: args.selector ?? null,
    scrollIntoView: args.scrollIntoView !== false,
    requireInteractable: args.requireInteractable !== false
  })

  return `(() => {
    const args = ${payload};
    ${SHARED_DOM_HELPERS}

    const resolved = resolveTargetElement(args);
    if (!resolved.ok) return resolved;

    const el = resolved.el;
    if (args.scrollIntoView && typeof el.scrollIntoView === 'function') {
      try {
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      } catch {
        try { el.scrollIntoView(true); } catch { /* ignore */ }
      }
    }

    if (args.requireInteractable && !isElementInteractable(el)) {
      return {
        ok: false,
        code: 'browser_element_not_interactable',
        message: 'Target element is hidden, disabled, or has zero size.'
      };
    }

    const rect = el.getBoundingClientRect();
    const x = Math.round(Math.max(1, Math.min((window.innerWidth || 1) - 1, rect.left + rect.width / 2)));
    const y = Math.round(Math.max(1, Math.min((window.innerHeight || 1) - 1, rect.top + rect.height / 2)));
    const tag = getTagName(el);
    const isEditable =
      tag === 'input' ||
      tag === 'textarea' ||
      Boolean(el.isContentEditable);

    return {
      ok: true,
      x,
      y,
      rect: {
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height)
      },
      tagName: tag,
      role: computeImplicitRole(el),
      text: getAccessibleName(el),
      ref: resolved.ref,
      selector: resolved.selector,
      isEditable
    };
  })()`
}

export function buildAiCursorScript(options: AiCursorAnimationOptions): string {
  const payload = JSON.stringify({
    x: options.x,
    y: options.y,
    rect: options.rect ?? null,
    mode: options.mode ?? 'click',
    label: options.label ?? ''
  })

  return `(() => {
    const opts = ${payload};
    ${SHARED_DOM_HELPERS}
    showAiCursorOverlay(opts);
    return { ok: true };
  })()`
}

export function buildFillElementScript(
  args: PageTargetArgs & { value: string; clear?: boolean; submit?: boolean }
): string {
  const payload = JSON.stringify({
    gen: args.gen,
    ref: args.ref ?? null,
    selector: args.selector ?? null,
    value: args.value,
    clear: args.clear !== false,
    submit: Boolean(args.submit)
  })

  return `(() => {
    const args = ${payload};
    ${SHARED_DOM_HELPERS}

    const resolved = resolveTargetElement(args);
    if (!resolved.ok) return resolved;

    const el = resolved.el;
    if (typeof el.scrollIntoView === 'function') {
      try { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch { /* ignore */ }
    }
    if (!isElementInteractable(el)) {
      return {
        ok: false,
        code: 'browser_element_not_interactable',
        message: 'Target element is not visible or interactable for fill.'
      };
    }

    const rect = el.getBoundingClientRect();
    const x = Math.round(Math.max(1, Math.min((window.innerWidth || 1) - 1, rect.left + rect.width / 2)));
    const y = Math.round(Math.max(1, Math.min((window.innerHeight || 1) - 1, rect.top + rect.height / 2)));
    const rectObj = {
      x: Math.round(rect.left),
      y: Math.round(rect.top),
      width: Math.round(rect.width),
      height: Math.round(rect.height)
    };

    showAiCursorOverlay({ x, y, rect: rectObj, mode: 'fill' });

    try { el.focus({ preventScroll: true }); } catch { try { el.focus(); } catch { /* ignore */ } }

    const tag = getTagName(el);
    if (tag === 'input' || tag === 'textarea') {
      const proto = tag === 'textarea'
        ? window.HTMLTextAreaElement && window.HTMLTextAreaElement.prototype
        : window.HTMLInputElement && window.HTMLInputElement.prototype;
      const prevValue = String(el.value || '');
      const nextValue = args.clear ? String(args.value) : prevValue + String(args.value);
      const setter = proto && Object.getOwnPropertyDescriptor(proto, 'value') && Object.getOwnPropertyDescriptor(proto, 'value').set;
      if (setter) {
        setter.call(el, nextValue);
      } else {
        el.value = nextValue;
      }
      if (el._valueTracker && typeof el._valueTracker.setValue === 'function') {
        try { el._valueTracker.setValue(prevValue); } catch { /* ignore */ }
      }
      try {
        el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: String(args.value), inputType: 'insertText' }));
      } catch {
        el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      }
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } else if (el.isContentEditable) {
      const prevText = el.innerText || el.textContent || '';
      const nextText = args.clear ? String(args.value) : prevText + String(args.value);
      el.textContent = nextText;
      try {
        el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: String(args.value), inputType: 'insertText' }));
      } catch {
        el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      }
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      return {
        ok: false,
        code: 'browser_element_not_interactable',
        message: 'Element <' + tag + '> does not accept text fill.'
      };
    }

    let submitted = false;
    if (args.submit) {
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
      el.dispatchEvent(new KeyboardEvent('keypress', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
      el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
      if (el.form) {
        if (typeof el.form.requestSubmit === 'function') {
          try { el.form.requestSubmit(); } catch { /* ignore */ }
        } else {
          el.form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        }
      }
      submitted = true;
    }

    return {
      ok: true,
      x,
      y,
      rect: rectObj,
      tagName: tag,
      submitted
    };
  })()`
}

export function buildSelectOptionScript(
  args: PageTargetArgs & { value?: string; label?: string; index?: number }
): string {
  const payload = JSON.stringify({
    gen: args.gen,
    ref: args.ref ?? null,
    selector: args.selector ?? null,
    value: args.value ?? null,
    label: args.label ?? null,
    index: typeof args.index === 'number' ? args.index : null
  })

  return `(() => {
    const args = ${payload};
    ${SHARED_DOM_HELPERS}

    const resolved = resolveTargetElement(args);
    if (!resolved.ok) return resolved;

    const el = resolved.el;
    if (typeof el.scrollIntoView === 'function') {
      try { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch { /* ignore */ }
    }
    if (!isElementInteractable(el)) {
      return {
        ok: false,
        code: 'browser_element_not_interactable',
        message: 'Target select element is not interactable.'
      };
    }

    const tag = getTagName(el);
    if (tag !== 'select') {
      return {
        ok: false,
        code: 'browser_element_not_interactable',
        message: 'Target element <' + tag + '> is not a <select> element.'
      };
    }

    const options = Array.from(el.options || []);
    let matched = null;
    if (args.value !== null) {
      matched = options.find((opt) => opt.value === String(args.value)) || null;
    }
    if (!matched && args.label !== null) {
      const target = String(args.label).trim().toLowerCase();
      matched =
        options.find((opt) => (opt.text || '').trim().toLowerCase() === target) ||
        options.find((opt) => (opt.label || '').trim().toLowerCase() === target) ||
        options.find((opt) => (opt.text || '').trim().toLowerCase().includes(target)) ||
        null;
    }
    if (!matched && args.index !== null && args.index >= 0 && args.index < options.length) {
      matched = options[args.index];
    }

    if (!matched) {
      return {
        ok: false,
        code: 'browser_element_not_found',
        message: 'No matching <option> found in <select>.'
      };
    }

    const rect = el.getBoundingClientRect();
    const rectObj = {
      x: Math.round(rect.left),
      y: Math.round(rect.top),
      width: Math.round(rect.width),
      height: Math.round(rect.height)
    };
    showAiCursorOverlay({
      x: Math.round(rect.left + rect.width / 2),
      y: Math.round(rect.top + rect.height / 2),
      rect: rectObj,
      mode: 'select'
    });

    const prevValue = el.value;
    const setter = window.HTMLSelectElement && Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value') && Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
    if (setter) {
      setter.call(el, matched.value);
    } else {
      el.value = matched.value;
    }
    if (el._valueTracker && typeof el._valueTracker.setValue === 'function') {
      try { el._valueTracker.setValue(prevValue); } catch { /* ignore */ }
    }
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));

    return {
      ok: true,
      value: matched.value,
      label: (matched.text || matched.label || matched.value).trim(),
      rect: rectObj
    };
  })()`
}

export function buildGetTextScript(args: PageTargetArgs & { maxLength?: number }): string {
  const payload = JSON.stringify({
    gen: args.gen,
    ref: args.ref ?? null,
    selector: args.selector ?? null,
    maxLength: Math.max(200, Math.min(200_000, args.maxLength ?? 40_000))
  })

  return `(() => {
    const args = ${payload};
    ${SHARED_DOM_HELPERS}

    let target = document.body || document.documentElement;
    if (args.ref || args.selector) {
      const resolved = resolveTargetElement(args);
      if (!resolved.ok) return resolved;
      target = resolved.el;
    }

    const raw = target ? (target.innerText !== undefined ? target.innerText : target.textContent || '') : '';
    const cleaned = String(raw).replace(/\\r\\n/g, '\\n').trim();
    const truncated = cleaned.length > args.maxLength;
    const text = truncated ? cleaned.slice(0, args.maxLength) + '\\n... (truncated)' : cleaned;

    return {
      ok: true,
      text,
      length: cleaned.length,
      truncated
    };
  })()`
}

export function buildScrollScript(args: {
  gen: number
  ref?: string
  selector?: string
  direction?: 'up' | 'down' | 'left' | 'right' | 'top' | 'bottom'
  amount?: number
  x?: number
  y?: number
}): string {
  const payload = JSON.stringify({
    gen: args.gen,
    ref: args.ref ?? null,
    selector: args.selector ?? null,
    direction: args.direction ?? null,
    amount: typeof args.amount === 'number' ? args.amount : null,
    x: typeof args.x === 'number' ? args.x : null,
    y: typeof args.y === 'number' ? args.y : null
  })

  return `(() => {
    const args = ${payload};
    ${SHARED_DOM_HELPERS}

    let container = null;
    if (args.ref || args.selector) {
      const resolved = resolveTargetElement(args);
      if (!resolved.ok) return resolved;
      container = resolved.el;
    }

    if (container) {
      const step = args.amount ?? Math.max(200, Math.round((container.clientHeight || 600) * 0.75));
      if (args.x !== null || args.y !== null) {
        container.scrollTo({
          left: args.x !== null ? args.x : container.scrollLeft,
          top: args.y !== null ? args.y : container.scrollTop,
          behavior: 'instant'
        });
      } else if (args.direction === 'top') {
        container.scrollTop = 0;
      } else if (args.direction === 'bottom') {
        container.scrollTop = container.scrollHeight;
      } else if (args.direction === 'up') {
        container.scrollBy({ top: -step, behavior: 'instant' });
      } else if (args.direction === 'left') {
        container.scrollBy({ left: -step, behavior: 'instant' });
      } else if (args.direction === 'right') {
        container.scrollBy({ left: step, behavior: 'instant' });
      } else {
        container.scrollBy({ top: step, behavior: 'instant' });
      }
      return {
        ok: true,
        scrollX: Math.round(container.scrollLeft),
        scrollY: Math.round(container.scrollTop),
        scrollWidth: Math.round(container.scrollWidth),
        scrollHeight: Math.round(container.scrollHeight),
        viewportWidth: Math.round(container.clientWidth),
        viewportHeight: Math.round(container.clientHeight)
      };
    }

    const docEl = document.scrollingElement || document.documentElement || document.body;
    const step = args.amount ?? Math.max(200, Math.round((window.innerHeight || 800) * 0.75));
    if (args.x !== null || args.y !== null) {
      window.scrollTo({
        left: args.x !== null ? args.x : window.scrollX,
        top: args.y !== null ? args.y : window.scrollY,
        behavior: 'instant'
      });
    } else if (args.direction === 'top') {
      window.scrollTo({ top: 0, behavior: 'instant' });
    } else if (args.direction === 'bottom') {
      window.scrollTo({ top: docEl ? docEl.scrollHeight : 999999, behavior: 'instant' });
    } else if (args.direction === 'up') {
      window.scrollBy({ top: -step, behavior: 'instant' });
    } else if (args.direction === 'left') {
      window.scrollBy({ left: -step, behavior: 'instant' });
    } else if (args.direction === 'right') {
      window.scrollBy({ left: step, behavior: 'instant' });
    } else {
      window.scrollBy({ top: step, behavior: 'instant' });
    }

    return {
      ok: true,
      scrollX: Math.round(window.scrollX || 0),
      scrollY: Math.round(window.scrollY || 0),
      scrollWidth: Math.round(docEl ? docEl.scrollWidth : 0),
      scrollHeight: Math.round(docEl ? docEl.scrollHeight : 0),
      viewportWidth: Math.round(window.innerWidth || 0),
      viewportHeight: Math.round(window.innerHeight || 0)
    };
  })()`
}

export function buildWaitCheckScript(options: PageWaitCheckOptions): string {
  const payload = JSON.stringify({
    text: options.text ?? null,
    selector: options.selector ?? null,
    url: options.url ?? null,
    loadState: options.loadState ?? null
  })

  return `(() => {
    const opts = ${payload};
    ${SHARED_DOM_HELPERS}

    const readyState = document.readyState || 'loading';
    const currentUrl = window.location.href || '';
    const title = document.title || '';

    let matched = true;

    if (opts.loadState) {
      if (opts.loadState === 'complete') {
        matched = matched && readyState === 'complete';
      } else if (opts.loadState === 'interactive') {
        matched = matched && (readyState === 'interactive' || readyState === 'complete');
      }
    }

    if (matched && opts.url) {
      matched = currentUrl === opts.url || currentUrl.includes(opts.url);
    }

    if (matched && opts.selector) {
      try {
        const el = document.querySelector(opts.selector);
        matched = Boolean(el && isElementVisible(el));
      } catch {
        matched = false;
      }
    }

    if (matched && opts.text) {
      const bodyText = (document.body && (document.body.innerText || document.body.textContent)) || '';
      matched = bodyText.includes(opts.text);
    }

    return {
      matched,
      readyState,
      url: currentUrl,
      title
    };
  })()`
}

export function buildDomQuietWaitScript(quietMs = 180, maxWaitMs = 750): string {
  const payload = JSON.stringify({
    quietMs: Math.max(40, Math.min(2000, quietMs)),
    maxWaitMs: Math.max(100, Math.min(5000, maxWaitMs))
  })

  return `(() => new Promise((resolve) => {
    const opts = ${payload};
    const root = document.body || document.documentElement;
    if (!root || typeof MutationObserver === 'undefined') {
      setTimeout(() => resolve({ settled: true }), opts.quietMs);
      return;
    }
    let finished = false;
    let quietTimer = null;
    let maxTimer = null;
    let observer = null;

    const done = (settled) => {
      if (finished) return;
      finished = true;
      if (quietTimer) clearTimeout(quietTimer);
      if (maxTimer) clearTimeout(maxTimer);
      if (observer) {
        try { observer.disconnect(); } catch { /* ignore */ }
      }
      resolve({ settled });
    };

    const scheduleQuiet = () => {
      if (quietTimer) clearTimeout(quietTimer);
      quietTimer = setTimeout(() => done(true), opts.quietMs);
    };

    observer = new MutationObserver(() => {
      scheduleQuiet();
    });

    try {
      observer.observe(root, {
        subtree: true,
        childList: true,
        attributes: true,
        characterData: true
      });
    } catch {
      done(true);
      return;
    }

    scheduleQuiet();
    maxTimer = setTimeout(() => done(false), opts.maxWaitMs);
  }))()`
}

export function buildSafeEvalScript(expression: string, awaitPromise = true): string {
  const exprJson = JSON.stringify(expression)
  const awaitFlag = Boolean(awaitPromise)

  return `(async () => {
    const source = ${exprJson};
    const safeClone = (val, depth = 0, seen = new WeakSet()) => {
      if (val === null || val === undefined) return val;
      const t = typeof val;
      if (t === 'boolean' || t === 'string') return val;
      if (t === 'number') return Number.isFinite(val) ? val : String(val);
      if (t === 'bigint') return val.toString();
      if (t === 'symbol' || t === 'function') return String(val);
      if (depth > 6) return '[MaxDepth]';
      if (val instanceof Error) {
        return { name: val.name, message: val.message, stack: val.stack };
      }
      if (val instanceof Date) return val.toISOString();
      if (val instanceof RegExp) return String(val);
      if (typeof Element !== 'undefined' && val instanceof Element) {
        return '<' + String(val.tagName || '').toLowerCase() + (val.id ? '#' + val.id : '') + '>';
      }
      if (typeof val === 'object') {
        if (seen.has(val)) return '[Circular]';
        seen.add(val);
        if (Array.isArray(val)) {
          return val.slice(0, 200).map((item) => safeClone(item, depth + 1, seen));
        }
        const out = {};
        const keys = Object.keys(val).slice(0, 100);
        for (const k of keys) {
          try {
            out[k] = safeClone(val[k], depth + 1, seen);
          } catch {
            out[k] = '[Unreadable]';
          }
        }
        return out;
      }
      return String(val);
    };

    try {
      let fn;
      try {
        fn = new Function('return (' + source + ')');
      } catch {
        fn = new Function(source);
      }
      let result = fn();
      if (${awaitFlag} && result && typeof result.then === 'function') {
        result = await result;
      }
      return {
        ok: true,
        type: result === null ? 'null' : Array.isArray(result) ? 'array' : typeof result,
        value: safeClone(result)
      };
    } catch (err) {
      return {
        ok: false,
        message: err && err.message ? err.message : String(err)
      };
    }
  })()`
}

export function buildStartGrabModeScript(): string {
  return `(() => new Promise((resolve) => {
    ${SHARED_DOM_HELPERS}

    if (typeof window.__tboatAbortGrab === 'function') {
      try { window.__tboatAbortGrab(); } catch { /* ignore */ }
    }

    const host = document.createElement('div');
    host.id = '__tboat-browser-grab-overlay';
    host.setAttribute('aria-hidden', 'true');
    host.tabIndex = -1;
    Object.assign(host.style, {
      position: 'fixed',
      inset: '0',
      pointerEvents: 'none',
      zIndex: '2147483647'
    });

    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = \`
      <style>
        :host { all: initial; }
        .box {
          position: fixed;
          border: 2px solid #10b981;
          background: rgba(16, 185, 129, 0.12);
          border-radius: 4px;
          box-sizing: border-box;
          pointer-events: none;
          display: none;
        }
        .tip {
          position: fixed;
          max-width: 360px;
          padding: 3px 7px;
          border-radius: 5px;
          background: #18181b;
          color: #f4f4f5;
          font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
          font-size: 11px;
          line-height: 1.35;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
          box-shadow: 0 4px 12px rgba(0, 0, 0, 0.32);
          border: 1px solid rgba(16, 185, 129, 0.55);
          pointer-events: none;
          display: none;
        }
      </style>
      <div class="box"></div>
      <div class="tip"></div>
    \`;
    (document.documentElement || document.body).appendChild(host);

    const box = shadow.querySelector('.box');
    const tip = shadow.querySelector('.tip');
    let hovered = null;
    let settled = false;

    const cleanup = () => {
      window.removeEventListener('mousemove', onMove, true);
      window.removeEventListener('click', onClick, true);
      window.removeEventListener('mousedown', onBlock, true);
      window.removeEventListener('keydown', onKeyDown, true);
      if (host.parentNode) {
        host.parentNode.removeChild(host);
      }
      if (window.__tboatAbortGrab === abortGrab) {
        delete window.__tboatAbortGrab;
      }
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const abortGrab = () => finish({ cancelled: true });
    window.__tboatAbortGrab = abortGrab;

    const updateHighlight = (target) => {
      if (!target || target.nodeType !== 1 || isOverlayNode(target)) {
        hovered = null;
        if (box) box.style.display = 'none';
        if (tip) tip.style.display = 'none';
        return;
      }
      hovered = target;
      const rect = target.getBoundingClientRect();
      if (box) {
        box.style.display = 'block';
        box.style.left = rect.left + 'px';
        box.style.top = rect.top + 'px';
        box.style.width = Math.max(2, rect.width) + 'px';
        box.style.height = Math.max(2, rect.height) + 'px';
      }
      if (tip) {
        const tag = getTagName(target);
        const sel = buildUniqueSelector(target);
        tip.textContent = '<' + tag + '> ' + sel + ' (' + Math.round(rect.width) + '×' + Math.round(rect.height) + ')';
        tip.style.display = 'block';
        const tipTop = rect.top >= 28 ? rect.top - 26 : Math.min((window.innerHeight || 600) - 26, rect.bottom + 6);
        const tipLeft = Math.max(6, Math.min((window.innerWidth || 800) - 240, rect.left));
        tip.style.left = tipLeft + 'px';
        tip.style.top = tipTop + 'px';
      }
    };

    const onMove = (e) => {
      const target = document.elementFromPoint(e.clientX, e.clientY);
      updateHighlight(target);
    };

    const onBlock = (e) => {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
    };

    const onClick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      const target = hovered || document.elementFromPoint(e.clientX, e.clientY);
      if (!target || target.nodeType !== 1 || isOverlayNode(target)) {
        finish({ cancelled: true });
        return;
      }
      const rect = target.getBoundingClientRect();
      const selector = buildUniqueSelector(target);
      const tagName = getTagName(target);
      const role = computeImplicitRole(target);
      const text = normalizeText(target.innerText !== undefined ? target.innerText : target.textContent || '', 400) || null;
      let htmlSnippet = null;
      try {
        const rawHtml = target.outerHTML || '';
        htmlSnippet = rawHtml.length > 600 ? rawHtml.slice(0, 600) + '…' : rawHtml;
      } catch {
        htmlSnippet = null;
      }
      finish({
        cancelled: false,
        selector,
        tagName,
        role,
        text,
        htmlSnippet,
        rect: {
          x: Math.round(rect.left),
          y: Math.round(rect.top),
          width: Math.round(rect.width),
          height: Math.round(rect.height)
        }
      });
    };

    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        abortGrab();
      }
    };

    window.addEventListener('mousemove', onMove, true);
    window.addEventListener('mousedown', onBlock, true);
    window.addEventListener('click', onClick, true);
    window.addEventListener('keydown', onKeyDown, true);
  }))()`
}

export function buildStopGrabModeScript(): string {
  return `(() => {
    if (typeof window.__tboatAbortGrab === 'function') {
      try { window.__tboatAbortGrab(); } catch { /* ignore */ }
    }
    return { ok: true };
  })()`
}
