import dns from 'node:dns/promises';
import net from 'node:net';

/*
 * Which addresses the server may connect to. Camera addresses are typed in by hand, so without
 * this check the panel could be used to reach the server's own network: its cloud metadata
 * service, databases or other internal machines.
 */

export type NetworkPolicy =
  /** The hosted website: public internet addresses only. */
  | 'public'
  /** Your own computer, or a server at the site: also the local network and carrier (4G) networks. */
  | 'site'
  /** Tests only: the machine itself. */
  | 'loopback';

type Family = 'ipv4' | 'ipv6';

/** One list per family: Node's BlockList would otherwise let "::ffff:0:0/96" match every IPv4 address. */
const list = (ranges: [string, number, Family][]) => {
  const blocked = { ipv4: new net.BlockList(), ipv6: new net.BlockList() };
  for (const [address, prefix, family] of ranges) blocked[family].addSubnet(address, prefix, family);
  return { check: (address: string, family: Family) => blocked[family].check(address, family) };
};

/** Local and carrier networks: reachable from your own computer, never from the hosted website. */
const PRIVATE = list([
  ['10.0.0.0', 8, 'ipv4'],
  ['172.16.0.0', 12, 'ipv4'],
  ['192.168.0.0', 16, 'ipv4'],
  ['100.64.0.0', 10, 'ipv4'],
  ['fc00::', 7, 'ipv6']
]);

/** Never allowed: this machine, link-local (cloud metadata), multicast, reserved and translated ranges. */
const FORBIDDEN = list([
  ['0.0.0.0', 8, 'ipv4'],
  ['127.0.0.0', 8, 'ipv4'],
  ['169.254.0.0', 16, 'ipv4'],
  ['192.0.0.0', 24, 'ipv4'],
  ['192.0.2.0', 24, 'ipv4'],
  ['192.88.99.0', 24, 'ipv4'],
  ['198.18.0.0', 15, 'ipv4'],
  ['198.51.100.0', 24, 'ipv4'],
  ['203.0.113.0', 24, 'ipv4'],
  ['224.0.0.0', 4, 'ipv4'],
  ['240.0.0.0', 4, 'ipv4'],
  ['::', 96, 'ipv6'],
  ['::ffff:0:0', 96, 'ipv6'],
  ['64:ff9b::', 96, 'ipv6'],
  ['64:ff9b:1::', 48, 'ipv6'],
  ['100::', 64, 'ipv6'],
  ['2001::', 32, 'ipv6'],
  ['2001:db8::', 32, 'ipv6'],
  ['2002::', 16, 'ipv6'],
  ['fe80::', 10, 'ipv6'],
  ['fec0::', 10, 'ipv6'],
  ['ff00::', 8, 'ipv6']
]);

/** Ports that are never a camera's: mail, remote login, file sharing and databases. */
const FORBIDDEN_PORTS = new Set([
  7, 9, 13, 19, 21, 22, 23, 25, 42, 53, 69, 79, 110, 111, 119, 135, 137, 138, 139, 143, 161, 179, 389, 445, 465, 512, 513, 514, 587, 636, 873, 993,
  995, 1433, 1521, 2049, 2375, 2376, 2379, 3306, 3389, 5432, 5900, 5984, 6379, 6443, 9200, 9300, 10250, 11211, 27017
]);

/** A connection problem explained for the person setting up the camera. */
export class CameraError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export function addressAllowed(address: string, policy: NetworkPolicy): boolean {
  const version = net.isIP(address);
  if (version === 0) return false;
  const family = version === 4 ? 'ipv4' : 'ipv6';
  if (policy === 'loopback' && (address === '127.0.0.1' || address === '::1')) return true;
  if (FORBIDDEN.check(address, family)) return false;
  if (PRIVATE.check(address, family)) return policy === 'site';
  // Outside the ranges above, IPv6 is only used on the internet within 2000::/3.
  return version === 4 || /^[23]/.test(address);
}

export function assertPort(port: number): void {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new CameraError('bad-port', 'The port must be between 1 and 65535.');
  if (FORBIDDEN_PORTS.has(port)) throw new CameraError('bad-port', `Port ${port} is not a camera port.`);
}

const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/i;

/** An IP address or domain name, exactly as it would be dialled. Rejects ports, paths and odd spellings such as "0x7f.1". */
export function normaliseHost(input: string): string {
  const host = input.trim().replace(/^\[(.*)\]$/, '$1').toLowerCase();
  if (net.isIP(host) !== 0 && !host.includes('%')) return host;
  if (HOSTNAME.test(host)) return host;
  throw new CameraError('bad-host', 'Enter just the IP address (like 203.0.114.20) or domain name, without http:// or a port.');
}

/**
 * Looks the host up once and returns the one address to connect to. Connecting to this address,
 * rather than the name, stops a domain from resolving to something else after the check.
 */
export async function resolveHost(host: string, policy: NetworkPolicy): Promise<string> {
  const name = normaliseHost(host);
  let addresses: string[];
  if (net.isIP(name)) {
    addresses = [name];
  } else {
    try {
      addresses = (await dns.lookup(name, { all: true, verbatim: true })).map((entry) => entry.address);
    } catch {
      throw new CameraError('not-found', 'That domain name could not be found. Check the spelling.');
    }
  }
  // Every address must be acceptable: one bad answer among good ones is how checks get bypassed.
  if (addresses.length === 0 || !addresses.every((address) => addressAllowed(address, policy))) {
    throw new CameraError(
      'private-address',
      policy === 'public'
        ? 'This is a local or reserved address, which the website cannot reach. Use the camera’s public address.'
        : 'This address is reserved and cannot be a camera.'
    );
  }
  return addresses[0];
}
