/**
 * `@mimor/ovh/domain`: the domain names an OVHcloud account has registered.
 *
 * Reads each domain's state, expiry, renewal, transfer lock and name servers,
 * and changes the name servers, the transfer lock and automatic renewal. DNS
 * records live in zones; see `@mimor/ovh/dns`.
 *
 * @module
 */
import { z } from "npm:zod@4.6.7";
import {
  expectShape,
  mapLimit,
  OvhClient,
  type OvhCredentials,
  OvhCredentialsSchema,
  seg,
} from "./_lib/client.ts";

/** How many domains are read at once. */
const CONCURRENCY = 4;

const GlobalArgsSchema = OvhCredentialsSchema;

const NameServerSchema = z.object({
  host: z.string().describe("Name server host name"),
  ipv4: z.string().nullable().optional(),
  ipv6: z.string().nullable().optional(),
  type: z.string().optional().describe(
    "OVH's kind of name server, such as hosted, hosting or external",
  ),
});

const DomainSchema = z.object({
  domain: z.string().describe("Domain name, such as example.com"),
  state: z.string().describe("Registry state, ok when all is well"),
  suspensionState: z.string().optional(),
  offer: z.string().optional(),
  expirationDate: z.string().describe("When the registration runs out"),
  renewalDate: z.string().optional(),
  renewalState: z.string().optional().describe(
    "automatic_renew, manual_renew, …",
  ),
  autoRenew: z.boolean().nullable().describe(
    "Whether OVH renews it automatically",
  ),
  manualPayment: z.boolean().nullable().optional().describe(
    "Whether it has to be renewed and paid by hand",
  ),
  deleteAtExpiration: z.boolean().nullable().optional().describe(
    "Whether OVH deletes it when the registration runs out",
  ),
  transferLockStatus: z.string().describe("locked, unlocked, …"),
  nameServerType: z.string().describe(
    "Where the name servers are: hosted or hosting at OVH, external, …",
  ),
  nameServers: z.array(NameServerSchema),
  dnssecState: z.string().optional(),
  dnssecSupported: z.boolean().optional(),
  lastUpdate: z.string().optional(),
  syncedAt: z.string(),
});

const TaskSchema = z.object({
  domain: z.string(),
  action: z.string().describe("What was asked of OVH"),
  taskId: z.number().nullable().describe(
    "OVH task id, for actions that queue one",
  ),
  taskStatus: z.string().nullable(),
  requested: z.record(z.string(), z.unknown()).describe("The change asked for"),
  at: z.string(),
});

type Handle = { name: string };
type Context = {
  globalArgs: OvhCredentials;
  signal?: AbortSignal;
  writeResource: (
    spec: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<Handle>;
  logger: {
    info: (msg: string, props?: Record<string, unknown>) => void;
    warning: (msg: string, props?: Record<string, unknown>) => void;
  };
};
type ClientArg = { _client?: OvhClient };

/** What OVH answers for `GET /domain/{name}` (`domain.DomainService`). */
const OvhDomainSchema = z.object({
  domain: z.string(),
  state: z.string(),
  suspensionState: z.string().nullish(),
  offer: z.string().nullish(),
  expirationDate: z.string(),
  renewalDate: z.string().nullish(),
  renewalState: z.string().nullish(),
  transferLockStatus: z.string(),
  nameServerType: z.string(),
  nameServers: z.array(z.object({
    nameServer: z.string(),
    ipv4: z.string().nullish(),
    ipv6: z.string().nullish(),
    nameServerType: z.string().nullish(),
  })).nullish(),
  dnssecState: z.string().nullish(),
  dnssecSupported: z.boolean().nullish(),
  lastUpdate: z.string().nullish(),
});
type OvhDomain = z.infer<typeof OvhDomainSchema>;

/** What OVH answers for `GET /domain/{name}/serviceInfos` (`services.Service`). */
const ServiceInfosSchema = z.object({
  renew: z.object({
    automatic: z.boolean(),
    deleteAtExpiration: z.boolean(),
    forced: z.boolean(),
    manualPayment: z.boolean().nullish(),
    period: z.number().nullish(),
  }).nullish(),
});
type ServiceInfos = z.infer<typeof ServiceInfosSchema>;

/** What OVH answers when it queues a domain operation (`domain.Task`). */
const OvhTaskSchema = z.object({ id: z.number(), status: z.string() });
type OvhTask = z.infer<typeof OvhTaskSchema>;

function clientFor(args: ClientArg, context: Context): OvhClient {
  return args._client ??
    new OvhClient(context.globalArgs, { signal: context.signal });
}

/** The account's domains, narrowed to `only` when given; unknown names fail. */
export async function domainNames(
  client: OvhClient,
  only?: readonly string[],
): Promise<string[]> {
  const all = expectShape(
    z.array(z.string()),
    await client.get("/domain"),
    "GET /domain",
  );
  if (!only || only.length === 0) return [...all].sort();
  const lower = new Map(all.map((d) => [d.toLowerCase(), d]));
  const found = only.map((d) => {
    const name = lower.get(d.toLowerCase());
    if (!name) {
      throw new Error(
        `The account has no domain ${d}. It has: ${all.join(", ") || "none"}`,
      );
    }
    return name;
  });
  return [...new Set(found)];
}

/** One domain as the `domain` resource stores it. */
export function toDomainRecord(
  d: OvhDomain,
  info: ServiceInfos | null,
  syncedAt: string,
): z.infer<typeof DomainSchema> {
  return {
    domain: d.domain,
    state: d.state,
    suspensionState: d.suspensionState ?? undefined,
    offer: d.offer ?? undefined,
    expirationDate: d.expirationDate,
    renewalDate: d.renewalDate ?? undefined,
    renewalState: d.renewalState ?? undefined,
    autoRenew: info?.renew?.automatic ?? null,
    manualPayment: info?.renew?.manualPayment ?? null,
    deleteAtExpiration: info?.renew?.deleteAtExpiration ?? null,
    transferLockStatus: d.transferLockStatus,
    nameServerType: d.nameServerType,
    nameServers: (d.nameServers ?? []).map((ns) => ({
      host: ns.nameServer,
      ipv4: ns.ipv4 ?? null,
      ipv6: ns.ipv6 ?? null,
      type: ns.nameServerType ?? undefined,
    })),
    dnssecState: d.dnssecState ?? undefined,
    dnssecSupported: d.dnssecSupported ?? undefined,
    lastUpdate: d.lastUpdate ?? undefined,
    syncedAt,
  };
}

async function readDomain(client: OvhClient, name: string) {
  const path = `/domain/${seg(name)}`;
  const [d, info] = await Promise.all([
    client.get(path),
    readServiceInfos(client, name),
  ]);
  return toDomainRecord(
    expectShape(OvhDomainSchema, d, `GET ${path}`),
    info,
    new Date().toISOString(),
  );
}

async function readServiceInfos(
  client: OvhClient,
  name: string,
): Promise<ServiceInfos> {
  const path = `/domain/${seg(name)}/serviceInfos`;
  return expectShape(ServiceInfosSchema, await client.get(path), `GET ${path}`);
}

async function writeDomain(
  context: Context,
  record: z.infer<typeof DomainSchema>,
) {
  return await context.writeResource(
    "domain",
    `domain-${record.domain}`,
    record,
  );
}

async function writeTask(
  context: Context,
  domain: string,
  action: string,
  requested: Record<string, unknown>,
  task: OvhTask | null,
) {
  return await context.writeResource("task", `task-${domain}`, {
    domain,
    action,
    taskId: task?.id ?? null,
    taskStatus: task?.status ?? null,
    requested,
    at: new Date().toISOString(),
  });
}

const DomainArg = z.object({
  domain: z.string().describe("Domain, such as example.com"),
});

/** Behavior type for the domain names of an OVHcloud account. */
export const behavior = {
  type: "@mimor/ovh/domain",
  version: "2026.12.29.2",
  globalArguments: GlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.29.1",
      description: "No change to the global arguments",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.29.2",
      description: "No change to the global arguments",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  resources: {
    domain: {
      description: "A registered domain, one per domain (domain-<name>)",
      schema: DomainSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    task: {
      description: "The last change asked of OVH for a domain (task-<name>)",
      schema: TaskSchema,
      lifetime: "infinite",
      garbageCollection: 50,
    },
  },
  methods: {
    sync: {
      description:
        "Record every domain on the account, or the ones named: state, expiry, renewal, lock, name servers",
      arguments: z.object({
        domains: z.array(z.string()).optional()
          .describe("Domains to include; omit for every domain on the account"),
      }),
      execute: async (
        args: { domains?: string[] } & ClientArg,
        context: Context,
      ) => {
        const client = clientFor(args, context);
        const names = await domainNames(client, args.domains);
        const records = await mapLimit(
          names,
          CONCURRENCY,
          (n) => readDomain(client, n),
        );
        const handles: Handle[] = [];
        for (const r of records) handles.push(await writeDomain(context, r));
        context.logger.info("Recorded {count} domain(s)", {
          count: handles.length,
        });
        return { dataHandles: handles };
      },
    },

    setNameServers: {
      description:
        "Point a domain at other name servers (OVH's own or external); the registry applies it asynchronously",
      arguments: DomainArg.extend({
        nameServers: z.array(z.object({
          host: z.string().min(1).describe(
            "Name server host name, such as ns1.example.net",
          ),
          ip: z.string().optional().describe(
            "Glue IP, only for a name server inside the domain",
          ),
        })).min(2).describe("At least two name servers"),
      }),
      execute: async (
        args:
          & { domain: string; nameServers: { host: string; ip?: string }[] }
          & ClientArg,
        context: Context,
      ) => {
        const client = clientFor(args, context);
        const [domain] = await domainNames(client, [args.domain]);
        // The change is made by now, so an answer of another shape is not
        // an error: the task is then recorded without its id.
        const answer = OvhTaskSchema.safeParse(
          await client.post(
            `/domain/${seg(domain)}/nameServers/update`,
            { nameServers: args.nameServers },
          ),
        );
        const task = answer.success ? answer.data : null;
        const dataHandles = [
          await writeTask(context, domain, "setNameServers", {
            nameServers: args.nameServers,
          }, task),
          await writeDomain(context, await readDomain(client, domain)),
        ];
        context.logger.info(
          "Asked OVH to point {domain} at {count} name servers, task {taskId}",
          { domain, count: args.nameServers.length, taskId: task?.id ?? null },
        );
        return { dataHandles };
      },
    },

    setTransferLock: {
      description:
        "Lock or unlock a domain against transfer to another registrar",
      arguments: DomainArg.extend({
        locked: z.boolean().describe(
          "true to lock, false to unlock for a transfer",
        ),
      }),
      execute: async (
        args: { domain: string; locked: boolean } & ClientArg,
        context: Context,
      ) => {
        const client = clientFor(args, context);
        const [domain] = await domainNames(client, [args.domain]);
        const transferLockStatus = args.locked ? "locked" : "unlocked";
        await client.put(`/domain/${seg(domain)}`, { transferLockStatus });
        const dataHandles = [
          await writeTask(context, domain, "setTransferLock", {
            transferLockStatus,
          }, null),
          await writeDomain(context, await readDomain(client, domain)),
        ];
        context.logger.info("Asked OVH to set {domain} to {status}", {
          domain,
          status: transferLockStatus,
        });
        return { dataHandles };
      },
    },

    setAutoRenew: {
      description:
        "Turn automatic renewal of a domain on or off; OVH may mark a domain for deletion at expiration when it goes off",
      arguments: DomainArg.extend({
        automatic: z.boolean().describe(
          "true to renew automatically, which clears a mark for deletion; false for manual renewal, after which OVH may delete the domain when it expires",
        ),
      }),
      execute: async (
        args: { domain: string; automatic: boolean } & ClientArg,
        context: Context,
      ) => {
        const client = clientFor(args, context);
        const [domain] = await domainNames(client, [args.domain]);
        const info = await readServiceInfos(client, domain);
        // OVH shows a domain as renewed by hand while manualPayment is true,
        // whatever automatic says, so its own control panel sets the two as
        // opposites. It refuses automatic together with deleteAtExpiration,
        // which it sets by itself when automatic renewal goes off.
        const renew = {
          automatic: args.automatic,
          manualPayment: !args.automatic,
          deleteAtExpiration: !args.automatic &&
            (info.renew?.deleteAtExpiration ?? false),
          forced: info.renew?.forced ?? false,
          ...(info.renew?.period != null ? { period: info.renew.period } : {}),
        };
        await client.put(`/domain/${seg(domain)}/serviceInfos`, { renew });
        const task = await writeTask(
          context,
          domain,
          "setAutoRenew",
          { renew },
          null,
        );
        const record = await readDomain(client, domain).catch((cause) => {
          const reason = cause instanceof Error ? cause.message : cause;
          throw new Error(
            `Automatic renewal of ${domain} is now ${
              args.automatic ? "on" : "off"
            }, but the domain could not be read afterwards${
              args.automatic
                ? ""
                : ", and OVH may have marked it for deletion at expiration"
            }. Run sync to see its state. ${reason}`,
            { cause },
          );
        });
        const dataHandles = [task, await writeDomain(context, record)];
        context.logger.info(
          "Set automatic renewal of {domain} to {automatic}",
          {
            domain,
            automatic: args.automatic,
          },
        );
        if (record.deleteAtExpiration) {
          context.logger.warning(
            "OVH will delete {domain} when it expires, on {expirationDate}",
            { domain, expirationDate: record.expirationDate },
          );
        }
        return { dataHandles };
      },
    },
  },
};
