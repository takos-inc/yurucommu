# Yurucommu Single-Owner Model

Yurucommu is personal social software deployed by an individual for their own use. Each instance has one human owner; multi-owner shared registration is explicitly out of scope for Yurucommu (this premise applies to Yurucommu and does not constrain Yurumeet).

## Authentication & Data Boundaries

| Subject | Current Boundary | Relationship to Ownership |
| --- | --- | --- |
| Root owner | Local actor with `role=owner`; signs in via configured password or pinned OIDC subject | The single human owner of the instance |
| Subaccount | `role=member` with `ownerActorApId` pointing to the root owner; created only by the owner and switchable only within that root scope | Purpose-specific profile belonging to the same owner, not another owner |
| Explicitly allowlisted external subject | Shared core allowlist is empty by default; allowlisted subjects are stored as unlinked `member` actors | Neither instance owner nor subaccount; cannot manage instance settings or add owner profiles |
| Remote actor | Stored in `actor_cache`; federation traffic never creates local actors or sessions | External peer on another instance with no local ownership privileges |
| Community owner | Scoped to `community_members` permissions | Does not create additional instance owners |

Public posts and profiles follow public visibility; DMs, limited-visibility posts, and private media enforce strict authorization boundaries. Remote peers are never escalated to local sessions or root ownership. Infrastructure custody (database and object storage) is distinct from actor attribution on posts and uploads.

## Initial Personal Deployment

The operator supplies their own authentication credential, `ENCRYPTION_KEY`, and `YURUCOMMU_SESSION_HASH_SALT`:

- **Password auth**: If no owner exists yet, the first successful sign-in creates the single root owner; subsequent logins authenticate that owner.
- **OIDC auth**: Pin the owner subject (`OIDC_OWNER_SUB` / `takosumi_accounts_owner_sub`) or rely on a signed Takosumi `app_role = "owner"` claim. An explicit unpinned-claim escape hatch (`ALLOW_UNPINNED_OWNER_CLAIM=true`) is disabled by default and should never be enabled on public managed installs.
- **Updates**: Preserve secrets and existing data across upgrades; never add shared multi-user registration flows.

## Qualification Evidence Criteria

1. Self-deployment onto an empty runtime store creates exactly one owner on first valid sign-in.
2. Re-login, concurrent first-claim attempts, subaccount creation, and external allowlisted logins never create a second root owner.
3. Subaccount membership and profile switching stay strictly within the single root owner's scope.
4. Remote peers never gain local sessions or owner privileges while exchanging public/private posts, DMs, and media.
5. Upgrades and restores preserve owner identity, subaccounts, content, and secret bindings.

Local artifact smokes verify password onboarding (PBKDF2 and bootstrap token, cookie and mobile Bearer) on an empty migrated native D1 database, confirming single-owner creation, re-login, subaccount creation, and scoped switching. Public-environment self-deployment, live OIDC, concurrent first-claim races, real external federation, and live upgrade/restore drills remain separate operational evidence.
