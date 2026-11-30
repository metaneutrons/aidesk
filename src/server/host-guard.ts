import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { hostRefused } from "../domain/hosts";
const resolveTimeout = 5_000;
// Whether a host may be used by a connection: a name is resolved and every
// address it resolves to has to be allowed, so a name that points at the
// machine itself or at the link-local range is refused as well. A name that does
// not resolve is refused. The check is made when a connection is saved and when
// it is tested; an address that changes after that is caught by the next test.
export type HostVerdict = "allowed" | "refused" | "unresolved";
export interface HostResolution {
  verdict: HostVerdict;
  addresses: { address: string; family: number }[];
}
function publicAddress(address: string): boolean {
  const plain = address.replace(/^::ffff:/i, "");
  if (isIP(plain) === 4) {
    const octets = plain.split(".").map(Number);
    if (
      octets.length !== 4 ||
      octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)
    )
      return false;
    const [a = 0, b = 0, c = 0] = octets;
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 0 || b === 168)) ||
      (a === 192 && b === 88 && c === 99) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113) ||
      a >= 224
    );
  }
  if (isIP(plain) === 6) {
    let normalized: string;
    try {
      normalized = new URL(`http://[${plain}]`).hostname.replace(/^\[|\]$/g, "").toLowerCase();
    } catch {
      return false;
    }
    // Only global unicast addresses are usable as a Web Push endpoint. This
    // excludes loopback, link-local, ULA, multicast, mapped and reserved ranges.
    if (!/^2[0-9a-f]{3}:/.test(normalized)) return false;
    const [first = "", second = ""] = normalized.split(":");
    if (first === "2001" && Number.parseInt(second || "0", 16) <= 0x01ff) return false;
    if (first === "2002") return false;
    return !normalized.startsWith("2001:db8:") && !normalized.startsWith("2001:0db8:");
  }
  return false;
}
export async function resolveHost(
  host: string,
  options: { publicOnly?: boolean } = {},
): Promise<HostResolution> {
  if (hostRefused(host)) return { verdict: "refused", addresses: [] };
  const literal = host.replace(/^\[|\]$/g, "");
  const version = isIP(literal);
  if (version !== 0) {
    if (options.publicOnly && !publicAddress(literal)) return { verdict: "refused", addresses: [] };
    return { verdict: "allowed", addresses: [{ address: literal, family: version }] };
  }
  let addresses: { address: string; family: number }[];
  try {
    addresses = await Promise.race([
      lookup(host, { all: true }),
      new Promise<never>((_, reject) => {
        setTimeout(() => {
          reject(new Error("timeout"));
        }, resolveTimeout).unref();
      }),
    ]);
  } catch {
    return { verdict: "unresolved", addresses: [] };
  }
  if (addresses.length === 0) return { verdict: "unresolved", addresses: [] };
  const refused = addresses.some(
    (entry) => hostRefused(entry.address) || (options.publicOnly && !publicAddress(entry.address)),
  );
  return { verdict: refused ? "refused" : "allowed", addresses };
}
export async function checkHost(host: string): Promise<HostVerdict> {
  return (await resolveHost(host)).verdict;
}
// Whether this is the development stack, which may use plain and local endpoints
// that a production stack refuses.
export const developmentStack = () =>
  process.env.NODE_ENV === "development" && process.env.DEV_BOOTSTRAP === "true";
