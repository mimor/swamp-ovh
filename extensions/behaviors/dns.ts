/**
 * `@mimor/ovh/dns`: read and change the DNS zones an OVHcloud account hosts.
 *
 * Changes are additive by default: `ensureRecords` creates and updates the
 * records it is given and leaves every other record alone. `replaceSets`
 * widens that to the names and types it is given, never further, and
 * `deleteRecords` only removes what it is explicitly pointed at.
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
import {
  DesiredRecordSchema,
  planRecords,
  type RecordPlan,
  RecordSchema,
  RecordSelectorSchema,
  selectRecords,
  sortRecords,
  type ZoneRecord,
} from "./_lib/dns_plan.ts";

/** How many record reads run at once. */
const CONCURRENCY = 8;

const GlobalArgsSchema = OvhCredentialsSchema;

const ZoneSchema = z.object({
  name: z.string().describe("Zone name, such as example.com"),
  nameServers: z.array(z.string()).describe(
    "Name servers OVH serves the zone from",
  ),
  dnssecSupported: z.boolean(),
  dnssecActivated: z.boolean().optional(),
  hasDnsAnycast: z.boolean(),
  lastUpdate: z.string().nullable().optional(),
  syncedAt: z.string(),
});

const RecordsSchema = z.object({
  zone: z.string().describe("Zone name"),
  count: z.number().describe("Number of records"),
  records: z.array(RecordSchema),
  syncedAt: z.string(),
});

const ChangeSchema = z.object({
  zone: z.string(),
  operation: z.enum(["ensureRecords", "deleteRecords"]),
  dryRun: z.boolean(),
  status: z.enum(["planned", "applied", "unchanged", "partial"]),
  created: z.array(
    RecordSchema.partial({ id: true, zone: true, ttl: true }),
  ).describe(
    "Records created; a planned one has no id yet, and no ttl when it takes the zone default",
  ),
  updated: z.array(
    z.object({ id: z.number(), from: RecordSchema, to: RecordSchema }),
  ),
  deleted: z.array(RecordSchema),
  unchangedCount: z.number(),
  refreshed: z.boolean(),
  error: z.string().optional(),
  at: z.string(),
});

/** What OVH answers for a zone (`domain.Zone`); other fields are dropped. */
const OvhZoneSchema = z.object({
  name: z.string(),
  nameServers: z.array(z.string()),
  dnssecSupported: z.boolean(),
  dnssecActivated: z.boolean().optional(),
  hasDnsAnycast: z.boolean(),
  lastUpdate: z.string().nullish(),
});

/** What OVH answers for a record (`domain.zone.Record`). */
const OvhRecordSchema = z.object({
  id: z.number(),
  zone: z.string(),
  subDomain: z.string().nullish(),
  fieldType: z.string(),
  target: z.string(),
  ttl: z.number().nullish(),
});

const ZoneFilterArgs = z.object({
  zones: z.array(z.string()).optional()
    .describe("Zones to include; omit for every zone on the account"),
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
  createFileWriter: (
    spec: string,
    name: string,
  ) => { writeText: (text: string) => Promise<Handle> };
  logger: {
    info: (msg: string, props?: Record<string, unknown>) => void;
    warning: (msg: string, props?: Record<string, unknown>) => void;
  };
};

/** The client a method uses; tests pass `_client` to stand in for OVH. */
type ClientArg = { _client?: OvhClient };

function clientFor(args: ClientArg, context: Context): OvhClient {
  return args._client ??
    new OvhClient(context.globalArgs, { signal: context.signal });
}

/** The account's zones, narrowed to `only` when given; unknown names fail. */
export async function zoneNames(
  client: OvhClient,
  only?: readonly string[],
): Promise<string[]> {
  const all = expectShape(
    z.array(z.string()),
    await client.get("/domain/zone"),
    "GET /domain/zone",
  );
  if (!only || only.length === 0) return [...all].sort();
  const lower = new Map(all.map((z) => [z.toLowerCase(), z]));
  const found = only.map((z) => {
    const name = lower.get(z.toLowerCase());
    if (!name) {
      throw new Error(
        `The account hosts no zone ${z}. It hosts: ${all.join(", ") || "none"}`,
      );
    }
    return name;
  });
  return [...new Set(found)];
}

/**
 * A record with exactly the fields the `records` resource stores. OVH may
 * leave `subDomain` and `ttl` null: the apex is "" and the zone default 0.
 */
export function toZoneRecord(
  r: z.infer<typeof OvhRecordSchema>,
): ZoneRecord {
  return {
    id: r.id,
    zone: r.zone,
    subDomain: r.subDomain ?? "",
    fieldType: r.fieldType,
    target: r.target,
    ttl: r.ttl ?? 0,
  };
}

/** Every record of a zone, read one by one as the OVH API requires. */
export async function readRecords(
  client: OvhClient,
  zone: string,
  filter: { subDomain?: string; fieldType?: string } = {},
): Promise<ZoneRecord[]> {
  const path = `/domain/zone/${seg(zone)}/record`;
  const ids = expectShape(
    z.array(z.number()),
    await client.get(path, filter),
    `GET ${path}`,
  );
  const records = await mapLimit(
    ids,
    CONCURRENCY,
    async (id) =>
      toZoneRecord(
        expectShape(
          OvhRecordSchema,
          await client.get(`${path}/${id}`),
          `GET ${path}/${id}`,
        ),
      ),
  );
  return sortRecords(records);
}

async function writeRecords(
  context: Context,
  zone: string,
  records: ZoneRecord[],
): Promise<Handle> {
  return await context.writeResource("records", `records-${zone}`, {
    zone,
    count: records.length,
    records,
    syncedAt: new Date().toISOString(),
  });
}

/**
 * Apply a plan in the order that keeps a name resolving: updates first, then
 * creates, then deletes. Stops at the first failure and reports what was done.
 */
export async function applyPlan(
  client: OvhClient,
  zone: string,
  plan: RecordPlan,
): Promise<{
  created: ZoneRecord[];
  updated: RecordPlan["update"];
  deleted: ZoneRecord[];
  error?: string;
}> {
  const done = {
    created: [] as ZoneRecord[],
    updated: [] as RecordPlan["update"],
    deleted: [] as ZoneRecord[],
  };
  const base = `/domain/zone/${seg(zone)}/record`;
  try {
    for (const u of plan.update) {
      await client.put(`${base}/${u.id}`, u.to);
      done.updated.push(u);
    }
    for (const c of plan.create) {
      done.created.push(
        toZoneRecord(
          expectShape(
            OvhRecordSchema,
            await client.post(base, c),
            `POST ${base}`,
          ),
        ),
      );
    }
    for (const d of plan.delete) {
      await client.delete(`${base}/${d.id}`);
      done.deleted.push(d);
    }
    return done;
  } catch (e) {
    return { ...done, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Ask OVH to publish the zone's changes to its name servers. */
async function refresh(client: OvhClient, zone: string): Promise<void> {
  await client.post(`/domain/zone/${seg(zone)}/refresh`);
}

/** Behavior type for the DNS zones of an OVHcloud account. */
export const behavior = {
  type: "@mimor/ovh/dns",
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
    zone: {
      description: "A DNS zone hosted at OVH, one per zone (zone-<name>)",
      schema: ZoneSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    records: {
      description: "Every record of a zone, one per zone (records-<name>)",
      schema: RecordsSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    change: {
      description: "What a change to a zone did or would do (change-<name>)",
      schema: ChangeSchema,
      lifetime: "infinite",
      garbageCollection: 50,
    },
  },
  files: {
    zonefile: {
      description: "A zone exported in BIND format (zonefile-<name>)",
      contentType: "text/plain",
      lifetime: "infinite",
      garbageCollection: 20,
    },
  },
  methods: {
    listZones: {
      description:
        "Record every zone on the account, or the ones named, with its name servers",
      arguments: ZoneFilterArgs,
      execute: async (
        args: z.infer<typeof ZoneFilterArgs> & ClientArg,
        context: Context,
      ) => {
        const client = clientFor(args, context);
        const names = await zoneNames(client, args.zones);
        const zones = await mapLimit(
          names,
          CONCURRENCY,
          async (name) =>
            expectShape(
              OvhZoneSchema,
              await client.get(`/domain/zone/${seg(name)}`),
              `GET /domain/zone/${seg(name)}`,
            ),
        );
        const syncedAt = new Date().toISOString();
        const handles: Handle[] = [];
        for (const zone of zones) {
          handles.push(
            await context.writeResource("zone", `zone-${zone.name}`, {
              name: zone.name,
              nameServers: zone.nameServers,
              dnssecSupported: zone.dnssecSupported,
              dnssecActivated: zone.dnssecActivated,
              hasDnsAnycast: zone.hasDnsAnycast,
              lastUpdate: zone.lastUpdate ?? null,
              syncedAt,
            }),
          );
        }
        context.logger.info("Recorded {count} zone(s)", {
          count: handles.length,
        });
        return { dataHandles: handles };
      },
    },

    syncRecords: {
      description: "Record every record of every zone, or of the zones named",
      arguments: ZoneFilterArgs,
      execute: async (
        args: z.infer<typeof ZoneFilterArgs> & ClientArg,
        context: Context,
      ) => {
        const client = clientFor(args, context);
        const names = await zoneNames(client, args.zones);
        const handles: Handle[] = [];
        let count = 0;
        for (const zone of names) {
          const records = await readRecords(client, zone);
          count += records.length;
          handles.push(await writeRecords(context, zone, records));
        }
        context.logger.info("Recorded {records} record(s) of {zones} zone(s)", {
          records: count,
          zones: names.length,
        });
        return { dataHandles: handles };
      },
    },

    exportZone: {
      description:
        "Save a zone in BIND zone-file format, as a backup or for review",
      arguments: z.object({ zone: z.string().describe("Zone to export") }),
      execute: async (args: { zone: string } & ClientArg, context: Context) => {
        const client = clientFor(args, context);
        const [zone] = await zoneNames(client, [args.zone]);
        const text = expectShape(
          z.string(),
          await client.get(`/domain/zone/${seg(zone)}/export`),
          `GET /domain/zone/${seg(zone)}/export`,
        );
        const handle = await context.createFileWriter(
          "zonefile",
          `zonefile-${zone}`,
        )
          .writeText(text);
        context.logger.info("Exported the zone file of {zone}", { zone });
        return { dataHandles: [handle] };
      },
    },

    ensureRecords: {
      description:
        "Create or update the records given, leaving all others alone; replaceSets also replaces other values of the same name and type",
      arguments: z.object({
        zone: z.string().describe("Zone to change, such as example.com"),
        records: z.array(DesiredRecordSchema).min(1).describe(
          "Records the zone must hold",
        ),
        replaceSets: z.boolean().default(false)
          .describe(
            "Replace other values of each name and type given (e.g. move an A record)",
          ),
        dryRun: z.boolean().default(false).describe(
          "Plan the change without making it",
        ),
      }),
      execute: async (
        args: {
          zone: string;
          records: z.infer<typeof DesiredRecordSchema>[];
          replaceSets?: boolean;
          dryRun?: boolean;
        } & ClientArg,
        context: Context,
      ) => {
        const client = clientFor(args, context);
        const [zone] = await zoneNames(client, [args.zone]);
        const existing = await readRecords(client, zone);
        const plan = planRecords(existing, args.records, {
          replaceSets: args.replaceSets ?? false,
        });
        return await carryOut(client, context, zone, existing, plan, {
          operation: "ensureRecords",
          dryRun: args.dryRun ?? false,
        });
      },
    },

    deleteRecords: {
      description:
        "Delete the records picked by name and type (and value, when given); needs confirm: true",
      arguments: z.object({
        zone: z.string().describe("Zone to change"),
        records: z.array(RecordSelectorSchema).min(1).describe(
          "Records to delete",
        ),
        confirm: z.boolean().default(false)
          .describe("Must be true to delete; without it the method only plans"),
        dryRun: z.boolean().default(false).describe(
          "Plan the deletion without making it",
        ),
      }),
      execute: async (
        args: {
          zone: string;
          records: z.infer<typeof RecordSelectorSchema>[];
          confirm?: boolean;
          dryRun?: boolean;
        } & ClientArg,
        context: Context,
      ) => {
        const client = clientFor(args, context);
        const [zone] = await zoneNames(client, [args.zone]);
        const existing = await readRecords(client, zone);
        const doomed = selectRecords(existing, args.records);
        const plan: RecordPlan = {
          create: [],
          update: [],
          delete: doomed,
          unchanged: existing.filter((r) => !doomed.includes(r)),
        };
        return await carryOut(client, context, zone, existing, plan, {
          operation: "deleteRecords",
          dryRun: (args.dryRun ?? false) || args.confirm !== true,
        });
      },
    },
  },
};

/**
 * Apply a plan (unless dry), refresh the zone, and record what happened. The
 * zone is refreshed with nothing to change too: an earlier run may have
 * changed it and failed to publish that, which OVH does not tell.
 */
async function carryOut(
  client: OvhClient,
  context: Context,
  zone: string,
  existing: ZoneRecord[],
  plan: RecordPlan,
  opts: { operation: "ensureRecords" | "deleteRecords"; dryRun: boolean },
) {
  const at = new Date().toISOString();
  const changes = plan.create.length + plan.update.length + plan.delete.length;
  const base = {
    zone,
    operation: opts.operation,
    dryRun: opts.dryRun,
    unchangedCount: plan.unchanged.length,
    at,
  };
  const toRecord = (u: RecordPlan["update"][number]) => ({
    id: u.id,
    from: u.from,
    to: { ...u.from, ...u.to },
  });

  if (opts.dryRun) {
    context.logger.info(
      "{operation} on {zone}: {changes} change(s) planned, none made",
      { operation: opts.operation, zone, changes },
    );
    const handle = await context.writeResource("change", `change-${zone}`, {
      ...base,
      status: changes === 0 ? "unchanged" : "planned",
      created: plan.create,
      updated: plan.update.map(toRecord),
      deleted: plan.delete,
      refreshed: false,
    });
    const handles = [handle];
    if (changes === 0) {
      handles.push(await writeRecords(context, zone, existing));
    }
    return { dataHandles: handles };
  }

  const done = await applyPlan(client, zone, plan);
  const madeAny =
    done.created.length + done.updated.length + done.deleted.length > 0;
  const publish = madeAny || changes === 0;
  let refreshError: string | undefined;
  if (publish) {
    await refresh(client, zone).catch((e) => {
      refreshError = `zone refresh failed: ${
        e instanceof Error ? e.message : e
      }`;
    });
  }
  const error = [done.error, refreshError].filter(Boolean).join("; ") ||
    undefined;

  const handles = [
    await context.writeResource("change", `change-${zone}`, {
      ...base,
      status: error ? "partial" : changes === 0 ? "unchanged" : "applied",
      created: done.created,
      updated: done.updated.map(toRecord),
      deleted: done.deleted,
      refreshed: publish && !refreshError,
      ...(error ? { error } : {}),
    }),
    await writeRecords(
      context,
      zone,
      changes === 0 ? existing : await readRecords(client, zone),
    ),
  ];
  const counts = {
    operation: opts.operation,
    zone,
    created: done.created.length,
    updated: done.updated.length,
    deleted: done.deleted.length,
  };
  if (error && changes === 0) {
    context.logger.warning(
      "{operation} on {zone} had nothing left to change, but could not refresh the zone",
      counts,
    );
    throw new Error(
      `${opts.operation} on ${zone} had nothing left to change, but the ${error}. Run it again to publish the zone.`,
    );
  }
  if (error) {
    context.logger.warning(
      "{operation} on {zone} stopped part-way after {created} created, {updated} updated, {deleted} deleted",
      counts,
    );
    throw new Error(
      `${opts.operation} on ${zone} stopped part-way: ${error}. The change-${zone} record lists what was applied.`,
    );
  }
  context.logger.info(
    "{operation} on {zone}: {created} created, {updated} updated, {deleted} deleted",
    counts,
  );
  return { dataHandles: handles };
}
