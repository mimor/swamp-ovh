# OVH

The language of `@mimor/ovh`, a swamp extension that manages the domains and DNS
zones of an [OVHcloud](https://www.ovhcloud.com) account.

## Language

**Account**: One OVHcloud customer account, in one region. _Avoid_: tenant,
nichandle

**Domain**: A domain name the account has registered or transferred to OVH. It
has an expiry, a transfer lock and name servers. _Avoid_: domain service, site

**Zone**: The DNS zone OVH hosts for a name, with its records. A domain can
exist without a zone at OVH, and a zone without a domain. _Avoid_: DNS, domain

**Record**: One line of a zone: a subdomain, a type, a target and a TTL.
_Avoid_: entry, resource record

**Subdomain**: The part of a record's name below the zone. Empty, or `@`, for
the name of the zone itself. _Avoid_: host, label, prefix

**Target**: The value of a record, such as an address or a host name. _Avoid_:
value, content, data

**Set**: Every record of one subdomain and one type. `replaceSets` works on
whole sets. _Avoid_: RRset, group

**Selector**: What picks records to delete: a subdomain and a type, and a target
to narrow it to one value. _Avoid_: filter, pattern

**Plan**: The creates, updates and deletes a change would make, worked out
without making them. _Avoid_: diff, preview

**Refresh**: Asking OVH to publish the records of a zone to its name servers.
Changes to records are not served before it. _Avoid_: apply, deploy, reload

**Transfer lock**: What keeps a domain from being transferred to another
registrar. _Avoid_: registrar lock, protection

**Consumer key**: The secret that says what the account lets an application
call. It carries the access rules. _Avoid_: token, API key

**Application key** and **application secret**: The pair that identifies the
application making the calls. _Avoid_: client id, API key
