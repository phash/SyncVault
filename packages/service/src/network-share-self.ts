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
// Pure string logic plus the machine's names — no lookup, no network I/O.
// ---------------------------------------------------------------------------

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

/** The canonical form of an IP literal (`[…]` for IPv6), or undefined for a name. */
function canonicalIp(host: string): string | undefined {
  const lower = host.toLowerCase();
  if (lower.endsWith(IPV6_LITERAL)) {
    // Windows' UNC spelling of IPv6: `-` for `:`, `s` for the `%` of a scope.
    const literal = lower.slice(0, -IPV6_LITERAL.length).replace(/-/g, ':').split('s')[0] ?? '';
    return parseHost(`[${literal}]`);
  }
  if (lower.includes(':')) return parseHost(`[${lower.split('%')[0] ?? ''}]`);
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
