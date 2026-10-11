// ---------------------------------------------------------------------------
// SyncVault — a small CSS reader for style specs
// ---------------------------------------------------------------------------
// jsdom resolves neither `var()` chains nor media queries, so the specs that
// guard colours and motion (styles/console-contrast.spec.ts,
// styles/motion.spec.ts) read the stylesheet SOURCE. Deliberately small:
// comments stripped, braces walked, every rule kept together with the
// at-rules around it. It understands what tokens.css and components.css use
// and throws instead of guessing — an undefined token without a fallback, a
// colour that is not an opaque hex.
// ---------------------------------------------------------------------------

export interface CssRule {
  /** Selector text as written; a selector list stays one string. */
  selector: string;
  /** Enclosing at-rule preludes, outermost first. Empty for a top-level rule. */
  atRules: string[];
  declarations: Map<string, string>;
}

export type Rgb = readonly [number, number, number];

function normalise(selector: string): string {
  return selector.trim().replace(/\s+/g, ' ');
}

function parseDeclarations(body: string): Map<string, string> {
  const declarations = new Map<string, string>();
  for (const part of body.split(';')) {
    const colon = part.indexOf(':');
    if (colon === -1) continue;
    const property = part.slice(0, colon).trim();
    if (property !== '') declarations.set(property, part.slice(colon + 1).trim());
  }
  return declarations;
}

/** Every style rule in `css`, in source order (at-rule blocks themselves are not rules). */
export function parseCssRules(css: string): CssRule[] {
  const source = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const rules: CssRule[] = [];
  const open: string[] = [];
  let buffer = '';
  for (const ch of source) {
    if (ch === '{') {
      // A statement at-rule (`@import …;`) ends at its `;`, before the next prelude.
      open.push(buffer.slice(buffer.lastIndexOf(';') + 1).trim());
      buffer = '';
    } else if (ch === '}') {
      const prelude = open.pop() ?? '';
      if (!prelude.startsWith('@')) {
        rules.push({
          selector: prelude,
          atRules: open.filter((p) => p.startsWith('@')),
          declarations: parseDeclarations(buffer),
        });
      }
      buffer = '';
    } else {
      buffer += ch;
    }
  }
  return rules;
}

/** The selectors of a (possibly listed) rule, whitespace-normalised. */
export function selectorsOf(rule: CssRule): string[] {
  return rule.selector.split(',').map(normalise);
}

/**
 * The value the cascade gives `property` for exactly `selector` among the
 * TOP-LEVEL rules: the last declaration wins, as it does between rules of
 * equal specificity.
 */
export function declarationFor(
  rules: readonly CssRule[],
  selector: string,
  property: string,
): string | undefined {
  const wanted = normalise(selector);
  let value: string | undefined;
  for (const rule of rules) {
    if (rule.atRules.length > 0 || !selectorsOf(rule).includes(wanted)) continue;
    const declared = rule.declarations.get(property);
    if (declared !== undefined) value = declared;
  }
  return value;
}

const LIGHT_THEME_SELECTORS = new Set(["[data-theme='light']", '[data-theme="light"]']);

/**
 * The custom properties in effect on <html> for one theme: the top-level
 * `:root` block, and for `light` the `[data-theme='light']` overrides on top.
 * Rules inside media queries (forced colours) belong to neither theme.
 */
export function themeTokens(
  rules: readonly CssRule[],
  theme: 'dark' | 'light',
): Map<string, string> {
  const tokens = new Map<string, string>();
  const apply = (rule: CssRule): void => {
    for (const [property, value] of rule.declarations) {
      if (property.startsWith('--')) tokens.set(property, value);
    }
  };
  for (const rule of rules) {
    if (rule.atRules.length === 0 && normalise(rule.selector) === ':root') apply(rule);
  }
  if (theme === 'light') {
    for (const rule of rules) {
      if (rule.atRules.length === 0 && LIGHT_THEME_SELECTORS.has(normalise(rule.selector))) {
        apply(rule);
      }
    }
  }
  return tokens;
}

const VAR = /^var\(\s*(--[\w-]+)\s*(?:,\s*([\s\S]+))?\)$/;

/** Follow `var(--x, fallback)` to a literal value; throws on an undefined token without fallback. */
export function resolveVar(value: string, tokens: ReadonlyMap<string, string>, depth = 0): string {
  if (depth > 20) throw new Error(`var() chain too deep at ${value}`);
  const match = value.trim().match(VAR);
  if (match === null) return value.trim();
  const name = match[1] ?? '';
  const token = tokens.get(name);
  if (token !== undefined) return resolveVar(token, tokens, depth + 1);
  const fallback = match[2];
  if (fallback !== undefined) return resolveVar(fallback, tokens, depth + 1);
  throw new Error(`${name} is not defined and has no fallback`);
}

/** `#rgb` / `#rrggbb` → channels. Anything else throws: these text colours must be opaque. */
export function parseHexColor(value: string): Rgb {
  const v = value.trim().toLowerCase();
  let hex: string;
  if (/^#[0-9a-f]{6}$/.test(v)) hex = v.slice(1);
  else if (/^#[0-9a-f]{3}$/.test(v)) hex = [...v.slice(1)].map((c) => c + c).join('');
  else throw new Error(`not an opaque hex colour: ${value}`);
  return [
    parseInt(hex.slice(0, 2), 16),
    parseInt(hex.slice(2, 4), 16),
    parseInt(hex.slice(4, 6), 16),
  ];
}

function channel(value: number): number {
  const s = value / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function luminance([r, g, b]: Rgb): number {
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

/** WCAG 2.x contrast ratio, 1–21. */
export function contrastRatio(a: Rgb, b: Rgb): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}
