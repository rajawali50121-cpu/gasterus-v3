# Railway configuration and change safety

## Verified target

The connected Railway project is `gasterus`, environment `staging`. The currently inspected staging topology is:

- `gasterus-api`: application API.
- `gasterus-soccer-worker`: existing supervisor for Soccer API v4, optional Odds Comparison Regular v1 feed, internal pricing and settlement workers.
- `gasterus-redis`: shared cache, queue, lock, pacing and quota service.

Supabase PostgreSQL is the operational database target. Cloudflare Pages serves the frontend. This file is a safety policy, not executable Railway configuration or proof that production matches staging.

## Source of truth

- GitHub is the source of truth for application code and reviewed deployment changes.
- Railway's live environment is the source of truth for deployed service configuration and environment variables.
- Supabase is the source of truth for the operational PostgreSQL data and ledger.
- Do not infer production configuration from staging deployment status.

## Infrastructure-as-code safety

There is no checked-in Railway IaC file. Do not run `railway config plan` or `railway config apply` until a fresh configuration has been pulled from the intended Railway project, reviewed against the complete live inventory, and approved.

Before any IaC apply:

1. Confirm project `gasterus` and the intended environment explicitly.
2. Pull live configuration into a separate review branch.
3. Reconcile every service, source branch, region, replica, variable reference, domain, volume and private-network link.
4. Inspect every planned create/update/delete.
5. Reject any plan that unexpectedly removes or recreates a live database, volume, service or domain.

Never use an old project snapshot or an unreviewed plan to mutate live resources. Do not change production DNS, production domains, financial switches, database contents or deployment targets as part of staging cleanup.
