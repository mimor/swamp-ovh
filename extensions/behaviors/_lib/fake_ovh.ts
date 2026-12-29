// A stand-in for the OVH API, holding zones and domains in memory, so the
// behaviors can be tested end to end without an account. Only the tests import
// it, so it is not part of what the behaviors bundle.
import { type Fetch, OvhClient } from "./client.ts";
import type { ZoneRecord } from "./dns_plan.ts";

/** A record as OVH holds it: the TTL of a record on the zone default may be null. */
type FakeRecord = Omit<ZoneRecord, "zone" | "ttl"> & { ttl: number | null };

/** Calls the fake answered, as "METHOD /path", in order. */
export type FakeOvh = {
  client: OvhClient;
  calls: string[];
  /** The body of each call that had one, in order. */
  bodies: { call: string; body: unknown }[];
  zones: Map<string, (FakeRecord & { zone: string })[]>;
  domains: Map<string, Record<string, unknown>>;
  serviceInfos: Map<string, Record<string, unknown>>;
  refreshed: string[];
  /** Make the next call matching "METHOD /path-prefix" fail with a 500. */
  failNext: (match: string) => void;
};

/** A fake OVH account with the given zones and domains. */
export function fakeOvh(seed: {
  zones?: Record<string, FakeRecord[]>;
  domains?: Record<string, Record<string, unknown>>;
} = {}): FakeOvh {
  const zones = new Map<string, (FakeRecord & { zone: string })[]>(
    Object.entries(seed.zones ?? {}).map((
      [z, rs],
    ) => [z, rs.map((r) => ({ ...r, zone: z }))]),
  );
  const domains = new Map(Object.entries(seed.domains ?? {}));
  const serviceInfos = new Map<string, Record<string, unknown>>(
    [...domains.keys()].map((d) => [d, {
      renew: {
        automatic: true,
        deleteAtExpiration: false,
        forced: false,
        manualPayment: false,
        period: 12,
      },
    }]),
  );
  const calls: string[] = [];
  const bodies: { call: string; body: unknown }[] = [];
  const refreshed: string[] = [];
  const failures: string[] = [];
  let nextId = 1000;

  const json = (body: unknown, status = 200) =>
    new Response(body === undefined ? "" : JSON.stringify(body), { status });

  const fetch: Fetch = (url, init) => {
    const u = new URL(url);
    const path = decodeURIComponent(u.pathname.replace(/^\/1\.0/, ""));
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    if (path === "/auth/time") {
      return Promise.resolve(
        new Response(String(Math.floor(Date.now() / 1000))),
      );
    }
    calls.push(`${method} ${path}`);
    if (body !== undefined) bodies.push({ call: `${method} ${path}`, body });
    const f = failures.findIndex((m) => `${method} ${path}`.startsWith(m));
    if (f >= 0) {
      failures.splice(f, 1);
      return Promise.resolve(
        json({
          message: "Internal error",
          class: "Server::InternalServerError",
        }, 500),
      );
    }
    const notFound = () =>
      json({ message: "not found", class: "Client::NotFound" }, 404);
    let m: RegExpMatchArray | null;

    if (method === "GET" && path === "/domain/zone") {
      return Promise.resolve(json([...zones.keys()]));
    }
    if ((m = path.match(/^\/domain\/zone\/([^/]+)(\/.*)?$/))) {
      const zone = m[1];
      const rest = m[2] ?? "";
      const records = zones.get(zone);
      if (!records) return Promise.resolve(notFound());
      if (method === "GET" && rest === "") {
        return Promise.resolve(json({
          name: zone,
          nameServers: ["dns1.example.net", "ns1.example.net"],
          dnssecSupported: true,
          dnssecActivated: false,
          hasDnsAnycast: false,
          lastUpdate: null,
        }));
      }
      if (method === "GET" && rest === "/export") {
        return Promise.resolve(json(`$ORIGIN ${zone}.\n`));
      }
      if (method === "POST" && rest === "/refresh") {
        refreshed.push(zone);
        return Promise.resolve(json(undefined));
      }
      if (rest === "/record" && method === "GET") {
        const sub = u.searchParams.get("subDomain");
        const type = u.searchParams.get("fieldType");
        return Promise.resolve(json(
          records
            .filter((r) =>
              (sub === null || r.subDomain === sub) &&
              (type === null || r.fieldType === type)
            )
            .map((r) => r.id),
        ));
      }
      if (rest === "/record" && method === "POST") {
        const rec = {
          id: nextId++,
          zone,
          subDomain: body.subDomain ?? "",
          fieldType: body.fieldType,
          target: body.target,
          ttl: body.ttl ?? null,
        };
        records.push(rec);
        return Promise.resolve(json(rec));
      }
      if ((m = rest.match(/^\/record\/(\d+)$/))) {
        const id = Number(m[1]);
        const i = records.findIndex((r) => r.id === id);
        if (i < 0) return Promise.resolve(notFound());
        if (method === "GET") return Promise.resolve(json(records[i]));
        if (method === "PUT") {
          records[i] = { ...records[i], ...body };
          return Promise.resolve(json(undefined));
        }
        if (method === "DELETE") {
          records.splice(i, 1);
          return Promise.resolve(json(undefined));
        }
      }
    }

    if (method === "GET" && path === "/domain") {
      return Promise.resolve(json([...domains.keys()]));
    }
    if ((m = path.match(/^\/domain\/([^/]+)(\/.*)?$/))) {
      const name = m[1];
      const rest = m[2] ?? "";
      const d = domains.get(name);
      if (!d) return Promise.resolve(notFound());
      if (rest === "" && method === "GET") return Promise.resolve(json(d));
      if (rest === "" && method === "PUT") {
        domains.set(name, { ...d, ...body });
        return Promise.resolve(json(domains.get(name)));
      }
      if (rest === "/serviceInfos" && method === "GET") {
        return Promise.resolve(json(serviceInfos.get(name)));
      }
      if (rest === "/serviceInfos" && method === "PUT") {
        // As the live API did on 2026-12-29: it refuses to renew a domain that
        // is to be deleted, and marks one for deletion when renewal goes off.
        const { automatic, deleteAtExpiration } = body.renew;
        if (automatic && deleteAtExpiration) {
          return Promise.resolve(
            json({ message: "Arguments conflicting" }, 400),
          );
        }
        serviceInfos.set(name, {
          ...serviceInfos.get(name),
          renew: { ...body.renew, deleteAtExpiration: !automatic },
        });
        return Promise.resolve(json(undefined));
      }
      if (rest === "/nameServers/update" && method === "POST") {
        domains.set(name, {
          ...d,
          nameServerType: "external",
          nameServers: body.nameServers.map((
            ns: { host: string },
            i: number,
          ) => ({
            id: i + 1,
            nameServer: ns.host,
            ipv4: null,
            ipv6: null,
            nameServerType: "external",
          })),
        });
        return Promise.resolve(
          json({ id: 42, status: "todo", function: "DomainDnsUpdate" }),
        );
      }
    }
    return Promise.resolve(
      json({ message: `no fake for ${method} ${path}` }, 400),
    );
  };

  const client = new OvhClient(
    {
      endpoint: "ovh-eu",
      applicationKey: "ak",
      applicationSecret: "as",
      consumerKey: "ck",
    },
    { fetch },
  );
  return {
    client,
    calls,
    bodies,
    zones,
    domains,
    serviceInfos,
    refreshed,
    failNext: (match) => failures.push(match),
  };
}
