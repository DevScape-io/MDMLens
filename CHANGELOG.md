# Changelog

All notable changes to MDMLens are listed here. Versions follow
[semantic versioning](https://semver.org/).

## Unreleased

### Added
- **Needs attention has a page of its own** (`#/attention`), under Home in the
  menu with the number of open alerts beside it: a tile per area (Security,
  Compliance, Management, Apps and storage, Jamf Pro) narrows the list, pills
  pick open, critical, warnings, acknowledged or dismissed, and the alerts are
  grouped by area with their actions. Home keeps a short card: how many are
  critical and how many are warnings, the three most urgent, and **See all**,
  so a long list no longer stretches the page.
- **Needs attention can leave out devices not seen for a while**: Settings ›
  Organization › "Needs attention counts devices seen in the last … days"
  (empty, the default, counts every device). The alerts, their notices and
  `/api/read/alerts` follow it; Home says so under the heading, and each alert
  opens its list limited the same way, with **Show every device**.

## 1.2.0 — 2026-12-13

MDMLens can now take Jamf Pro's webhooks and send each event where it should
go: Slack, Teams, email, Discord, ntfy, Pushover, PagerDuty or any HTTP
address, with a message you write once. It is off until turned on in
Settings › Jamf webhooks, and `relay.db` is not made until then.

### Upgrading from 1.1.0
- **Back up `/data` before upgrading** (`deploy/mdmlens-deploy` does this on
  every deploy).
- The image now runs on **Node.js 24** (for its built-in SQLite). Docker
  installs need nothing more; running from source needs Node.js 24 or newer.
- **Going back to 1.1.0 after setting up the encryption key:** 1.1.0 cannot
  read secrets this version has encrypted. Restore the backup from before the
  upgrade, or enter the Jamf client secret, SMTP password and webhook address
  again.

### Added: Jamf webhooks and where they go
- **Receiving Jamf Pro webhooks** (off until turned on): `POST /in/jamf`, outside
  the signed-in pages, accepts JSON webhooks carrying the `X-MDMLens-Key` header.
  Each is stored before it is answered (202), with its type, device, outcome and
  time read from Jamf's payload, and the device's site, model, OS and compliance
  as MDMLens knows them. Keys are kept as hashes and can be replaced with a day's
  overlap; an address that keeps sending a wrong key is paused. The caller is
  checked against Jamf Cloud's published addresses, fetched daily (warn, enforce
  or off), with a log line when that list changes. Frequent events such as
  check-ins are kept 3 days, others 30.
- **Routes and destinations for Jamf events.** A route picks events (by type,
  result, site, compliance, device, policy, smart group, patch title and more),
  writes a message (Liquid, with a live preview and a count of the week's
  matches) and sends it to destinations: email, Slack, Microsoft Teams, Discord,
  ntfy or any HTTP address. "At most N per M minutes" per device or per route;
  normal or high importance. Messages that can't be sent are tried again after
  1, 5, 15, 60 and 240 minutes; a destination can be paused and its messages
  held. Destinations on the local network must be listed first.
- **MDMLens alerts through routes**: the Needs attention alerts are an event
  ("MDMLens alert") that routes can send anywhere, picked by alert or only when
  new. Alert delivery keeps working as before.
- **Quiet hours** per route (normal messages wait; high importance goes at once)
  and **Collect into one message** every N minutes.
- **Pushover** and **PagerDuty** (Events API v2) destinations; HTTP destinations
  can have their own JSON body (Liquid). **Export CSV** on the Event log.
- **Settings › Webhooks and alerts**: Jamf webhooks (on/off, keys, Jamf Cloud's
  addresses), Event log (filters, each event with what Jamf Pro sent and every
  message, Send again), Routes and Destinations (Send test). Home lists Jamf
  messages that failed under Needs attention; device pages show recent Jamf events.

### Added: writing the message
- **Message formatting, written once**: bold, italic and links in a route's
  message (B, I and Link buttons, ⌘B/⌘I/⌘K) go to each app in its own form:
  Slack mrkdwn, Markdown for Teams and Discord, HTML for email and Pushover,
  plain words for ntfy, PagerDuty and HTTP. Slack's `*bold*` still works, and now
  shows in Teams too. Values from the event are never read as formatting. Route
  code gets `text_slack` and `text_teams`.
- **Slack and Teams layouts per route.** A builder makes a Block Kit message for
  Slack and an Adaptive Card for Teams: the title in bold, the message, the
  fields you pick (site, model, OS, user, serial, result, policy and more) as
  label–value pairs, the links as buttons (or a line of links) and a footer with
  the time and event ID. Or write the JSON yourself, per platform, in Liquid
  (`json`, `json_text` and `slack_escape` filters; `facts`, `links`, `mention`,
  and `events` for collected messages); it is checked on a sample event when
  saved, and if it fails when sending the builder's layout goes instead. The
  route editor previews both, with the JSON sent.
- **The route preview shows each destination** the route sends to, with notes on
  what will differ there (and a "to check" mark when something won't come out as
  written), in place of the Slack / Teams / others tabs.
- **A destination's own version of a route's message** ("Change just for …"):
  its own title, message, fields and Slack or Teams layout or code; the shared
  message no longer reaches it until "Use the shared message again".
- **More room in Settings.** On a desktop the app menu shrinks to icons in
  Settings (the full one stays a click away), and a route opens on a page of
  its own with a bar for its steps, Send a test and Save. A saved route opens
  on its message, with When and Send to as one-line summaries.

### Added: stored secrets
- **Encryption key for stored secrets.** MDMLens can encrypt the secrets it
  keeps in `/data` with a key held outside it (`MDMLENS_SECRET_KEY`, or a
  root-only file mounted at `/run/secrets/mdmlens_key`). `deploy/secret-key.sh`
  makes the key and mounts it; the log shows its fingerprint at start-up.
  Destinations' secrets (webhook addresses, tokens, passwords) are sealed with
  it too.
- **Stored secrets are encrypted** when that key is set up: the Jamf client
  secret, SMTP password and webhook address in `config.json`. Secrets saved by an
  earlier version are encrypted at the first start with the key. A secret that
  cannot be decrypted (the key is missing or different) is kept as it is and
  reported in the log, never thrown away.
- **Consistent backups**: a snapshot command (`lib/relay/snapshot.js`), which
  the deploy helper now uses, copies `relay.db` safely while MDMLens runs; and a
  log line when the server is kept busy for more than a quarter of a second.

### Changed
- **Compliance device lists** sit right under the figures and can be narrowed:
  tabs for Not compliant, Can't be judged, Compliant and All (each with its
  count), a search by name, serial, model or user, and filters by requirement,
  reason and site. The figures, a requirement's Not met count and each reason
  under "Why devices fail it" open the list that way. The CSV holds every
  device that matches, on all pages. `#/compliance?status=failing&req=<id>`
  links straight to a filtered list.
- **Sorting and more filters** on those lists: press a column heading to sort
  (again to reverse, a third time for the list's own order; a Sort by menu on
  a phone). A **Filters** panel, with a count of the filters that are on, adds
  Model, OS version and **Last seen**: seen, or not seen, in the last number of
  days you type. The lists gain an OS column, and Last seen says how long ago.
  The CSV follows the order shown.
- **Paging** looks the same under every list: the range and total on the
  left, Previous · Page 2 of 5 · Next on the right (arrows only on a phone).
  The Compliance page's pager had lost its styles.

## 1.1.0 — 2026-12-10

### Added
- **Compliance requirements**: what every managed Mac, or every managed iPhone
  and iPad, at chosen sites must have. A requirement is an app that is
  installed (optionally at a minimum version), an app that is installed and
  running (checked by an extension attribute, such as the one CrowdStrike
  offers for the Falcon sensor), a configuration profile, or an extension
  attribute value. Set them under **Settings → Compliance baseline**.
- **Compliance page**: the share of devices meeting every requirement, for Macs,
  iPhone and iPad, or both together; each requirement with why devices fail it;
  compliance by site; the devices not compliant, with CSV export. Each device
  page shows the requirements that apply to it.
- **Compliance report** (PDF), for Macs, iPhone and iPad, or both together with
  the two also shown apart. It can be scheduled like the other reports.
- Each requirement is a **Needs attention** alert, so notices and API tokens
  carry it too.

### Changed
- **Navigation in four sections**: Home, Devices, Insights and Reports, then
  Settings. Home is the Overview; its **Dashboard** button opens the stats
  dashboard, which is no longer a separate entry (executives still start on it).
- **Devices**: Computers and Mobile devices are one section with a switch
  between them; the Devices link opens the one used last. The list now comes
  first: a single line of headline figures replaces the cards (select one to
  filter the list), and OS versions, models, Bootstrap token, device types,
  roles and tracked apps sit behind **Show charts**, which the browser
  remembers.
- **Insights** groups Tracked apps, Compliance, Roles, Health and Replacement.
  The sidebar lists them under Insights; on a tablet or phone the Insights page
  shows a card for each with its headline figure. The phone tab bar is Home,
  Devices, Insights, Reports and Settings.
- **Refresh** and the time of the data are in the sidebar's footer on a desktop
  instead of every page heading. Breadcrumbs no longer start at the Overview:
  a device page starts at its list, an Insights page at Insights.
- **Settings** (was Admin settings) has a sidebar of sections in five groups,
  a **Find a setting** box and one page per section, each at its own address
  (`#/settings/apps`), so other pages link straight to the section they mean.
  On a phone the list of sections comes first. Sections that were renamed:
  Organization and reports → Organization; Patching policy → Update targets;
  Jamf Setup roles → Device roles; Notifications → Alert delivery and
  Scheduled reports; User accounts → Accounts; Two-step sign-in and Sign-out
  after inactivity → Sign-in security; Access history → Activity log;
  Dashboard share links → Shared dashboards. `#/access-history` still works.
- A computer refresh asks Jamf Pro for configuration profiles and extension
  attributes only when a requirement checks them, and for installed apps when a
  Mac app is tracked or required. A mobile refresh asks for profiles the same way.
- A device whose apps, profiles or extension attributes could not be read is
  counted as "can't be judged", never as missing what a requirement asks for.

## 1.0.0 — 2026-12-08

First public release.

### Dashboard and pages
- **Overview**: device counts, share on your target OS, *Needs attention*
  alerts, a comparison by site, trends over 30 days to a year, OS versions in use.
- **Computers and mobile devices**: lists with search, filters, sortable
  columns, a column chooser and CSV export; a page for each device, read live
  from Jamf Pro. Fleet-wide device search (the **Search** button or `/`).
- **Stats dashboard**: a shared tile layout of fleet figures with no device
  names, for leadership or a wall screen.
- **Health**: security updates and time to patch, OS update progress from
  Jamf Pro's managed software updates, and expiry warnings for enrollment and
  Volume Purchasing tokens, the built-in CA and device MDM profiles.
- **Apple security feed**: devices missing an Apple security update or a fix for
  an actively exploited flaw, and devices on an OS Apple no longer patches,
  from the community feed SOFA (`sofafeed.macadmins.io`). Turn off with
  `APPLE_SECURITY_FEED=off`, or point `APPLE_SECURITY_FEED_URL` at a mirror.
- **Mac security settings**: firewall, System Integrity Protection, Gatekeeper,
  XProtect and Recovery Lock, with alerts and list filters. Low-disk alerts.
- **Patching policy**: newest major version, N-1, or a minimum version, set
  separately for macOS and for iOS/iPadOS/tvOS.
- **Tracked apps** (iPhone, iPad and Mac), **replacement planning** and
  optional **Jamf Setup roles** from a mobile device extension attribute.
- Six colour schemes (including colour-blind-safe and high contrast), two text
  sizes, desktop, tablet and phone layouts.

### Reports
- Sixteen PDF reports (seventeen with Jamf Setup roles), each as a one-page
  overview or in detail, in four groups: Fleet, Security & life cycle, People
  and Over time. A page estimate before downloading.

### Notifications and alerts
- *Needs attention* alerts that owners and administrators can acknowledge,
  dismiss or turn off for everyone.
- Alert notices instantly to Microsoft Teams or Slack, and as a daily email
  summary, with a choice per alert of where it goes and how big a rise is news.
- Scheduled report emails, weekly or monthly, with retries and catch-up after
  downtime.

### Accounts and access
- Local accounts with five roles: Owner, Administrator, Viewer, Auditor and
  Executive. Per-site limits for administrators, viewers and executives.
- Two-step sign-in with authenticator apps and recovery codes; an owner can
  require it for owners and administrators.
- A one-time setup code (printed in the server log) protects first-owner
  setup; `ADMIN_PASSWORD` sets your own instead.
- A full access history, kept 400 days, with CSV export.
- **Dashboard share links**: secret links to the stats dashboard, with site
  limits and an expiry.
- **API tokens**: read-only access to statistics, trends, alerts and optionally
  the device lists, for Power BI, Grafana or scripts.

### Security
- Read-only towards Jamf Pro, through one OAuth API client (Jamf Pro 10.49 or
  newer).
- Default-deny API, capability-based roles, site scoping on the server.
- scrypt password hashes, `Secure`/`HttpOnly`/`SameSite=Strict` session cookies,
  idle and absolute session limits, sign-in pauses after failed attempts.
- Strict security headers; PDFs printed with JavaScript and network access off;
  the container runs as an unprivileged user.

### Install
- Published as `ghcr.io/devscape-io/mdmlens` (amd64 and arm64), with a one-line
  installer and a Docker Compose file.
