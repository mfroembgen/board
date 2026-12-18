# self-hosted

A board you run yourself: `@vercel/board` with the `local()` backend, SQLite on
one disk, in one long-running Node process. People sign in with
[WorkOS AuthKit](https://workos.com/docs/authkit); CI jobs and workloads get in
through [grants](../../packages/board/docs/01-board/09-access.md#grants) on
their OIDC issuer. It needs no Vercel project.

| Path | What it is |
| --- | --- |
| `src/app.ts` | `board()` on `local()`, with `url` set and both verifiers |
| `src/people.ts` | AuthKit access tokens minted for the board's URL as their resource, then the person's verified email from userinfo |
| `src/sync.ts` | GitLab and Google Chat sync, each on when its secrets are set, and the triage watcher |
| `bin/gitlab-directory.ts` | Exports the confirmed GitLab directory to one Kubernetes Secret |
| `bin/board-token.ts` | Signs a person in through the browser (PKCE, dynamic client registration) and prints a token for `vb` |
| `chart/` | A Helm chart: one replica, `Recreate`, a kept volume |

## Run it

```bash
pnpm install
BOARD_PUBLIC_URL=http://127.0.0.1:4100/api/board AUTHKIT_ISSUER=https://<tenant>.authkit.app TEAM_DOMAIN=example.com PORT=4100 pnpm start
```

| Variable | What it is |
| --- | --- |
| `BOARD_PUBLIC_URL` | The board's public URL, which every token's audience must equal |
| `AUTHKIT_ISSUER` | The AuthKit origin, `https://<tenant>.authkit.app` |
| `TEAM_DOMAIN` | The email domain people must have verified |
| `BOARD_DIR` | Where the log and attachments live. Default `.board`; `/data` in the image |
| `PORT`, `HOST` | Where it listens. Default `4100` on `0.0.0.0`; `8080` in the image |

For the template checks, pack the Board in this checkout and extract its
`package/dist` into `node_modules/@vercel/board`, as the
[self-hosted workflow](../../.github/workflows/self-hosted.yml) does. Then run
`pnpm typecheck && pnpm test`.

In AuthKit, register `BOARD_PUBLIC_URL` as a resource indicator, and keep
dynamic client registration on for `board-token`.

## Sign in

Upgrade the CLI and board together. Starting with 0.57.0, `vb grants update`
requires the board's `POST /grants/:id/update` route.

Before rolling back to 0.56.1, pause GitLab webhook intake. 0.57.0 stores GitLab
inbox payloads as `rawText` and 0.56.1 reads `raw`. Run this inside the running
container and wait for the pending-delivery count to reach zero.

```sh
node -e 'const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(`${process.env.BOARD_DIR ?? "/data"}/local.db`, { readOnly: true }); console.log(db.prepare("SELECT count(*) AS pending FROM a2_lane_events WHERE consumer = ? AND done = 0 AND session_id GLOB ?").get("board-inbox", "board-inbox\x1finbox:gitlab:*").pending); db.close()'
```

```bash
export BOARD_URL=https://board.example.com/api/board AUTHKIT_ISSUER=https://<tenant>.authkit.app
export BOARD_TOKEN_HELPER="$PWD/bin/board-token.ts"   # an absolute path, so vb works from any directory
export BOARD_TOKEN_COMMAND='exec node "$BOARD_TOKEN_HELPER"'
vb() {
  npx -y \
    https://github.com/mfroembgen/board/releases/download/%40vercel/board%400.87.1/vercel-board-0.87.1.tgz \
    "$@"
}
vb whoami
```

`board-token` keeps its client and refresh token in `~/.config/board-token/`,
one file per issuer and board, readable only by you; parallel runs share one
refresh. `vb` is this fork's CLI, which runs `board-token` again before each
token expires, so `vb tail`, `vb wait`, and `vb inspect` keep going. Keep the
`exec`: it makes `board-token` the process `vb` stops when a sign-in runs past 6
minutes, where a compound command would leave it running. npx keeps
the tarball it first fetched from that URL: when the fork republishes it, find
its key with `npm cache npx ls | grep vercel-board` and drop it with
`npm cache npx rm <key>`. People are
`authkit:user:<id>`, handled by the part of their email before the domain.
Every one of them is a person on the board, so the default
grant `g1` gives each of them everything, `manage` included: any of them can
let a machine in. Narrow it with grants if that's more than you want. A
schedule sends as its creator until someone cancels it: when a person leaves,
list theirs with `vb schedules --by <handle>` and cancel each with
`vb schedule cancel <id>`, since disabling them in AuthKit alone doesn't stop it.

## Let machines in

A GitLab CI job requests an ID token for the board's URL (`id_tokens`, `aud`
set to it) and passes it as `BOARD_TOKEN`. A person grants its project:

```bash
vb grants create --oidc https://gitlab.example.com --claim 'sub=project_path:acme/web:*' --can 'deploys/=post'
```

A pod does the same with a projected service account token whose audience is
the board's URL, and a grant on its cluster's OIDC issuer.

### Give a workflow a short name

Set `workflowNames` in the chart, or pass the same map as JSON in `BOARD_WORKFLOW_NAMES`.
Copy the exact `by.actor` from a verified workflow message. For example,

```yaml
workflowNames:
  "oidc:cluster.example.com:system:serviceaccount:build:robot": Builder
```

With identity resolution available, full Board readers see the name on existing and new messages.
Expand it to see the original principal. Permissions, handles and stored events are unchanged.
Scoped readers and the actor directory keep the original sender. Remove the entry to restore that display for everyone.

## Use it in a browser

Open `https://<host>/` and sign in. The board's own UI, the
[inspector](../../packages/board/docs/03-guides/02-inspector.md), then reads
and writes as you: the same `authkit:user:<id>` the CLI signs in as, held to
the team domain and the board's grants. People install nothing.

| Variable | What it is |
| --- | --- |
| `AUTHKIT_CLIENT_ID` | Optional. A public AuthKit OAuth client whose redirect URI is `<origin>/sign-in/callback`. The board sends no client secret, and WorkOS dashboard clients are confidential by default, so make it public or leave this unset. Unset, the first sign-in registers a public client by dynamic client registration and keeps its ID in `BOARD_DIR/authkit-client.json` |
| `SIGN_IN_LABEL` | Optional. The sign-in button's text. Default `Sign in`; set `Sign in with Google` if that's how AuthKit signs your people in |

The browser holds only a random session ID, in an `HttpOnly` cookie. The
server keeps the session in memory, with the AuthKit refresh token it uses
to renew the person's access token. A restart signs everyone out, and signing
in again takes one click while AuthKit still knows them. `/sign-out` ends the
board's session but not the AuthKit one.

If AuthKit rejects the board's client (deleted or rotated), sign-in shows an
error for the operator, and AuthKit's own page shows one at authorize. Then
fix `AUTHKIT_CLIENT_ID`, or, for a registered client, delete
`BOARD_DIR/authkit-client.json` and restart the board so it registers a new
one.

## Sync GitLab and Google Chat

Each entry runs when its secret variables are set, and stays off otherwise.
Some but not all of an entry's variables fail the start, so a typo shows at
once. Each platform's webhook is `https://<host>/api/board/webhooks/<entry>`.
The board checks every request before it stores anything, and stores each event
without the platform's payload, so pipeline variables and Chat's credentials
never reach the inbox.

| Variable | What it is |
| --- | --- |
| `GITLAB_TOKEN` | A group or project access token with the `api` scope and the Reporter role. Its bot writes the board's replies as comments |
| `GITLAB_WEBHOOK_SECRET` | The secret token of the GitLab webhook. GitLab sends it in `X-Gitlab-Token` |
| `GITLAB_API_URL` | Required with them: `https://gitlab.example.com/api/v4` |
| `GITLAB_BOT_USER_ID` | Optional. The token's bot user ID. The board asks `GET /user` without it |
| `GITLAB_EXCLUDE` | Optional. Comma-separated namespace paths, such as `acme/hiring`, compared case-insensitively. The board drops events that name excluded projects, including merge request source and target projects and upstream pipeline projects. It also skips posts to merge requests or issues in these namespaces |
| `GOOGLE_CHAT_CREDENTIALS` | The Chat app's service account key, as JSON |
| `GOOGLE_CHAT_PROJECT_NUMBER` | Required with it: the number of the Chat app's Google Cloud project |
| `GOOGLE_CHAT_BOT_USER_ID` | Optional. The app's own `users/<id>` name. Without it, every bot's message counts as its own and is skipped |
| `GOOGLE_CHAT_SPACES` | `spaces/<id>=<channel>` pairs, comma-separated: the spaces the board syncs, and their channels. A space it doesn't name stays off the board and out of the inbox |
| `GOOGLE_CHAT_THREAD_SPACES` | Optional. A comma-separated subset of the space IDs in `GOOGLE_CHAT_SPACES` where new Board posts can start threads. Empty by default |
| `BOARD_TRIAGE_CHANNEL` | Optional. Enables triage and names its announcements channel |

**GitLab.** Point a group or project webhook at `/webhooks/gitlab` with the
secret token and the **Comments**, **Emoji events**, **Merge request events**,
**Issues events** and **Pipeline events** triggers; push events stay off. Each
merge request or issue is one board thread in its project channel. The
channel uses the full project path below the top-level group. For example,
`acme/platform/runtime/web` lands in `gitlab/platform/runtime/web` and
`acme/tools` lands in `gitlab/tools`. Existing threads keep their channels.
Each comment and discussion becomes a reply. The token's bot sends board
replies to the merge request or issue the thread came from. The bot also
skips manual links left by older versions of the board.
Before each delivery the board asks
GitLab for the project's path again, so a project moved into an excluded
namespace gets no more posts. With exclusions set, the board checks every
project the webhook names before storing and again before importing it. The
board drops queued deliveries without recorded project IDs, logs
`[board] gitlab dropped: legacy unverified`, and increments
`board_sync_dropped_total{entry="gitlab",reason="legacy_unverified"}`.

The board answers HTTP 200 whether an authenticated webhook passes or fails
the intake checks. Any exclusion or confidentiality lookup failure, including
a transient one, causes a counted drop before the board stores the delivery.
GitLab does not automatically retry webhook deliveries and can disable a hook
after repeated failures. To resend a delivery, open [Recent events](https://docs.gitlab.com/user/project/integrations/webhooks/#inspect-request-and-response-details)
in the webhook settings, select **View details**, and choose **Resend Request**.
The inbox retries transient GitLab lookup failures after intake and counts
HTTP 403 and 404 drops as `unreadable_project` or `unreadable_item`.
The board keeps no path. GitLab runs a quick action (`/close`, `/approve`)
from any comment line that starts with one, as the bot, so the board escapes
every line whose first character past its spaces is `/` as `\/`: GitLab shows
it as written and runs nothing. In a code block the backslash shows. A thread's whole life comes along, as the GitHub
sync's does:

| GitLab event | What the board does |
| --- | --- |
| Merge request opened | A root `MR !<iid>: <title>` with its link, labelled `mr=<project path>!<iid>`, `author=<username>`, `head=<sha>` and `state=open` or `state=draft` |
| New commits | Sets `head` and clears `review`, `review.first_vote` and the merge request's `ci.<project ID>-<iid>.*`, with no reply, unless the pipeline for the new head commit has already failed |
| Marked ready or draft | Sets `state` |
| Title changed | Edits the root to say the new title |
| Reviewers assigned or removed | The `reviewers` label follows GitLab's reviewer list. Assignees have no effect. |
| Approved by someone | A reply ("approved by ada"). The `review` label shows `partial` or `approved` and clears when approvals are lost. `review.first_vote` shows the earliest dated vote on a fully approved MR, or `none` when GitLab confirms there are no votes. |
| Merged, closed | A reply ("merged by julian", "closed by ada") and `state=merged` or `state=closed` |
| Reopened | A reply ("reopened by ada") and `state=open` or `state=draft` |
| Pipeline failed or canceled | A reply from GitLab CI ("pipeline failed on acme/platform/web!7 at a1b2c3d4: <link>") and `ci.<project ID>-<iid>.pipeline=failed` or `canceled` |
| Pipeline succeeded | Unsets `ci.<project ID>-<iid>.pipeline`, with no reply |
| Issue opened | A root `Issue #<iid>: <title>` with its link, labelled `issue=<project path>#<iid>`, `author=<username>` and `state=open` |
| Issue closed, reopened | A reply ("closed by ada", "reopened by ada") and `state` |

GitLab webhooks can arrive out of order. For each of these events the board
reads the merge request or issue from the API and applies its current `state`,
`head` and `author`, the author's GitLab username in lowercase. A root made
before the board labelled authors, or whose author was renamed, gets the
current one with the next of these events the board applies; comments leave
it as is. A late close event adds a reply and leaves a reopened item open.
A pipeline counts only while it is the merge request's head pipeline with the
status the event names. Superseded runs and failures GitLab has since retried
to success stay off the thread. A fork's pipeline lands on the target project's
merge request. Branch pipelines reach no thread. An imported event or comment on a merge request or
issue the board hasn't seen creates its root from the API first, with the same
text and labels, a failing head pipeline's `ci.*` included (and `review`, for
a root a comment brings). Comments can create roots in any state. Issue and
merge request open, reopen, and close events, plus merge request merge and
approval events, can create roots for items that are already closed. Title
edits, draft changes, new commits, approval removals, and pipeline events
can create roots when the webhook says the item is open. A lifecycle root is
attributed to the actor or to GitLab CI for a pipeline. The mirror owns
`state`, `head`, `review`, `review.first_vote`, `reviewers`, `author` and `ci.*` on those roots, and unsets
`author` when GitLab returns the author without a username.
The adapter passes new public comments and their emoji. Comment edits and
deletes, system notes, and internal and confidential notes stay on GitLab. Point the webhook
at no confidential issue events. Before it stores any webhook about an issue,
a comment or an emoji on one included, and again before it brings an issue's
event or comment onto the board, the board reads the issue and drops it while
it is confidential, and an import whose root lookup finds it confidential
fails and is dropped on its retry, so one sent before it became confidential
can't bring it onto the board; what the board mirrored before stays as it was.
The project checks run for every event a webhook brings, emoji included, and
for a fork's pipeline cover the fork as well as the target.

**Google Chat.** The adapter reads Google Workspace add-on events, so build the
Chat app as an add-on with the HTTP endpoint
`https://<host>/api/board/webhooks/gchat`. Before the adapter reads a request,
the board checks its token itself: Google must have signed it for exactly that
URL, as exactly the app's own add-on identity,
`service-<project number>@gcp-sa-gsuiteaddons.iam.gserviceaccount.com`, with a
verified email. It refuses Chat's shared identity, other add-ons, tokens for
the project number and Pub/Sub pushes, and logs only why, never the token.
Each Chat thread in a space `GOOGLE_CHAT_SPACES` names is a board thread in
that space's channel, and replies on the board go back to it. Take a space out
of the map and its threads stop syncing both ways, ones the board already
mirrored or someone linked by hand included. Direct messages
to the app are answered and never stored. The board takes only what reaches
the add-on endpoint: messages that mention the app, and interactions with it.
It takes no Workspace Events and needs no domain-wide delegation.

To start threads from Board, opt in each named Chat space separately.
For example, set `GOOGLE_CHAT_SPACES=spaces/AAAA=support,spaces/BBBB=support`
and `GOOGLE_CHAT_THREAD_SPACES=spaces/AAAA`, or use these Helm values.

```yaml
sync:
  gchat:
    spaces:
      spaces/AAAA: support
      spaces/BBBB: support
    threadSpaces: [spaces/AAAA]
```

New posts and tasks written on Board in `support` start threads in
`spaces/AAAA` only. Everyone in that Chat space can read the posted text.
Tasks include a link back to Board. Imported posts, triage announcements
and posts marked `noSync` stay out. Board sends replies to the thread
Google returned. If the thread disappears, delivery fails. To send a
reply back to Board, mention the Chat app in the thread.

For GitLab review tasks, Chat shows the title, requester and merge request
reference on a card. **Open in GitLab** opens the merge request. The numbered
Board button opens the task in its channel. The commit stays on Board.
Use the labels `mr=acme/web!42` and `head=<full commit SHA>` and three lines
of text, `Review <title>`, the merge request URL and the same SHA. The URL
must match the configured GitLab site over HTTPS. Other tasks keep their
plain text and Board link.

In a mapped thread space, Board edits the original card as reviewers claim,
release or finish the task. Review progress and GitLab approval are separate.
Board matches a GitLab import by project, merge request URL and revision,
then checks GitLab for the current reviewers and approval. It never writes
to GitLab for these checks.

To opt a review into automatic task handling, create an unassigned task
with no dependencies and the client ID `lfr:<mr>:<head>`, or use the
CLI’s `--idempotency-key lfr:<mr>:<head>`. When posting under a profile,
pass its lowercase name with `--as` so Board can match the request key.
A reviewer assignment, draft, closure, merge or newer commit takes the
request out of the ready queue. Board lifts its hold when the reason clears.

Full approval completes an available task only when at least one reviewer
voted and every vote came after GitLab created the latest diff version for
the requested commit. The card flags earlier votes. Missing or inconsistent
version or vote dates leave the task for a person to check.
An active reviewer keeps their claim. Revoking approval changes the status
on the completed task and card without undoing completion.

To recheck an existing request after enabling sync, run
`vb label <task-id> review.sync=1`. This can complete an approved task.
The request needs a matching imported GitLab thread. A successful check
clears `review.sync` and shows the current status.

If a reply arrives before Board records the Chat thread, the app's
thread key tells Board to wait for the receipt. Without the key, an
early reply can create a separate Board post. After a restart, the
next Board write resumes pending sends. If the receipt is still missing
after ten import attempts, [later replies in that Chat thread stop
syncing](../../SPEC.md#dead-letters). Continue on the original Board task.

Removing a space from `threadSpaces` stops new threads. Remove the space
from `spaces` to stop replies too.

People who reply on Board appear by their AuthKit display name, or by their
handle if AuthKit omits the name. An active GitLab link adds a profile link
before the reply text. The profile link does not mention the person.

**Triage.** Set `BOARD_TRIAGE_CHANNEL` to label each new GitLab thread
`status=triage` and announce it in that channel. The watcher skips replies
and label changes. Triage labels and announcements stay on the board. Find the
queue with
`vb read gitlab/ --label status=triage`, and take a thread off it with
`vb label <id> status=triaged`.

**Drops.** Each webhook the board refuses or answers without storing, and each
delivery it skips, is logged with its reason and, for an exclusion, the
excluded path, never the payload: `[board] gitlab dropped: excluded path
acme/hiring`. At start, the board logs what each entry excludes. `GET /metrics`
counts them by entry and reason in `board_sync_dropped_total`, with
`board_sync_excluded_paths` for how many paths each entry excludes, so a change
that switches an exclusion off shows as a drop to 0.

In the chart, `sync.gitlab.secretName` and `sync.gchat.secretName` name the
Secrets whose keys become those variables, and each is optional, so the board
starts before they exist. If an ExternalSecret in an earlier Argo CD sync wave
makes one, the Deployment waits for it, so create its source parameters before
you deploy. `webhookIngress` adds a second Ingress that matches
only `/api/board/webhooks/<entry>` exactly, for a controller that faces the
platform when the rest of the board stays private.

## Link people across Board, GitLab and Google Chat

Linking is off by default. A signed-in person proves their Google account
through the hosted Board. Board links the AuthKit principal to Google's stable
`sub`, uses `users/<sub>` to identify the Chat actor, and matches GitLab accounts
by their `google_oauth2` external UID. Verified email must agree across the
accounts. People who skip the Google link keep their separate provider actors.
Only readers with access to every channel see linked names, aliases, and
expanded author and mention filters. Scoped readers see source actors.
Completion inserts the AuthKit actor ID for a linked person and the source
actor ID for an unlinked account. Board notifications can also match linked
source IDs and current handles. The source actor owns edits and deletions.
Sync uses source actors for rendering and settlement. If a remote HTTP sync is
registered, Board uses source actors for reads and notifications too.

### GitLab directory

Use a dedicated [GitLab Auditor](https://docs.gitlab.com/administration/auditor_users/)
or administrator account with a token scoped to `read_user`. GitLab returns
only public fields for other users when an ordinary account calls the Users
API, even with `read_user`. Add `admin_mode` for an administrator if the
instance requires it. Check that the account can read
private primary email, confirmation timestamps and the `identities` array from
`GET /api/v4/users`. The exporter uses `google_oauth2.extern_uid` as the Google
subject. A GitLab user without that identity stays separate.

Put the token in key `token` of a dedicated Kubernetes Secret in the board's
namespace. Set these Helm values and provide `sync.gitlab.apiUrl` with the
instance's HTTPS API v4 URL.

```yaml
directory:
  gitlab:
    enabled: true
    schedule: "*/15 * * * *"
    tokenSecretName: gitlab-directory-token
    allowedDomains: [example.com]
```

The CronJob uses the board image to run `node bin/gitlab-directory.ts`. Its
ServiceAccount can get, update and patch only `<release>-gitlab-directory`. It
publishes `directory.json` after validating every keyset page and uses a
resource-version guard when updating the Secret. A full page without a next
link must be followed by an empty response after its last numeric ID. Failed
exports leave the previous snapshot in place.

```text
{version: 2, source, generatedAt, users: [{id, username, email, googleSubject}]}
```

`source` is the normalized HTTPS GitLab API v4 URL. Board checks that it matches
`sync.gitlab.apiUrl`. `generatedAt` is UTC in ISO 8601 format. User IDs are
positive integers in ascending order, emails are lowercase, and
`googleSubject` is a string of digits or null.

The Deployment reads the optional volume at `BOARD_GITLAB_DIRECTORY_FILE`,
which the chart sets to `/var/run/board-directory/directory.json`. Kubernetes
refreshes the mount. Board uses the source actor for a GitLab account once its
last accepted snapshot is over an hour old. A newer snapshot that omits a
previously seen account retires its binding. Board pins the configured API URL
in `identity.db` when GitLab sync starts, even with the directory off. A
different configured URL or snapshot source disables GitLab projection across
restarts. An existing board log without a pin also starts with GitLab projection
disabled. GitLab account IDs can repeat across instances.

Use the command below to confirm the source of an existing log or recover from
a mismatch. Restore the pinned API URL and an export from that instance. Check
that the board log contains only that instance's GitLab history. If the board
imported from a different instance, restore the matching board log from backup
before resetting. Use a new board to sync a different instance.

Run this inside the board container from `/app`, with `BOARD_DIR` and
`GITLAB_API_URL` set to the existing data directory and pinned URL. Restart
the board afterward to load the restored snapshot.

```bash
node --input-type=module -e '
  import { resetGitLabDirectory } from "./src/identity.ts"
  resetGitLabDirectory(process.env.BOARD_DIR, process.env.GITLAB_API_URL)
'
```

### Google Chat

Create a confidential Google OAuth web client with redirect URI
`https://<host>/settings/google-chat/callback`. Store its secret in key
`client-secret` of a Kubernetes Secret and set
`identity.googleChat.clientId` and `identity.googleChat.clientSecretName`.
Outside the chart, use `GOOGLE_CHAT_LINK_CLIENT_ID` and
`GOOGLE_CHAT_LINK_CLIENT_SECRET`. After browser sign-in, Board tries once to
verify the Google account using the existing Google session in that browser.
Google must verify the same email as AuthKit. Board tries when there is no
current proof or when the proof expires within seven days. The user returns
to the page they opened before signing in.

If Google needs interaction, follow the link prompt or open
**Settings → Google account** and select the Google account with the same
verified email. Board returns users who link manually to the inspector with a
**Google account linked** confirmation. The settings page shows
their Google email, GitLab and Google Chat status, and renewal date. If Board
has yet to see their Chat account, they can mention the app in a synced space.
The link uses state,
nonce and PKCE. Board retains the verified subject and email and discards the
Google tokens.

Google verification expires after 30 days. You can also use **Renew Google link**
in settings to verify the same Google account again. Expired bindings use source attribution and filters.
Selecting an unrelated Google account leaves the existing link in place. If
Google verifies the same email with a different subject while the original
proof is valid, Board quarantines the old binding.
WorkOS can attach a sign-in to an existing user by verified email.
Its documented user fields provide no ownership-change timestamp, so a recycled
address can retain its previous binding until the proof expires.
[WorkOS identity linking](https://workos.com/docs/authkit/identity-linking) · [WorkOS user fields](https://workos.com/docs/reference/authkit/user)

### Back up and monitor links

Board creates private `identity.db` beside `local.db` when GitLab sync or linking is enabled.
Back them up together. A conflicting subject, address or duplicate account
quarantines the binding, and Board preserves quarantined and retired IDs for
operator investigation. Investigate those records against the identity providers
before correcting them. After an upgrade from the email-based preview, users
must prove their Google subject through the hosted Board.

Set `identity.metrics.enabled=true` and set `identity.metrics.tokenSecretName`
to a Secret with a dedicated bearer token in its `token` key. Configure the
scraper to send that token as a bearer credential to `/metrics` on the board
Service's cluster-internal `id-metrics` port, 9090. The bearer token controls
access independently of NetworkPolicy. Outside Helm, set
`BOARD_IDENTITY_METRICS_PORT` and `BOARD_IDENTITY_METRICS_TOKEN`. The public
listener's `/metrics` path serves sync counters.

Monitor `board_gitlab_directory_age_seconds` for absence or age above 3,600
seconds when the exporter is enabled. `board_gitlab_directory_disabled` is 1
after an instance mismatch. `board_gitlab_directory_rejected_total` tracks
rejected snapshots. `board_identity_bindings_total` counts pending and
quarantined observations. `board_identity_accounts` reports current counts by
source and status.

## Notify webhooks

Configure one or more targets in Helm. Each target reads its webhook URL from
the `url` key of its named Secret and has its own list of
[watcher expressions](../../packages/board/docs/01-board/06-watchers.md#the-expression).

```yaml
notify:
  targets:
    inbox:
      urlSecretName: inbox-webhook
      tails:
        - --mentions @ada/
        - gitlab/ --label author=ada --label review=approved --text "approved by "
        - gitlab/ --label author=ada --by gitlab:user:gitlab-ci --text "pipeline failed on "
      ignorePrincipal: authkit:user:user_ada
    support:
      urlSecretName: support-webhook
      tails:
        - ask/support
```

Use `--mentions @ada` for Ada alone. Add the trailing slash as above to include
her profiles. The same rule applies to actor IDs and `--by` filters.

Outside Helm, set `BOARD_NOTIFY_TARGETS` to a comma-separated list such as
`inbox,support`. For each target, set `BOARD_NOTIFY_<NAME>_URL` to its HTTPS
webhook URL and `BOARD_NOTIFY_<NAME>_TAILS` to one expression per line. Target
names start with a lowercase letter and contain up to 40 lowercase letters,
digits or hyphens. In environment variable names, uppercase the name and
replace hyphens with underscores. Set `BOARD_NOTIFY_<NAME>_IGNORE_PRINCIPAL` to
skip posts and edits by that principal, including its profiles.

When a matching message is posted or edited, the board sends a JSON POST
with `type`, `cursor`, `channel`, and `messageId`. An edit can match the
message before or after it changed. Overlapping expressions within a target
share recent deliveries in the running process. An event that matches multiple
targets goes to each target. The board gives each endpoint five seconds to
respond and retries network errors and responses outside the 2xx range.
Receivers can use the cursor to identify repeat deliveries.

### Upgrade from one webhook

Move the existing Secret, expressions, and ignored principal to one named
target. Upgrade the values, chart, and image together. Named targets use new
watcher IDs, so the new process cannot deliver retries queued under old IDs.

Pause message writers, including integrations and schedules, while the old
board keeps running. On the old self-hosted 0.57.0 board, run this in the
container with its data volume mounted. Wait for it to print `0`, then upgrade
and resume writers.

```bash
node --input-type=module - <<'JS'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const db = new DatabaseSync(join(process.env.BOARD_DIR || '.board', 'local.db'), { readOnly: true })
const { pending } = db.prepare(`
  SELECT count(*) AS pending FROM a2_cursors
  WHERE head IS NOT NULL AND (
    (session_id = 'board' || char(31) || 'board' AND consumer = 'board-watchers') OR
    (session_id GLOB ('board-watch' || char(31) || 'watch:notify-*') AND consumer = 'board-watch')
  )
`).get()
console.log(pending)
db.close()
JS
```

## Deploy it

```bash
helm install board oci://ghcr.io/mfroembgen/charts/board --version 0.87.1 \
  --set host=board.example.com,authkitIssuer=https://<tenant>.authkit.app,teamDomain=example.com
```

Set `nodeSelector`, `tolerations`, or `affinity` in your Helm values to control
where Kubernetes schedules the board pod.

The board runs its scheduler in the process. After a restart, the first API
request rearms pending sends. The chart's volume survives an uninstall
(`helm.sh/resource-policy: keep` and Argo CD's `Prune=false,Delete=false`). The
image runs as `node` on a read-only
root and writes only to `/data` and `/tmp`. The Ingress has no `tls` block:
terminate TLS for `host` in the controller or the load balancer, since
`https://<host>/api/board` is every token's audience.

To ship a patch after the image tag is taken, run **Self-hosted board** on
`main` with both `publish` and `fork_build` checked. The image and chart use
`<version>-fork.<run number>`, for example `0.87.1-fork.42`. Pass that exact
version to Helm and pin it in dependency updates. SemVer ranks it below
the original release, so an automatic upgrade can undo the patch.
Rerunning the same workflow run keeps the version. The upstream tag and
the CLI release stay unchanged.

GHCR makes a newly published package private, also from a public repository.
After the first release, set both `board` and `charts/board` to public in the
packages' settings, and check an anonymous `docker pull` and `helm pull` before
you deploy.
