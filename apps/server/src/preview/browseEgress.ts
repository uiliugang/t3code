import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as NodeDns from "node:dns";
import * as NodeDnsPromises from "node:dns/promises";
import * as NodeNet from "node:net";

// A raw tunnel cannot distinguish HTTP from other protocols on the same port.
const webPorts = new Set([80, 443, 3000, 4200, 5173, 8000, 8080, 8443]);
const blocked = new NodeNet.BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["192.0.0.0", 24],
  ["198.18.0.0", 15],
  ["224.0.0.0", 3],
] as const) {
  blocked.addSubnet(network, prefix, "ipv4");
}
// Cloud platform services and the local Tailscale service also have non-link-local addresses.
blocked.addAddress("100.100.100.200");
blocked.addAddress("168.63.129.16");
blocked.addAddress("100.100.100.100");
blocked.addAddress("fd7a:115c:a1e0::53", "ipv6");
blocked.addSubnet("fd00:ec2::", 32, "ipv6");
blocked.addSubnet("fd20:ce::", 32, "ipv6");

// Only native global unicast and ULA. Excludes IPv4-mapped, compatible and NAT64 addresses.
const unicastV6 = new NodeNet.BlockList();
unicastV6.addSubnet("2000::", 3, "ipv6");
unicastV6.addSubnet("fc00::", 7, "ipv6");
blocked.addSubnet("2001::", 32, "ipv6"); // Teredo
blocked.addSubnet("2002::", 16, "ipv6"); // 6to4

export const BrowseNetwork = Context.Reference<{
  readonly lookup: (host: string) => Promise<NodeDns.LookupAddress[]>;
  readonly connect: typeof NodeSocket.makeNet;
}>("t3/preview/BrowseNetwork", {
  defaultValue: () => ({
    lookup: (host) => NodeDnsPromises.lookup(host, { all: true, verbatim: true }),
    connect: NodeSocket.makeNet,
  }),
});

const isDomain = (host: string) => {
  const name = host.toLowerCase().replace(/\.$/, "");
  return (
    name.length <= 253 &&
    !/(^|\.)(localhost|metadata\.google\.internal)$/.test(name) &&
    name.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
  );
};

export const connectBrowse = Effect.fn("PreviewTunnel.connectBrowse")(function* (
  host: string,
  port: number,
) {
  if (!webPorts.has(port) || host.includes("%")) return;
  const family = NodeNet.isIP(host);
  if (!family && !isDomain(host)) return;
  const network = yield* BrowseNetwork;
  const addresses = family
    ? [{ address: host, family }]
    : yield* Effect.promise(() => network.lookup(host).catch(() => []));
  const first = addresses[0];
  if (!first) return;
  const interfaces = yield* HostProcess.NetworkInterfaces;
  const own = new NodeNet.BlockList();
  for (const entry of Object.values(interfaces()).flat()) {
    if (entry) own.addAddress(entry.address, entry.family === "IPv6" ? "ipv6" : "ipv4");
  }
  for (const { address, family } of addresses) {
    const type = family === 6 ? "ipv6" : "ipv4";
    if (
      address.includes("%") ||
      (family !== 4 && family !== 6) ||
      NodeNet.isIP(address) !== family ||
      (family === 6 && !unicastV6.check(address, type)) ||
      blocked.check(address, type) ||
      own.check(address, type)
    ) {
      return;
    }
  }
  // Give Node's dual-stack fallback the entire checked snapshot without a second DNS lookup.
  const socket = yield* network.connect({
    host: addresses.length === 1 ? first.address : host,
    port,
    autoSelectFamily: true,
    lookup: (_name, options, callback) =>
      options.all ? callback(null, addresses) : callback(null, first.address, first.family),
  });
  // A socket error may contain the target address. Keep it out of the operation span.
  const reader = yield* socket.reader.pipe(Effect.orElseSucceed(() => undefined));
  if (!reader) return;
  return { reader, writer: yield* socket.writer };
});
