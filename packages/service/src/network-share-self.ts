// ---------------------------------------------------------------------------
// SyncVault — refuse network shares on THIS machine (WP10 10b, security)
// ---------------------------------------------------------------------------
// A registered share's folders bypass the OS denylist's LOCAL spelling: the
// policy judges `\\localhost\c$`-like paths by their UNC form. Admin shares
// are refused by the parser, but any ordinary share of this machine (or one a
// local user creates) would expose e.g. C:\Windows to a paired client. So a
// share whose server is this machine is refused at registration and in the
// unsaved test: loopback names and addresses, the unspecified address, the
// machine's own DNS / NetBIOS names (with or without a domain suffix) and its
// own interface addresses, in every spelling Windows accepts (`127.1`,
// `2130706433`, `0x7f.1`, `…ipv6-literal.net`), plus the `\\.\` / `\\?\` forms.
//
// `isThisMachineShare` is pure string logic plus the machine's names. A NAME
// that RESOLVES to this machine (a hosts entry, a DNS record for 127.0.0.1 or
// an own interface address) passes it; `checkShareServer` resolves the name
// too (security review on 10b) — at registration, in the unsaved test and
// again before every connect (DNS can change after registration). A name
// lookup sends no credentials; the SMB session after it would.
// ---------------------------------------------------------------------------

import { promises as dns } from 'node:dns';
import os from 'node:os';

export interface MachineIdentity {
  /** Host names: `os.hostname()`, `%COMPUTERNAME%` (NetBIOS), any FQDN. */
  names: readonly string[];
  /** The addresses of this machine's interfaces. */
  addresses: readonly string[];
}

export function currentMachineIdentity(): MachineIdentity {
  const names = [os.hostname(), process.env['COMPUTERNAME'] ?? ''].filter((n) => n !== '');
  const addresses: string[] = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const info of list ?? []) addresses.push(info.address);
  }
  return { names, addresses };
}

const IPV6_LITERAL = '.ipv6-literal.net';

/**
 * Review A8: an IPv4-mapped (`::ffff:a.b.c.d`) or -translated
 * (`::ffff:0:a.b.c.d`) IPv6 address IS that IPv4 address — compared in its
 * IPv6 form it never matched this machine's IPv4 interface address.
 */
function unmapIpv4(ip: string | undefined): string | undefined {
  if (ip === undefined) return undefined;
  const m = /^\[::ffff:(?:0:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/.exec(ip);
  if (m === null) return ip;
  const hi = parseInt(m[1] ?? '0', 16);
  const lo = parseInt(m[2] ?? '0', 16);
  return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
}

/** The canonical form of an IP literal (`[…]` for IPv6), or undefined for a name. */
function canonicalIp(host: string): string | undefined {
  const lower = host.toLowerCase();
  if (lower.endsWith(IPV6_LITERAL)) {
    // Windows' UNC spelling of IPv6: `-` for `:`, `s` for the `%` of a scope.
    const literal = lower.slice(0, -IPV6_LITERAL.length).replace(/-/g, ':').split('s')[0] ?? '';
    return unmapIpv4(parseHost(`[${literal}]`));
  }
  if (lower.includes(':')) return unmapIpv4(parseHost(`[${lower.split('%')[0] ?? ''}]`));
  // WHATWG URL parsing turns every IPv4 spelling Windows accepts (`127.1`,
  // `2130706433`, `0x7f.1`) into dotted form; a name stays a name.
  const parsed = parseHost(lower);
  return parsed !== undefined && /^\d+\.\d+\.\d+\.\d+$/.test(parsed) ? parsed : undefined;
}

function parseHost(host: string): string | undefined {
  try {
    return new URL(`http://${host}/`).hostname;
  } catch {
    return undefined;
  }
}

function isLoopbackIp(ip: string): boolean {
  if (ip.startsWith('[')) {
    return (
      ip === '[::1]' ||
      ip === '[::]' ||
      // IPv4-mapped loopback / unspecified (`::ffff:127.0.0.1` → `::ffff:7f00:1`)
      /^\[::ffff:(7f[0-9a-f]{2}|0{1,4}):/.test(ip)
    );
  }
  return ip.startsWith('127.') || ip.startsWith('0.');
}

/** The server part of `\\server\share…`, as written; `undefined` when there is none. */
function serverOf(uncRoot: string): string | undefined {
  if (!uncRoot.startsWith('\\\\') && !uncRoot.startsWith('//')) return undefined;
  return uncRoot.slice(2).split(/[\\/]/)[0];
}

/**
 * True when `uncRoot` names a share on this machine — or is a device form
 * (`\\.\`, `\\?\`) that addresses the machine itself.
 */
export function isThisMachineShare(
  uncRoot: string,
  machine: MachineIdentity = currentMachineIdentity(),
): boolean {
  const server = serverOf(uncRoot);
  if (server === undefined) return false;
  if (server === '.' || server === '?') return true;
  const host = server.toLowerCase().replace(/\.$/, '');
  if (host === '') return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;

  const ip = canonicalIp(host);
  if (ip !== undefined) {
    if (isLoopbackIp(ip)) return true;
    return machine.addresses.some((a) => canonicalIp(a) === ip);
  }

  // A name: this machine under its short or its full name, with or without
  // a domain suffix. The short name decides — `praxis-pc.other.suffix` is
  // refused too (a second machine of that name elsewhere is rare; a share on
  // this one reached through a search suffix is not).
  const short = host.split('.')[0];
  return machine.names.some((n) => n.toLowerCase().split('.')[0] === short);
}

/** What a share's server is, by name resolution. */
export type ServerVerdict = 'remote' | 'this-machine' | 'unresolvable';

export type ServerLookup = (host: string) => Promise<ReadonlyArray<{ address: string }>>;

export interface ServerCheckDeps {
  lookup?: ServerLookup;
  machine?: MachineIdentity;
  /** How long a lookup may take before the name counts as unresolvable. */
  timeoutMs?: number;
}

/** Generous for a slow DNS, short enough for a route answer. */
export const SERVER_LOOKUP_TIMEOUT_MS = 5_000;

const systemLookup: ServerLookup = (host) => dns.lookup(host, { all: true, order: 'verbatim' });

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

/**
 * Review A5: the canonical addresses `uncRoot`'s server resolves to (IPv4
 * dotted, IPv6 in brackets, mapped IPv4 unmapped, each once) — the identity
 * of a share that two different server names can share. An address literal
 * is answered without a lookup. Undefined when the name does not resolve.
 */
export async function resolveShareAddresses(
  uncRoot: string,
  deps: Pick<ServerCheckDeps, 'lookup' | 'timeoutMs'> = {},
): Promise<string[] | undefined> {
  const server = serverOf(uncRoot);
  if (server === undefined) return undefined;
  const host = server.toLowerCase().replace(/\.$/, '');
  const literal = canonicalIp(host);
  if (literal !== undefined) return [literal];
  let answers: ReadonlyArray<{ address: string }> | undefined;
  try {
    answers = await withTimeout(
      (deps.lookup ?? systemLookup)(host),
      deps.timeoutMs ?? SERVER_LOOKUP_TIMEOUT_MS,
    );
  } catch {
    return undefined;
  }
  if (answers === undefined || answers.length === 0) return undefined;
  const out: string[] = [];
  for (const { address } of answers) {
    const ip = canonicalIp(address);
    if (ip !== undefined && !out.includes(ip)) out.push(ip);
  }
  return out.length === 0 ? undefined : out;
}

/**
 * `this-machine` when `uncRoot`'s server is this computer — literally
 * ({@link isThisMachineShare}) or because ANY address its name resolves to is
 * loopback, unspecified or one of this machine's interface addresses;
 * `unresolvable` when the name does not resolve (in time); else `remote`.
 */
export async function checkShareServer(
  uncRoot: string,
  deps: ServerCheckDeps = {},
): Promise<ServerVerdict> {
  const machine = deps.machine ?? currentMachineIdentity();
  if (isThisMachineShare(uncRoot, machine)) return 'this-machine';
  const server = serverOf(uncRoot);
  if (server === undefined) return 'unresolvable';
  const host = server.toLowerCase().replace(/\.$/, '');
  // An address literal was fully judged above.
  if (canonicalIp(host) !== undefined) return 'remote';

  let answers: ReadonlyArray<{ address: string }> | undefined;
  try {
    answers = await withTimeout(
      (deps.lookup ?? systemLookup)(host),
      deps.timeoutMs ?? SERVER_LOOKUP_TIMEOUT_MS,
    );
  } catch {
    return 'unresolvable';
  }
  if (answers === undefined || answers.length === 0) return 'unresolvable';
  const own = new Set(machine.addresses.map(canonicalIp).filter((a) => a !== undefined));
  for (const { address } of answers) {
    const ip = canonicalIp(address);
    // Not an address we can judge: fail closed.
    if (ip === undefined) return 'this-machine';
    if (isLoopbackIp(ip) || own.has(ip)) return 'this-machine';
  }
  return 'remote';
}
