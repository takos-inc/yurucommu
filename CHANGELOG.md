# Changelog

## Unreleased

## 2.5.13 - 2027-01-02

- On Cloudflare Workers, a visitor or another server that disconnects early no
  longer makes the requests of others fail. Requests share some work, such as
  reading the key of an account on another server. When the one that had started
  it left, the others that waited for it failed until Cloudflare replaced that
  Worker instance, so for example posts from that account were not accepted.
- The profile of a person from another server no longer shows a joined line without
  a date.
- Build the Worker from the published Core/API `4.3.9` pair. No migration is
  added. When updating from a version before `2.5.6`, follow the update
  requirements in the `2.5.6` release notes first.

## 2.5.12 - 2027-01-01

- **Update soon if your instance stores its data in Cloudflare D1.** Since
  `2.5.6`, replies from other servers to a post that your instance has were
  not stored: D1 refused the write, and the other server received `503`. They
  are stored again. A reply arrives by itself if the other server is still
  trying to deliver it. Otherwise, its author has to send it again.
- Rejecting a request with many messages from another server works on D1 again.
  It has failed since `2.5.6`.
- The Docker build was not affected.
- Build the Worker from the published Core/API `4.3.8` pair. No migration is
  added. When updating from a version before `2.5.6`, follow the update
  requirements in the `2.5.6` release notes first.

## 2.5.11 - 2027-01-01

- **Update soon if people can deploy apps to your instance with
  `POST /api/apps/:name/deploy`.** A deploy now needs an access token that the
  instance's sign-in service issued to this instance's OIDC client, for a
  person who has an account here. Sign in to the instance with OIDC once before
  the first deploy. The
  [API help](https://yurucommu.com/help/api.html#deploy-app) lists the errors.
- When an account is deleted, the apps it deployed are deleted with it. A
  deploy for an account that is being deleted is refused with `409`. An account
  with more than 500 deployed files takes several passes: repeat the deletion
  until it succeeds, or leave the rest to the hourly clean-up.
- Apps of accounts that were deleted before this update stay online. To remove
  them, read the
  [Core notes on hosted apps](https://github.com/takos-inc/yurucommu-core/blob/v4.3.7/docs/design/durable-account-deletion.md#hosted-apps).
  Copies in browsers and caches can outlive the deletion, for up to an hour, or
  up to a year for files below an app's `assets/` directory.
- The paths, contents and content types of a deploy are all checked before the
  first file is written. If one is invalid, nothing is written.
- If the subject of a person at your sign-in service has characters other than
  letters, digits, `-`, `_`, `.` and `~`, that person can no longer deploy, and
  the apps deployed with it are no longer served. Takosumi Accounts issues no
  such subject.
- The Docker build supports this too. Its file storage still cannot hold a path
  that ends in `.meta.json`, contains `\`, or looks like `./a` or `a//b`. Such a
  deploy fails with `500`, and the files written before it stay.
- Build the Worker from the published Core/API `4.3.7` pair. No migration is
  added. When updating from a version before `2.5.6`, follow the update
  requirements in the `2.5.6` release notes first.

## 2.5.10 - 2027-01-01

- **Update every instance soon.** Edits and deletions of posts and messages now
  reach only the people who could see the original. Replace the running
  version: do not run an older Worker version next to this one.
- When a community is made private, the follows from other servers end. The
  instance sends them nothing more from that community and takes no posts from
  them. The hourly clean-up does the same for communities that are already
  private. If you open the community again, people on other servers have to
  follow it again.
- Copies that other servers already have cannot be taken back.
- Group chat messages are now edited and deleted only in the chat.
- A post to followers or to a community is sent again when its delivery was
  lost. On an instance installed from `deploy/takoform-edge-v2`, this includes
  posts from before `2.5.9` that did not go out.
- The Docker build now runs the regular clean-up at start and then every hour,
  as the other install methods do. It removes expired stories and uploads that
  were never used, and it sends deliveries that a restart interrupted. The
  first run after the update can have more to do than later ones.
- Build the Worker from the published Core/API `4.3.6` pair. No migration is
  added. When updating from a version before `2.5.6`, follow the update
  requirements in the `2.5.6` release notes first.

## 2.5.9 - 2027-01-01

- **Update every instance installed from `deploy/takoform-edge-v2`.** Its
  background delivery did not work. The Host chooses the queue names, but the
  module gave the Worker other names, so the Worker refused every queued
  message. Posts, follows and messages did not reach other servers, community
  posts did not reach member inboxes, and push notifications were not sent.
  Other install methods were not affected.
- To update, apply this version of the module with the same settings. Coming
  from `2.5.8`, only the Worker's settings change; the queues, the database and
  the files stay as they are. When updating from a version before `2.5.6`,
  follow the update requirements in the `2.5.6` release notes first.
- After the update, follows, replies, direct messages and reactions that were
  still waiting for other servers start to go out within about an hour. Posts
  to followers and posts to communities from before the update are not sent
  again, and push notifications that waited longer than about an hour may be
  lost.
- The Worker file and the migrations are the same as in `2.5.8`.

## 2.5.8 - 2027-01-01

- When a handle is released and registered again, the new holder no longer
  receives the previous holder's direct messages, posts addressed to them, or
  community memberships. People who wrote to the previous holder keep that
  conversation as a separate thread.
- Add migration `0044` (former recipient names). It makes the same separation
  once for existing direct messages and followers-only posts, where the stored
  rows prove that they were written to the previous holder. It deletes nothing.
  If a name was registered again before this update and the old rows give no
  such evidence, those rows are left as they are. If you ever recreated an
  account row by hand, read the
  [Core migration guide](https://github.com/takos-inc/yurucommu-core/blob/v4.3.5/migrations/README.md#migration-0044-and-reused-names)
  before applying it.
- Build the Worker from the published Core/API `4.3.5` pair. When updating from
  a version before `2.5.6`, follow the update requirements in the `2.5.6`
  release notes first.

## 2.5.7 - 2026-12-31

- Build the Worker from the published Core/API `4.3.4` pair. No migration is
  added. When updating from a version before `2.5.6`, follow the update
  requirements in the `2.5.6` release notes first.
- Accept signed-in realtime connections only from the app's own origin.
- Stop using the following lists of locked accounts for recommendations. Some
  people see fewer suggestions or lower mutual counts.

## 2.5.6 - 2026-12-31

- **Before updating an instance that already has Takosumi sign-in users**,
  register the original issuer once in its database, as described in the
  [Core migration guide](https://github.com/takos-inc/yurucommu-core/blob/v4.3.2/migrations/README.md).
  Without it, data and current sessions stay intact, but nobody, including the
  owner, can sign in with Takosumi again after signing out. Leave the instance
  on its current version if you cannot verify the original issuer or run that
  statement. New installations need no step.
- **Set `encryption_key` explicitly when using the root OpenTofu module.** It is
  no longer generated. If an earlier version generated it, read that value from
  the existing state and pass the same one; a different key cannot decrypt
  stored data.
- Verify the video processing files when loading them for the first time.
- Limit retained Docker KV data and reject malformed static asset paths.
- Direct users to the app owner if their sign-in provider needs verification.
  An ordinary login failure still offers a manual retry.
- Build the Worker from the published Core/API `4.3.2` pair. The update check
  from the immutable `v2.2.0` Worker keeps existing data; it registers the
  Takosumi issuer as described above.
- Answer `404` for a deleted local account, hide private accounts in the actor
  list from people without a relationship to them, and clear the rows left under
  a freed handle when it is registered again.
- Add seven migrations, `0037` through `0043`. Once `0042` (scoped staged-media
  references) and `0043` (Takosumi sign-in issuer) are applied, do not reactivate a Worker built from
  Core `4.3.0` or earlier on that database; repair forward with a newer version.
- Keep an open conversation, its messages, and its draft in place when the
  contact list refreshes. A conversation with someone outside the list used to
  reload every time.
- Keep profile identities and QR actions usable on small displays.
- Keep the published release and Edge v2 artifact history append-only. The
  next Edge v2 artifact candidate stays outside `release.lock.json` until its
  immutable publication and readback are complete.

## 2.5.4 - 2026-12-09

- Upgrade `deploy/takoform-edge-v1/.terraform.lock.hcl` to `takos-inc/edge`
  `1.0.1` (`~> 1.0`) across all four platforms (`linux_amd64`, `linux_arm64`,
  `darwin_amd64`, `darwin_arm64`) while keeping `hashicorp/random` pinned at
  `3.9.0`.
- Retain the already-published immutable `v2.5.2` Edge `1.0.0` artifact pins
  at `https://yurucommu.com/artifacts/edge-v1/v2.5.2/`; Worker runtime bytes
  and database migrations are unchanged.

## 2.5.3 - 2026-12-09

- Add `deploy/takoform-edge-v1`, a portable Takoform Edge `1.0.0` OpenTofu
  module (`takos-inc/edge` `~> 1.0`) with `apiVersion: "takosumi.com/v2.6"`
  output-backed Accounts OIDC (`originOutput: "launch_url"`), write-only
  runtime secrets, and direct HTTP 200 static artifact staging via
  `bun run deploy -- yurucommu-site`.
- Point `yurucommu.com` install CTAs and `.well-known/tcs.json` to the
  canonical `takos-inc/yurucommu` repository and `deploy/takoform-edge-v1`
  module.
- Retain the already-published immutable `v2.5.2` Edge `1.0.0` artifact pins
  at `https://yurucommu.com/artifacts/edge-v1/v2.5.2/`; database migrations are
  unchanged.

## 2.5.2 - 2026-11-17

- Derive the Cloudflare Worker name from the chosen workers.dev public URL
  when no explicit Worker name is set. Instance storage and queue names keep
  their internal project prefix. Explicit Worker names and account subdomains
  still have to match the public URL. Existing valid deployments, custom
  domains, runtime bytes and database migrations are unchanged.

## 2.5.1 - 2026-11-17

- Let compatible Takosumi installers suggest the standard Cloudflare public
  address from the selected connection and app name. A custom domain remains
  editable, and older installers continue to accept an explicit URL.
- Keep the root module's launch URL empty when workers.dev is disabled and no
  custom domain is configured. Explicit URLs for existing deployments remain
  accepted. Worker runtime and database migrations are unchanged.

## 2.5.0 - 2026-11-17

- The root module no longer advertises an inferred launch URL when it does
  not create a Worker. An explicitly supplied URL for an existing deployment
  is still accepted. For a fresh Takosumi installation on Cloudflare, select
  `deploy/cloudflare`.

- Add `deploy/cloudflare`, a module Takosumi installs straight onto a
  Cloudflare account through a Cloudflare connection, with the official
  `cloudflare/cloudflare` provider and no Takoform Host. Its Worker applies the
  locked schema bundle to its own D1 database before serving, one atomic batch
  per file in the shared `yurucommu_migrations` ledger, opted in by
  `YURUCOMMU_APPLY_BUNDLED_MIGRATIONS=true`. Every other deployment keeps
  managing its schema as before. Migrations are unchanged.

- Use Core/API 4.2.1. A fresh managed install creates its first owner
  again: since 2026-10-29 Takosumi Accounts adds `app_role` to the signed
  `takosumi` ID-token claim, which Core 4.2.0 and earlier refused, so the first
  sign-in was rejected. Existing instances were unaffected. Migrations are
  unchanged.

- Use Core/API 4.2.0. The instance sends standard Web Push itself with a VAPID
  key derived from `ENCRYPTION_KEY`, so browser notifications need no push
  gateway or hand-entered key. The service worker shows Declarative Web Push
  and opens only same-origin pages. The ignored
  `notification_push_web_push_public_key` input and the `VITE_*` build-time
  push fallback are removed; the gateway URL remains for native app pushers.
  Migrations are unchanged (35 files, byte-identical to Core 4.1.15).

## 2.4.1 - 2026-10-11

- Use Core/API 4.1.14, which fixes the authenticated user-recommendations SQL
  path.

## 2.4.0 - 2026-10-11

- Improve timeline, story, notification and direct-message state after account
  changes and acknowledged writes. Preserve drafts and reject stale responses
  that belong to an earlier account or conversation.
- Include native independent-peer Follow/Accept, restricted posts, direct
  messages, retry and signature/actor-binding regression checks. Exercise
  foreign activity IDs and bounded SSRF refusal through the real Worker bundle.
- Use Core/API 4.1.13 for atomic single-owner setup, fail-closed logout,
  media deletion fencing and repaired historical push relations. Fix authenticated
  Follow failures against independent servers.
- Known limitation: optional user recommendations may be empty. User search
  and following a known profile remain available.
- This release targets personal deployments and their basic journeys.
  It does not claim completed GA, production-instance deployment, real-issuer
  qualification or operator-owned historical-data migration. Existing operators
  must preserve their session salt and encryption keys and follow the owning
  upgrade procedure; publishing this release does not change an installation.

## 2.3.0 - 2026-10-03

- Align onboarding, account settings and the install contract with a personal
  deployment owned by one human. Linked profiles are that owner's personas;
  communication peers are not additional instance owners. Require the session
  hash salt and valid password or complete OIDC configuration at the product
  adapters, retaining the exact salt across code updates and rollback.
- Improve feed, story, bookmarks, profile editing, uploads and direct messages:
  preserve acknowledged changes and drafts, fence stale requests after account
  or conversation switches, and maintain ordered DM history and pagination.
  Include native Worker and real-browser regressions for these journeys.
- Qualify immutable v2.2.0 to candidate password and synthetic-OIDC updates and
  code restore in disposable native runtimes. Keep Core/API 4.1.11 and Takoform
  Provider 4.1.0; retain existing release identities and rollback pins.
- This publication does not deploy an instance or migrate existing data. Real
  issuer and secret custody, existing-data update/restore, atomic first-owner
  claims and legacy multiple-owner preservation, published Host installation
  and public federation remain separate qualification requirements. It is not
  a claim that GA or live production verification is complete.
- Existing operators must follow the credential-owner procedure before updating
  an installation whose previous release did not supply the required session
  salt. Keep encryption keys and the new salt unchanged through update/restore.

## 2.2.0 - 2026-09-29

- Publish the stable release the website installs. The source-built Worker ships
  the \`deploy/takoform\` module that pins Takoform Provider \`4.1.0\` with
  Yurucommu core/API \`4.1.11\`, so a fresh install plans against the Forms a
  current Takoserver declares instead of the superseded publisher set.
- Declare one install identity and check it: \`.well-known/tcs.json\` installs
  \`deploy/takoform\`, the website hands installers this release's commit, and
  \`bun run check\` fails when the website pin, the module pin, or the release pin
  disagree (\`scripts/takosumi-install-identity.test.ts\`).
- Existing installations retain their selected release. This release adds no
  in-place upgrade, no state migration, and no existing-media adoption.

## 2.2.0-rc.3 - 2026-09-06

- Prepare the next fresh-install conformance candidate with Takoform Provider
  `4.0.0` and Yurucommu core/API `4.1.7`. The portable lane carries the
  unavailable-cache runtime fix required by hosts that expose no default Cache,
  and the exact source remains tied to the published Core/API pair.
- This prerelease is for explicitly selected new test installations only. It
  makes no staging or production qualification claim. Stable Store selection
  and the website's `v2.1.10` source remain unchanged.
- Existing installations retain their selected release. This candidate adds no
  existing-media adoption/copy, backlog migration, in-place upgrade, or state
  migration support.
- Publish an immutable prerelease tag without advancing latest; keep the prior
  `v2.2.0-rc.2` and `v2.2.0-rc.1` release notes and identities historical and
  untouched.

## 2.2.0-rc.2 - 2026-09-06

- Prepare the next fresh-install conformance candidate with Takoform Provider
  `4.0.0` and Yurucommu core/API `4.1.6`. The portable lane carries the
  published edge.sql transaction-envelope fix, and the exact source was
  verified through the full local OIDC application lifecycle.
- This prerelease is for explicitly selected new test installations only. It
  makes no staging or production qualification claim. Stable Store selection
  and the website's `v2.1.10` source remain unchanged.
- Existing installations retain their selected release. This candidate adds no
  existing-media adoption/copy, backlog migration, in-place upgrade, or state
  migration support.
- Publish an immutable prerelease tag without advancing latest; keep the prior
  `v2.2.0-rc.1` release notes and identity historical and untouched.

## 2.2.0-rc.1 - 2026-09-05

- Publish a fresh-install conformance candidate with Takoform Provider `4.0.0`,
  Yurucommu core/API `4.1.5`, and the complete 15-resource module. MEDIA uses
  the exact Edge ObjectBucket contract, and both delivery queues have consumers.
- Use the explicit `portable` runtime lane and the source-built Worker with its
  unchanged, tracked 28-file SQLite migration bundle.
- This prerelease is for explicitly selected new test installations. Full live
  Store install/plan/apply/runtime/destroy/recovery qualification is not yet
  complete. Stable Store selection and the website's `v2.1.10` source stay
  unchanged until a separately published stable release is qualified.
- Existing `v2.1.x` installations must retain their selected release. This
  candidate provides no existing-media adoption/copy or backlog migration:
  changing an existing source to it would create a different MEDIA bucket and
  enable a DLQ consumer. No in-place upgrade or state migration is authorized.
- Publish immutable prerelease tags as GitHub prereleases without advancing
  latest; project these checked-in release notes into the GitHub Release.

## 2.1.10 - 2026-08-29

- Ship the Takoform SQLite migration inputs as tracked release source so a
  fresh Takosumi install cannot evaluate an empty `SQLiteMigrationSet`.
- Keep the source-built Worker and the repository-owned migration bundle on
  the same immutable Git release selected by the install flow.

## 2.1.9 - 2026-08-29

- Consume the registry-published Yurucommu core/API `3.4.4` owner-subject
  compatibility fix, preserving the configured owner pin for namespaced
  provider identities.
- Carry the locked core migration bundle into the Takoform source build while
  preparing the `v2.1.9` Worker release identity.

## 2.1.8 - 2026-08-25

- Validate the independently published Takoform Provider `3.0.0` from its
  signed registry release and pin both portable modules to that exact contract.
- Rebuild the Takoform source module from the frozen Yurucommu dependency lock,
  with temporary provider state isolated from ambient OpenTofu authority.
- Advance both install source choices and the direct Cloudflare artifact
  defaults together while retaining the verified `v2.1.7` rollback identity.

## 2.1.7 - 2026-08-25

- Present Takoform and Cloudflare as provider adapters, with Takoserver and a
  connected Cloudflare account selected as destinations underneath them.
- Keep the Takosumi Cloudflare install on Accounts OIDC and remove unsealed
  password and authenticated push-token inputs from its repository UX.

## 2.1.6 - 2026-08-14

- Pin the Takoform adapter to provider `1.0.4` and request the explicit
  RelationalDatabase v2-to-v3 Form transition for existing installations.
- Keep EdgeWorker updates on the recorded Form3 identity while advancing the
  immutable Worker release reference.

## 2.1.1 - 2026-07-19

- Publish the optional Capsule Source Options chooser for the existing
  Cloudflare OpenTofu module.

## 2.1.0 - 2026-07-16

- Add browser notification push registration and delivery support from `@takosjp/yurucommu-core` 3.1.
- Improve timeline, post detail, search, direct messages, stories, settings, and notification interactions.
- Ship a self-contained direct Cloudflare deployment path and post-deploy functional probe.
- Align the OpenTofu Capsule and optional TCS presentation metadata with Takosumi's current plain-module contract.
- Refresh the Yurucommu landing page, help, protocol references, and product screenshots.
