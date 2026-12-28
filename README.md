# Quota

Pick a daily goal with your crew. Post proof before midnight, or owe them the forfeit.

One static page talking straight to Supabase (accounts, database) and Cloudflare R2 (proof clips and pictures). Hosted on Vercel.

## What lives where

| Folder | What it is | Deployed as |
|---|---|---|
| `app/` | The app: `index.html`, `sw.js`, the manifest and icons. No build step. | Vercel project `quota`, Root Directory `app` |
| `site/` | The website about Quota. Every page, the guides under `site/guides/`, `sitemap.xml`, `robots.txt`, `llms.txt` and `llms-full.txt` are generated from `site-src/` by `node test/site-pages.mjs --write`; `privacy.html`, `terms.html` and `support.html` from the app's `LEGAL` by `node test/legal-pages.mjs --write`. Both take Quota's social links and their logos from `site-src/social.mjs`, the one place a handle is changed. The output is committed, so Vercel has no build step. | Vercel project `quota-site`, Root Directory `site` |
| `native/` | The iOS and Android app: `app/` inside Capacitor. | Built in Xcode / Android Studio, see `STORE_SUBMISSION.md` |
| `supabase/` | `schema.sql` and the edge functions. Both of the above share this one project. | Supabase |
| `test/` | Every check, for all of the above. CI runs them on each push. | Not deployed |

Paths below that name a file on its own (`index.html`, `sw.js`, the icons) mean the one
in `app/`, and `schema.sql` means `supabase/schema.sql`.

## One-time setup

1. **Supabase project** — at supabase.com create a project (free tier). Pick a strong database password and save it somewhere.
2. **Run the schema** — in the Supabase dashboard open *SQL Editor*, paste the whole of `supabase/schema.sql`, click *Run*. It should finish with no errors.
3. **Set up email** — the Supabase settings under *Signing up with an email* below. Sign-up sends a code, so nobody can make an account until this works.
4. **Copy the keys** — *Project Settings → API*: copy the **Project URL** and the **anon public** key.
5. **Paste them** into the top of `app/index.html` (`SUPABASE_URL`, `SUPABASE_KEY`).
6. **Deploy** — push to GitHub (Vercel redeploys automatically) or run `npx vercel --prod`.

Then open the Vercel URL on your phone, *Share → Add to Home Screen*, and it behaves like an app.

## Updating the database

`schema.sql` is the base schema followed by numbered blocks, `v2` through `v77`, each
appended when the change that needed it landed. Running the whole file is step 2 above,
and that is only for a project with nothing in it yet. On a project that already has
data, run the blocks it has not seen, oldest first; every block is written to be safe
on a database that is already live.

The app says which block it is missing rather than failing blankly: comments read
"Comments are off until the v2 block of schema.sql is run", editing a profile asks for
`v3`, a group picture for `v30`, an invite link for `v33`. That message is the block to
go and run.

Some blocks want an edge function deployed as well as SQL run, and each says so in its
own comment: `notify` deployed *before* the SQL that starts calling it, `wheelday`
redeployed *after*. The comment on the block is the instruction, because a list kept
here would only go stale.

## Branches

`main` is the published app. Vercel serves whatever is on it, so merging is publishing.
Everything else is a short-lived branch for one change — `nudges`, `cron-health`,
`totals-index` — opened as a pull request against `main` and left behind once it lands.

`redesign` is no longer the exception it was. It stopped at `quota-v40` on 14 September
and `main` has gone on to `quota-v86`, so it is one of those spent branches rather than
work waiting to be published, and merging it now would undo half a month. The others
still on the remote are spent the same way.

## The store app (native/)

`native/` is the App Store / Play Store app: Capacitor 8 wrapping `app/` unchanged
(`webDir: ../app`), with its own `package.json` so neither CI nor Vercel installs it. The
page knows it is inside it through `NATIVE` in `index.html`, and every native branch
(push through APNs/FCM, haptics, the status bar, the photo picker, camera permission,
Android's back button) falls straight through in a browser. Push tokens go in
`push_subscriptions` as `apns:<token>` / `fcm:<token>`, and `send()` in `notify/push.ts`
delivers them. How to build, sign and submit it is in `STORE_SUBMISSION.md`; reporting,
blocking and deleting an account (schema v46), and the moderators' Reports screen, strikes,
suspensions and take-down emails (schema v56, the `moderation` function) are in `MODERATION.md`.

After changing anything in `app/`, run `npx cap sync` in `native/` before building.

### The widgets

The page works out what the phone shows about today (`todayForPhone`) and hands it over with
`setWidget`; the widgets only read it. The art is the mascot, light and dark, in the widget's
own asset catalog (`QuotaWidget/Assets.xcassets`) and in `res/drawable-nodpi` and
`drawable-night-nodpi` on Android; only the picture on show is loaded.

- **Streak** (the default): the art for the moment the day is at, the streak at the top
  left and one line at the bottom. Morning, nothing posted yet (`posted: false`): the line of
  the day. Partway, posted but not done: "50 pushups left today". From 8pm with today still
  owed: the time left, counting down. Done, and a rest day. Lock screen ones stay words only,
  and the Live Activity and the last-call notification stay at 10:15pm. On iOS 17.2 and later
  the server starts the Live Activity itself (v77, `liveactivity`), so it comes up with Quota
  shut; an older iPhone still has to have the app open after 10:15.
- **Motivation**: one of fourteen pictures and its line a day, all fourteen in turn, with the
  streak under it. The day picks it the same way on the page (`lineOfDay`), on the iPhone and
  on Android: the local date's day number since 1 January 1970, mod 14.
- **Countdown** (iPhone): the first quota still short (`cdLeft`, `cdMetric`, `cdGroup`, `cdPct`),
  a bar, and the time left to midnight; "Done today" once nothing is owed.

A snapshot from an app older than this has no `posted` in it, and then the Streak widget draws
the way it did before. After the walkthrough, the store app shows one screen about adding them
(`widgetsDlg`), once per account on the phone, never on the web. `test/native.test.mjs` checks
what no compiler here can: the Xcode project file, the pictures the code names, the Android
ids, and the fourteen lines being the same everywhere.

## Example crews

Somebody who opens the app signed out, and not from an invite link, lands on an example
crew instead of the welcome screen: the real group page and feed, drawn from files, with
**Start your crew** and **Log in** pinned at the bottom. Tapping a clip opens them full
screen, a clip at a time. Nothing in it is an account and nothing in it talks to Supabase.

It is off until `DEMO_READY` in `index.html` is `true`. Until then everyone gets the
welcome screen as before, and adding `?demo` to the address shows the example anyway:
`https://app.hitquota.app/?demo` to look at it live.

Everything it shows is in `app/demo/`:

- `crews.json`, the crews themselves.
- The clips and their stills beside it, named in `crews.json`. The ones there now are
  placeholders, plain coloured cards that say PLACEHOLDER and which file they stand in for.

```json
{ "crews": [{
  "id": "pushups", "label": "Pushups", "name": "Morning Grind",
  "metric": "pushups", "target": 100, "forfeit": "Buys the coffee", "crewBonusDays": 4,
  "members": [{ "key": "maya", "name": "Maya", "username": "maya.lifts", "streak": 30 }],
  "posts": [{ "member": "maya", "daysAgo": 0, "amount": 100, "caption": "Day 30",
    "media": "demo/pushups-1.mp4", "poster": "demo/pushups-1.jpg",
    "comments": [{ "member": "jordan", "body": "Thirty! Unreal" }], "reactions": ["🔥", "👏"] }]
}] }
```

- `label` is the chip; `name` is the crew.
- `daysAgo` counts back from the viewer's own today, so the example never looks old. Posts
  with `daysAgo` 0 are today's and show locked ("Post yours to unlock"), as they do for
  anybody who has not posted yet.
- `streak` is each person's run in days. Keep each post's `daysAgo` inside its person's
  streak, and `crewBonusDays` no bigger than the shortest streak, so the numbers agree.
- `media` is a clip (`.mp4`) or a picture (`.jpg`); `poster` is the still shown before a
  clip plays. Portrait, 9:16 is best. Clips start muted, and a tap turns the sound on.

Swapping in real clips is replacing files: put them in `app/demo/` and point `media` and
`poster` at them. The service worker never caches anything under `/demo/`, so a change
shows without a version bump, and the files are only fetched by somebody who sees the
example. They do ship inside the store app, which bundles all of `app/`.

## Installing it as an app

The app is a PWA, so it installs to a phone home screen with no app store.
On iPhone: open the site in **Safari**, tap Share, then "Add to Home Screen".
A one-time banner explains this to iOS Safari visitors automatically.

PWA files: `manifest.json`, `sw.js`, `icon-192.png`, `icon-512.png`, `apple-touch-icon.png`.
The icon is the logo on a white tile with a hairline edge, so it still reads as an
app tile on a pale wallpaper rather than a mark floating on nothing. The ring runs
`#0B5A34` where the arc starts to `#2FD36F` where it stops: the icon cannot change
with a streak, so it wears a finished one. A linear gradient goes one way across a
box and a ring goes round, so the arc is cut into segments that each carry their
slice of the ramp — which is why both SVGs are generated rather than hand-written.
`icon-src.svg` holds that composition. Render at 512 and downscale — `qlmanage`
pads the canvas with white below about 256px, so never render small directly:

```bash
cd app && mkdir -p /tmp/ql && qlmanage -t -s 512 -o /tmp/ql "$PWD/icon-src.svg"   # needs an absolute path
cp /tmp/ql/icon-src.svg.png icon-512.png
sips -z 192 192 icon-512.png --out icon-192.png
sips -z 180 180 icon-512.png --out apple-touch-icon.png
```

The same mark is drawn three more times and they have to stay in step: `ICON` in
`index.html` (the loading screen and the signed-out screens) and the `rel=icon`
data URI (the browser tab) carry a shorter eight-segment version of it.

`maskable-src.svg` is the same mark scaled to 0.70 so it survives Android cropping
it to a circle or a squircle; render it the same way into `icon-maskable-512.png`
and downscale to 192.

After changing any of these, bump `VERSION` in `sw.js` or installed apps keep
the old icons from cache.

The five `screenshot-*.png` in `manifest.json` are what Chrome and PWABuilder put
on the install prompt, so they have to look like the app that is actually shipping:

```bash
node test/screenshots.mjs
```

That renders them from the real page against the test stub. A screenshot taken on a
phone, of a real run, is better — this is the floor, not the ceiling.

The service worker caches static assets, and clips somebody has actually played from R2,
kept by their path rather than their signed URL so a rewatch is not another download
(`MEDIA` in `sw.js`, the 40 most recent). Everything from Supabase (sign-in, database,
signed URLs for anything still in its bucket) always goes to the network, so the worker
can never serve a stale feed.

The Supabase library is vendored under `vendor/` and precached rather than pulled
from a CDN. An installed app is often opened before the phone has a connection, and
every line of `index.html` depends on that file: when it did not arrive, the page
came up blank with nothing on it. See `vendor/supabase-js-2.49.4/README.md` for how
to move to a newer version.

## When notifications stop

Nothing anywhere says so. `pg_net` sends the call and throws the answer away, so a push
that never went out looks exactly like one that did. The answers are kept for a while
though, and they say which of the two failures it is:

```sql
select created, status_code, content from net._http_response order by created desc limit 10;
```

| What comes back | Where it stopped | What it means |
| --- | --- | --- |
| `403 forbidden` | Inside the function | The secret the trigger sent is not the secret the function holds. |
| `401 UNAUTHORIZED_NO_AUTH_HEADER` | Supabase's gateway, before the function | That function has **Verify JWT** switched on, so the call never arrives. |
| `200` | Nowhere | It went. |

Rows landing exactly on the hour are the `wheelday` cron; anything else is somebody
posting, commenting, liking or inviting.

### 403: the secret

Every trigger calls the `notify` function with a shared secret. Older blocks in
`schema.sql` carry that secret as the literal placeholder `'<HOOK_SECRET>'`, so re-running
one of them — which is what happens when a later feature block gets pasted in — replaces a
working trigger with one that sends the string `<HOOK_SECRET>`. The same 403 comes back if
`HOOK_SECRET` was never set on the function at all, because an unset one can never match.
So set both ends explicitly, to the same value:

1. Edge Functions → Secrets → `HOOK_SECRET`.
2. `alter database postgres set app.hook_secret = 'that same value';`
3. Run the v16 block at the bottom of `schema.sql`.
4. In a **new** SQL session: `select coalesce(current_setting('app.hook_secret', true), '') <> '' as secret_is_set;`

### 401: the gateway

`wheelday` guards itself with the same shared secret `notify` does, so it wants the same
setting: Edge Functions → `wheelday` → turn **Verify JWT** off (`--no-verify-jwt` if you
deploy from a terminal). With it on, the gateway rejects the cron job before the function
runs, which is why spin-day reminders can be dead while everything else is merely wrong.

To check either from outside, without waiting for someone to post:

```bash
curl -i -X POST https://<project>.supabase.co/functions/v1/notify -d '{}'
# 403 forbidden  -> deployed, running, and guarding itself. Good.
# 401 ...        -> Verify JWT is on; the gateway is answering, not the function.
```

The old check, for whether the placeholder is what is in the trigger:

```sql
-- Is the placeholder still sitting in the trigger?
select prosrc like '%<HOOK_SECRET>%' as placeholder_left_in
from pg_proc where proname = 'notify_hook';

-- What did the last few calls actually come back with? 403 means the secret is wrong.
select created, status_code, content from net._http_response order by created desc limit 10;
```

The fix, and the reason it cannot happen again, is the v16 block at the bottom of
`schema.sql`: the secret moves out of the function body and into a row in `private.config`,
which re-running the block cannot touch, and a missing one is written to the Postgres log
instead of being swallowed. Run the block, then write the value once:

```sql
insert into private.config (key, value) values ('hook_secret', 'the-real-secret')
  on conflict (key) do update set value = excluded.value;

select left(value, 6) || '…' as hook_secret from private.config where key = 'hook_secret';
```

It has to match the `HOOK_SECRET` set on the edge functions. That one is project-wide, so
it covers `notify` and `wheelday` together. Supabase masks it after it is saved, so if you
cannot read it back, overwrite both ends with a new value rather than trying to recover it.

A database setting would read better than a table, but `alter database ... set` on a custom
parameter needs superuser and Supabase does not hand that out — it fails with
`permission denied to set parameter`.

## When the app cannot load

An installed app can sit closed for days, so its access token has almost always
expired by the time it is opened again, and the first thing it does is talk to the
network. All three of those go wrong far more often than they do in a browser tab,
so nothing in the load path is allowed to leave an empty page behind:

- The page paints a splash before the first request, so a slow or hung session read
  shows something rather than nothing.
- An expired token gets one forced `refreshSession()` and one retry. If that fails
  the app falls back to the sign-in screen instead of dying half-loaded.
- Anything else lands in the banner at the bottom of the screen with a Retry button.
  Errors during load never use `alert()`: a modal you dismiss into a blank page is
  what the old behaviour amounted to.
- `onAuthStateChange` keeps the UI honest when the library ends the session on its own.

## Going into something, and coming back out

A profile, a group, Settings and the three legal documents all open *over* whatever screen
you were on. Every one of them needs a way back that puts you where you were, and a move
you can actually see — redrawing `#app` in place and calling it a transition is what made
the whole thing feel like nothing had happened.

**The move.** Two fixed layers, `#ghost` and `#dim`, sit either side of `#app` depending on
which way you are going. The screen coming in travels the full width; the one it covers
eases back 22px behind a dim. Both layers are `position: fixed`, so a screen sliding a whole
width sideways can never widen the page or move where the document is scrolled to.

The ghost holds a screen held still, pulled up by however far it was scrolled so it shows
exactly the slice that was on screen. The screen being *left* hands over its real nodes
rather than a copy of its markup — a second copy of a live screen means two elements with
the same id and two of every class, and that is the kind of duplication that is invisible
until something queries the document and finds the screen on its way out. (`watchClips()`
did exactly that, and is now scoped to `#app`.) Moving the nodes also keeps a playing clip
playing on the way past. The screen being dragged *towards* has nothing to hand over,
because it does not exist yet, so that one really is markup — which is what `screenHTML()`
is for: it builds any screen without putting it anywhere.

**The drag.** Pull left-to-right from anywhere on a stacked screen and it follows your
finger with the destination already behind it. Past a third of the width, or a flick over
0.35px/ms, it carries on; under that it falls back, which has to be as smooth as leaving or
the gesture feels like a trap. `backAction()` decides what the gesture takes off, in the
order `render()` draws them, so the two cannot disagree.

**The back button** is a circle with an arrow in it. The muted "‹ Back" text link that used
to be there was missed so reliably that people thought there was no way back at all.

**Where you were** is remembered on `backY` and put back twice — once immediately, once on
the next frame, because a long feed has not finished laying itself out when the first one
runs. The position is read *before* the screen is redrawn, since rebuilding `#app` changes
how tall the page is and the browser clamps the scroll to fit before anything could read it.

`personView()` draws the same screen for the Profile tab and for a profile opened over
something else. `S.who` is what tells them apart: set means it was opened over something, so
it gets the back button instead of the header with the gear.


A profile, a group, Settings and the three legal documents all open *over* whatever screen
you were on rather than replacing it, so every one of them needs a way back that returns
you to where you were. That is one pair of functions, `stackOn()` and `stackOff()` in
`index.html`: going in pushes the scroll position onto `backY` and slides the new screen
in, coming out pops it, slides back, and puts you where you were. Switching tabs empties
the stack, because a tab is not a way back out of anything.

The position is read *before* the screen is redrawn — rebuilding `#app` changes how tall
the page is, and the browser clamps the scroll to fit before anything could read it — and
put back twice, once immediately and once on the next frame, because a long feed has not
finished laying itself out when the first one runs.

`personView()` draws the same screen for the Profile tab and for a profile opened over
something else. `S.who` is what tells them apart: set means it was opened over something,
so it gets a back button instead of the header with the gear.

## Your profile holds everything; everyone else's holds what you chose

Your own profile is where you go to find your own work, so every post you ever made is on
it. The ones other people can see wear an eye in the corner of the tile, and the sentence
above the grid says which is which. Anybody else's profile holds only what they marked,
exactly as before.

`loadProfile()` drops the `on_profile` filter for your own id and nothing else. What other
people are served is decided by the policy in the database rather than by that line, so the
filter coming off cannot show a private post to anyone but you. **This needs the v26 block
of `schema.sql`**: a post in a group you have since left is yours, but `is_member()` is
false and `on_profile` may be false too, so without `user_id = auth.uid()` on the select
policy your own rows are invisible to you.

### One post, opened on its own

Tapping a tile opens that post in `#one`, a layer over the screen. It is a layer rather than
a screen because a tile can be a post from a group this account is not in, so sending you to
the feed to find it would send you nowhere. Three things follow from it being a layer, and
all three were wrong:

- `watchClips()` was scoped to `#app`, so the clip you had just tapped through to was the
  one element on the page that never got its source. It sat there black and the tap had to
  fetch, sign, attach and start it all at once. The selector now names `#one` as well.
- It was drawn once and never again, so a reply written there did not appear until it was
  closed and opened, and a like counted up everywhere except in front of you. `redraw()` is
  what `render()` uses on `#app`, and it now runs over `#one` too — keeping the playing clip,
  the half-typed reply and the open emoji tray, which is what `redraw()` was always for.
- The screen's own back-drag works off `#app`, so a pull on this one slid the feed out from
  under it and left it sitting on top of the result. It has the same gesture on itself now,
  and needs no ghost: what it is covering is really there, not a photograph of it.

`postById()` is the other half. The feed carries the last two hundred posts; a profile grid
is fetched separately and reaches further back and into groups this account is not in. Any
function taking a post id has to look in both or it works in the feed and quietly fails
everywhere else — which is what left `freshUrl()` unable to re-sign a clip on somebody's
profile, so the one retry that would have fixed it could never fire.

## Proof on a story

The ⋯ on your own post offers to put it on your story. It goes on as a **card** — inset, a
little off square, with the story's own background showing past its edges — because that is
what it is: a thing lifted from somewhere else and stuck on. Filling the screen with it would
say it was shot for the story. It drags about the card like the words and the stickers do,
by the same `dragify()`, and tapping it while somebody is watching opens that post.

The story points at the post rather than carrying a copy of it. Copying would double what a
minute of video costs against a 1 GB bucket for something that is gone in a day. What makes
pointing safe is that sharing puts the post **on your profile**, and a post on your profile
is readable by exactly the people a story is — `can_see_user()` decides both — so there is
nobody who can be shown the card and cannot be shown what is on it. The sheet says that
before it does it rather than after.

It needs no new table and no new block of `schema.sql`. The post id lives in `style`, the
jsonb that already holds everything about how one story looks, as `post` with `px`/`py` for
where it was dragged to. `storyPosts()` fetches the ones the feed does not already carry —
somebody's older post, or one in a group shared with them but not with you — and signs them,
only when a story on screen actually points at one. A post that has gone since draws as a
card saying so rather than as a hole.

## The bar at the bottom, and putting it away

`showErr()` carries two different things and they want opposite treatment. A load that
failed keeps its bar up: there is a Retry on it and the app is showing whatever it had
before until that is pressed. Anything caught by the last-resort `error` and
`unhandledrejection` handlers is a report of something that has already happened, with
nothing to press — so it says its piece, offers no Retry, and goes after nine seconds.

Both can be dismissed. There was no way to put the bar away at all before, so a fault that
repeats on every load meant a bar parked across a working app for the rest of the session,
which is exactly what "it never goes away" described.

`noise()` is the short list of rejections that never reach it: a clip swapped out while it
was starting rejects with `AbortError`, a browser that will not start one unprompted rejects
with `NotAllowedError`, and a request dropped because the screen it belonged to has gone
rejects with nothing worth reading. None of the three is a fault anybody can act on.

## What is happening while you are looking

One channel for the whole app rather than one per screen: what you can see changes as you
move about, and a subscription torn down and rebuilt on every navigation is one that is
sometimes missing.

**Nothing patches `S` by hand off a payload.** A row arriving is only a reason to *ask*, and
`load()` already knows how to ask properly — an update that gets one table right and its
neighbour wrong is worse than a round trip. Bursts are collapsed on a 600ms timer, so ten
people liking a post at once is one load.

**Realtime has to be switched on per table** in the Supabase dashboard (Database →
Replication); the v29 block adds them to the publication. Where it is not on, none of this
fires and the app behaves exactly as it did before: the visibility refetch, and in a chat
`refreshChat()`. Row level security still decides who hears what — a publication grants
nothing a policy does not already allow. There is a boot test for the app with no realtime
at all, because this must never be something the app needs in order to work.

### The line down from the top

A push notification is for somebody who is not looking. `#drop` is the other half, and it is
not a notification: it lives in the app, it goes away after five seconds, and the whole card
is the way to the thing it is about.

Two things never earn one, and both were asked for:

- **Somebody in your group posting.** The feed fills in underneath you, and a banner would
  only say what you can already see.
- **Anything in the chat that is open in front of you.** You are reading it.

Neither is a special case bolted on: `bannerFor()` returns nothing for `posts` at all, and
returns nothing for a message whose chat is `S.chat`.

Banners are **resolved after the load, not off the payload**. A row names ids, and whether a
comment is on your post — or who somebody is — is only knowable once the tables it points at
have caught up. `goTarget()` is the dispatch a banner and a notification both go through, so
tapping either lands in exactly the same place; it checks that a chat key names a real
conversation rather than that it is shaped like one, because a key that looks right and
points at nobody opens an empty chat with "?" at the top of it.

### Two things that happen at a time rather than because somebody did something

`wheelday` already ran hourly on `profiles.tz` to work out whose morning it is. It answers a
second question on the same beat now — whose evening it is, and who has not finished — so
there is no new cron job, no new function and no new secret. `day_due_now()` claims each
reminder as it returns it, the same as `wheel_due_now()`, so an overlapping run cannot chase
anybody twice, and it leaves out a post an upheld flag took off the day, or the reminder
would say a day was finished that the app shows as open. A rest day is not a day anybody is
behind on.

The other is **somebody saying yes**. A friend request accepted and a group invite accepted
both end as a row, and until now whoever sent the invitation heard nothing at all.
`notify_hook()` gained one field for it: a friendship names a pair and nothing else, and
`auth.uid()` is the only thing that knows which half just accepted — and it is only knowable
in the trigger, because by the time `pg_net`'s call lands there is no session left to ask.

**This needs the v29 block of `schema.sql`**, and `wheelday` redeployed as well as `notify`.

**The lapsed one says how long it has been** (v63). Somebody with nothing posted for three
days gets it at the hour the window would have opened, in place of the window message, so it
is still one a day. `notices_due_now()` hands back `since_days`, the days since their last
post that still stands: three to six say "Four days since your last one", and from seven on it
is a different line, "10 days since your last post, and you're falling behind. Mornings is
relying on you." Without the number (before v63, or somebody who has never posted) it says
three days, as it always did.

## Talking to each other

Two kinds of chat and one table, because a message is a message. A group's chat **is** the
group: every group has one the moment it exists, with nothing to create and nothing to join,
and anybody who joins later can read all of it, the way a channel works. A private one is a
pair of friends, and the pair is stored sorted — which is exactly what `friendships` already
does, so "is there a chat between these two" and "are these two friends" are the same shape
of question. A row is one or the other, never both and never neither, and that is a
constraint rather than a convention.

Writing needs one thing more than reading: a private chat is **between friends**. Somebody
who can see you is not somebody who can message you.

Text only. Proof is what the video budget is for, and a chat that can carry clips is a 1 GB
bucket with a hole in it.

The way in is the icon at the top right of the feed, with what is waiting on it. A group's
own chat is also on the group screen, and a friend can be messaged straight from Friends —
`openChat(key, from)` takes where it was opened from, so the way back is the list when it
came off the list and the group when it came off the group.

**The tab bar goes away for the length of a conversation**, the way it does in every app
that has one. Not only because it would sit under the box you type in: the box is pinned to
the bottom, and it used to move whenever the keyboard class flipped — including between the
press and the release of a tap on Send, and a press and a release in two different places is
not a click the browser ever reports. So Send did nothing, silently. The box now follows the
viewport on `--vvb` and rides the keyboard up on `--kb`, in one expression with nothing in it
that flips on focus alone.

`redraw()` learned about the composer for the same sort of reason. A conversation redraws
itself every few seconds while it is open, so it is the one screen where a redraw is most
likely to land mid-sentence; what was typed and where the caret was are carried across, and
focus is put back, or the keyboard slides away under somebody mid-word. `refreshChat()`
avoids the question entirely by swapping only the lines — two queries rather than the twenty
a whole load runs, because nothing else on the page changed because somebody typed.

That poll is a **stopgap** and is marked as one. It goes when the realtime pass replaces it
with a subscription.

**This needs the v28 block of `schema.sql`**, and the `notify` function redeployed for
`message` and `message_reaction`. Until the block is run the tables do not exist, the app
loads them softly, and no way in is offered anywhere — same as flags, same as comments.

## Questioning somebody's proof

A flag is one person saying a post does not meet the challenge, and the group deciding. It
is deliberately not a report to a moderator: there is no moderator, and the people who know
whether twenty pushups were twenty pushups are the people in the group.

The outline beside the like and the reaction opens a sheet asking why — the reason is what
everybody else votes on, so there is no flagging without one. It fills in once a flag exists,
and a line across the bottom of the post says where the question got to, on your own post
too, which carries no flag button at all.

**What an upheld flag does** is stop the post counting towards its day. The clip is not
deleted and nothing on it is rewritten — the group can still watch what it decided about.
The day simply goes back to what it was without it, and every rule already written on top
of the totals follows on its own: the chips, the streak, the completion rate, whether a
challenge is finished. None of them know flags exist. A flagged day that is never redone is
an ordinary missed day, with no special case anywhere.

That is also why nothing here writes to `posts`. A column there would have to be written by
something, and the only things allowed to write a post are its author and
`post_edit_guard()`, which exists precisely to stop a post changing after the group saw it.
So the post is left alone and the flag carries the verdict, which the app reads off rows it
already loads.

**Three rules are in the database** rather than in the page, because all three stop being
true the moment somebody writes their own request: you cannot flag your own post or vote on
the flag against it; one flag per post, ever, so a post the group already stood behind is
not re-litigated; and **when it closes is the database's**, not the browser's — a `closes_at`
the client picks is a clock the client can move.

It closes **three hours before the flagged person's own midnight**, wherever in the world
they are, worked out from `profiles.tz` — the same column the spin-day reminder runs on —
so there is still time to redo it. A flag raised after that hour has already gone gets half
an hour instead, so a late one still decides today rather than expiring on the spot or
running past the day it is about. Everybody eligible having voted closes it early.

**More agreeing than not upholds it; anything else, a tie included, leaves the post
standing.** A tie is not a coin toss — the post stands and its day stays counted, exactly as
if nothing had been said.

`close_due_flags()` is the one thing that writes an outcome, runs as the owner, and decides
by the same rule however it was reached: from the app at the top of every load, so whoever
is looking sees a result rather than a dead clock, and from `pg_cron` every ten minutes for
everybody who is not. Ten rather than the hour the wheel reminder uses, because a flag
closes at whatever minute its half hour lands on and a result fifty minutes late is one that
arrives after the person could have done anything about it.

`leftOf()` and `keepClocks()` are the running clock. One interval for every clock on the
page, started when there is one and stopped the moment there is not, because `render()`
calls it after it draws — a timer running on a screen with no clock on it is a wake-up every
second for nothing. A clock reaching zero asks the server for the answer rather than working
one out, throttled on `lastLoad`.

**This needs the v27 block of `schema.sql`.** Until it is run the two tables do not exist,
and the app loads them softly and draws itself without the feature — the same way comments
have worked since v2. A feature that is not switched on must not be a page that will not
come up. It also wants the `notify` function redeployed, which adds `flag` and `flag_closed`.

## Stories are one line, not one person

`storyPeople()` decides the order once and both the row and the viewer use it: yours first,
then anyone with something unseen, then everyone you are already caught up with. Somebody
already watched stays in the line — being able to go back to them is the point.

The viewer takes a snapshot of that line when it opens and holds it. Working it out again
on every step would reshuffle it underneath you, because watching somebody moves them out
of the unseen half and the next swipe would land on a stranger.

`neighbour(d)` says what one step along the line *is* without going there, and `stepStory()`
goes there. Asking rather than doing is what lets a swipe put the answer on screen beside
the story you are still holding: the moment a drag turns out to be sideways, `armSlide()`
builds that neighbour with the same `paneHTML()` the current one was built with — a
neighbour drawn by different code is a neighbour that looks subtly wrong for the half second
it is up — and drops it into the strip. Then the pair of them move with your finger.

Nothing at either end of the line: it pulls back at a third of the distance and lets go,
rather than tearing off the edge. Thrown forward past the last story is still the way out,
the same as tapping past it.

### A tap walks, a swipe leaves

The two gestures do different things, which is what every story viewer settled on and what
v66 had wrong by making them identical:

- **A tap** moves one story. Within the same person it is **instant** — no second pane, no
  slide, no wait. Two of somebody's own stories are not two people, and sliding between them
  said they were, which is the whole of what was wrong with it. Crossing to the *next person*
  slides, because that really is a journey.
- **A swipe** leaves this person for the next one, whatever else they posted. The rest of
  somebody's stories is not something you drag through one at a time; that is what tapping
  is for. `neighbour(d, cross)` is the one function both ask, and `cross` is the only
  difference between them.

`stepStory()` is the single place that decides whether anything moves, so the clock running
out and a clip ending take the same path as a tap. A step already in flight is left alone —
the strip being armed is what says so, and a second step during those 320ms would land on
the wrong story. Motion turned off in the phone's settings goes straight to the far side.

### The bar is the motion, once the slide is gone

With another of the same person's arriving instantly, the progress bar is the only thing
that moves — so it has to really run. The segment being watched fills over the story's own
length: five seconds for a card or a picture, the clip's own duration for a clip, read off
the file once it says so. It is one inline CSS animation rather than a timer of its own, so
the browser keeps it in step without waking anything up, and it starts from **how much has
already gone** rather than from zero — `paintStory()` runs again every time somebody reacts
to a story, and a bar that restarted then would be lying about the clock.

**Press and hold** and it waits for you: the clock, the clip and the bar stop together, and
the time spent held never happened as far as `S.story.at` is concerned. Not on the buttons
along the top and bottom — holding the close button is not asking for more time. A hold ends
in a click the browser sends afterwards, and that is swallowed the same way a swipe's is,
because neither is a tap.

The tap zones cover the whole face, so a swipe that starts and ends inside one would step
twice — once on the swipe and again on the click the browser sends afterwards — and the
click is swallowed rather than the zones made smaller, because tapping to step is how a
story has always worked.

### Why a drag is one write per frame

A finger sends more `pointermove` events than there are frames, and every transform written
between two paints is work the screen never shows. Each drag — a screen going back, a story,
a post opened on its own — records where the finger is and writes the layers once, in
`requestAnimationFrame`. On release the pending frame is cancelled, or it would land after
the animation's first keyframe and write over it.

One more thing is about the first frame of a move rather than the rest of it. `#app` is
promoted to its own layer from the moment a finger goes down on a screen that has a way
back (`:root.grabbing`), before it has moved at all, and for the length of a button-driven
move (`:root.moving`). Promoting it always would cost a layer on every screen; promoting it
on the first frame of a drag is a hitch on the first frame of a drag — the browser deciding
mid-gesture that a screen it was painting in place now needs compositing.

### Nothing sticky, nothing fixed, on a screen that moves

The chat bar and the flag bar were briefly `position: sticky`, and both screens glitched on
the way out — swipe or button — while every other stacked screen was fine. A sticky element
stops sticking the moment its screen is transformed or lifted into the ghost (WebKit treats
a transformed ancestor as the end of its scrollport), so the bar snapped to wherever it sat
in the flow, which after a scroll is off the top of the screen.

The flag bar simply is not sticky now. A conversation is built the way every chat is: a
column the height of the screen less the keyboard — the bar, the lines, the box — where only
the lines scroll, inside their own box. Nothing on it has to hold still against a page that
is moving, because the page does not move; the whole column is transformed as one. That
also removed the window-scroll-to-the-end dance and the fixed-position composer, whose
arithmetic against the keyboard is now just the column being shorter. `margin-top: auto` on
the first line keeps a short conversation at the bottom without `justify-content: flex-end`,
which makes the top of a long one unreachable.

The tab bar is faded out for a conversation rather than hidden, on the same curve and over
the same time as the screen arriving. Popping out of existence over a screen still sliding in
read as a fault.

### Back is always the hub

Back out of a conversation is the chat hub, however the conversation was reached, and back
out of the hub is wherever you were before any of it — a group, Friends, the feed — at the
spot you left it. A thread opened from anywhere but the hub has no hub underneath it to go
back to, so `openChat()` puts one there: an extra entry on `backY`, at the top of the page,
above the entry for the screen you came from. The first back pops the hub, the second pops
the screen, and the drag-back gesture — which pops one entry per screen — needs no special
case for it.

A flag is the other way round: opened from the flags list it goes back to the list, opened
from the post it is about it goes back to the post. `S.flagFrom` remembers which, because
skipping the list on the way out was a bug the phantom-entry trick would not have fixed —
there the list is a real screen with a real scroll, not a hub to route through.

### Under the notch

The status bar is translucent and the page runs under it, so anything at `top: 0` with a
few pixels of padding is under the clock. Every header pads by `env(safe-area-inset-top)`;
the chat bar and the flag bar did not, and a bare back button as the first thing on a
screen did not either. `#app > .backx` is the one rule for the latter, and both bars carry the inset now.


`storyPeople()` decides the order once and both the row and the viewer use it: yours
first, then anyone with something unseen, then everyone you are already caught up with.
Somebody already watched stays in the line — being able to go back to them is the point.

The viewer takes a snapshot of that line when it opens and holds it. Working it out again
on every step would reshuffle it underneath you, because watching somebody moves them out
of the unseen half and the next swipe would land on a stranger.

`stepStory()` walks it end to end: off the last of somebody's stories is the next person's
first unseen, off the front is the one before's last, off the end of the line is the way
out. Swiping and tapping are the same step. The tap zones cover the whole face, so a swipe
that starts and ends inside one would step twice — once on the swipe and again on the click
the browser sends afterwards — and the click is swallowed rather than the zones made
smaller, because tapping to step is how a story has always worked.

## A picture for a group

The same bucket, the same crop sheet, the same 512px square JPEG a person's picture is —
`groupDlg()` reuses `openCrop()`, `useCrop()` and the held `avatarFile` outright, so there
is one picture pipeline in the app and not two. `gav(g)` is the drawing, and differs from
`av(u)` only in what it falls back to: the group's first letter on the mark colour rather
than a person's initial on ink, so the two are told apart at a glance in a list holding both.

What is genuinely different is **where the file goes**. The avatars policies key on the
first folder being your own user id, and a group is not a user, so a group's picture lives
at `g/<group id>/<timestamp>.jpg` and the policy asks the question the `groups` table
already asks about editing one — are you in it. Any member can change it, which is exactly
what `members edit the group` allows for the name and the quotas, and a picture is not a
stronger thing to change than the name.

The upload happens **after** the row is written, because a new group has no id to file a
picture under until it exists. A picture that will not save cannot take the name and the
quotas with it: those are already written by that point, so the failure says so and leaves
them alone. **This needs the v30 block of `schema.sql`**; without it the picture is the only
part that does not save, and it says which block is missing.

## Every way out of the camera

`useTake()` is the only one that keeps what was filmed. Every other — ✕, Escape, the phone
taking the app away — puts it down, and puts down the line about it on the post sheet at the
same time, which is what `dropTake()` is for: a sheet that goes on saying "Recorded · 3.2 MB"
about a clip that is no longer anywhere is worse than one that says nothing.

**Escape reached none of this.** A `<dialog>` closes itself on Escape without going near the
button's handler, so the camera was left running, the review was left up, and the take stayed
on `recorded` — through closing and reopening the camera, because opening one does not clear
a take either. The tidying now hangs off the dialog's own `close` event, so there is one way
out however it was asked for.

**Closing on a recording in progress is still a stop, not a discard.** What was filmed up to
that point is worth being asked about, and tearing the camera down first would lose the end
of it. That is a decision with a test on it, and it is not the same thing as Escape.

## The profile picture

Both ways in — **Camera** and **Choose a file** — end at the same circular crop sheet
(`#crop` in `index.html`), and nothing is uploaded until Save. The circle you frame it in
is the circle it ends up in, so it is the preview as well; there is no second confirmation
screen after it.

Drag to move, pinch or scroll or use the slider to zoom. Panning is clamped so an edge can
never be dragged inside the circle. What is saved is a **512px square JPEG**, not a circle:
`.av` is round in CSS, and a picture with transparent corners is a PNG several times the
size for something nobody ever sees.

The camera is the same one the rest of the app uses, opened with `openCam('avatar')`. For a
profile picture it opens on the front camera (without changing which way the camera opens
for a post, which is remembered separately), the video/photo switch is hidden because a
profile picture is never a clip, and the shutter goes straight to the crop rather than to
the camera's own review.

**It does not flip your face.** The front camera preview is mirrored, the way every phone
camera shows it. Proof and stories are saved unmirrored — that picture is of the world. A
profile picture is of you, and what you framed it against was the mirror, so the flip is
kept and the face that lands is the one you were looking at. `mirrorShot()` is the one line
that decides this.

`test/crop.test.mjs` lifts the maths out of `index.html` between the `crop:start` and
`crop:end` markers and runs it: the source rectangle for square, landscape and portrait
pictures, dragging, the zoom floor, the mirror rule, and a property check over awkward
shapes and zooms that the drawn rectangle is always inside the picture. A rectangle that
reads off the edge puts a transparent band down the side of somebody's avatar, and nothing
on screen would say so. `test/boot.test.mjs` drives the whole thing against a real camera.

## What people agree to, and what they cannot type

Three documents live in `index.html` as the `LEGAL` object — a privacy policy, a note on
cookies and local storage, and community guidelines. They are in the page rather than on
pages of their own because the app is one file behind a service worker: a separate page
would be another thing to precache, style, and get wrong offline.

They are reachable from the welcome screen, from the signup form, and from Settings.
Signing up requires ticking a box, and the tick is written to `profiles.terms_accepted_at`
along with `terms_version`, so it is always possible to say which wording somebody agreed
to. **This needs the v25 block of `schema.sql`.** Until it is run the columns do not exist,
and the app deliberately treats that as nobody being held to anything rather than putting
an accept screen nobody can dismiss in front of every account.

Anyone who signed up before v25 ran has `null` there and meets a one-time accept screen on
their next open. If a document changes in a way that matters, bump `TERMS_VERSION` in
`index.html`.

### The word filter

It does not say the word back. Whoever typed it knows which one it was, and quoting it puts
the thing the filter exists to keep off the screen onto the screen, in an alert, in front of
whoever is holding the phone. The notice says that some of the language cannot go on Quota
and which kind it was, and stops there. The test for it takes the word out of the page at
run time rather than carrying one, for the same reason.

`badWords()` in `index.html` refuses slurs, sexually explicit words and strong swearing
anywhere text is typed — captions, comments, stories, group names, metrics, bios,
usernames. Mild swearing (damn, hell, crap) is deliberately allowed.

It is enforced in **one** place: a `submit` listener on `document` in the capture phase,
which runs before any form's own `onsubmit` and stops it ever being reached. Adding a form
does not mean remembering to add a check. The story editor is the only text box that is not
in a form, so `postStory()` calls the check itself.

Two kinds of match, because one rule cannot serve both. The `any` lists are looked for
anywhere inside what was typed, which is what catches a username like `fuckyou123`; every
word in them is a string no ordinary English word contains. The `word` lists are matched
whole, because each entry sits inside something innocent — assess, raccoon, analysis,
Pakistan, peacock, flame retardant. `NOTBAD` is the short list of place names that contain
a banned word outright, Scunthorpe being the famous one.

`test/language.test.mjs` lifts the filter straight out of `index.html` — between the
`filter:start` and `filter:end` markers — and runs it, so the list and the test cannot
drift. Half the cases are sentences that must **not** be caught; a filter that blocks
"assess" is worse than no filter at all. If you move the filter, move the markers with it.

The filter runs in the browser, which is where the typing is. It is not a server-side
guard, and somebody writing their own requests to Supabase can still put anything they like
in a row. Making it airtight means a trigger on `posts`, `comments`, `stories`, `groups`
and `profiles`; worth doing the first time somebody bothers.

## Your streak, the crew bonus, and forfeits

**The big number is yours.** Home, the group screen, member rows and profiles lead with
each person's own run in that crew (`personalRun`). The old group streak, the days
everyone showed up, is still there underneath as the "Crew bonus".

- **One pass a month.** The first day in each calendar month someone misses after joining
  is covered, and the streak carries on. It is always the first miss, never the latest,
  so a day that was covered stays covered and no forfeit turns up after the fact.
- **Rest days never break it**, and do not count toward it either.
- Nothing is stored: the run is worked out from posts, so it needed no migration.

**The number at the top of Home is every group at once** (`overallRun`, "day streak · all
groups"): the days in a row you did something somewhere. In groups A and B, finishing A on
Monday and B on Tuesday is a 2 day streak, though each group's own is 1. A day counts if any
group counted it (a day group's quota on one of its days, or anything posted towards a week,
a month or a year); a day a group's pass covers is covered; a day every group rests neither
adds nor breaks; and it breaks on a day something was expected (a day group's day, or a day a
week, a month or a year could not do without, `dueToday`) and nothing counted. Today never
breaks it until it is over. The profile, the colours (`stageOf(myStreak())`), the widget
(`streak`, `unit`, and `done`: something finished in at least one group today), the badges
and the confetti all read this one number. Each group's own streak is unchanged, and so is the
countdown, which is about what is still owed.

**A forfeit is optional and only words**, sixty characters at most, through the same word
filter as everything else ("buys coffee", "does 20 pushups on camera", ...). Only the
person who made the group sets, changes or clears it, when making it or from Manage.

A day is owed when it closed, a forfeit was set before it, the person had joined, it was
not a rest day, they did not finish, and their pass did not cover it. Only the last
fourteen days are shown. There is no cron: the first phone that opens and sees an owed
day writes a row to `forfeit_settlements` with `settled_at` empty (duplicates are
ignored), and that insert is what sends "Sam owes the crew: buys coffee" to everyone else.
Somebody else marks it paid, which fills `settled_at` and `settled_by` and tells the
person who owed. The database refuses anyone marking their own.

| Where | What |
| ----- | ---- |
| `schema.sql` v45 | `groups.forfeit`, `forfeit_since`, `group_members.joined_at`, `forfeit_settlements` with its policies, and the two notify triggers |
| `supabase/functions/notify/` | `forfeit` and `forfeit_paid`, muted groups respected |
| `app/index.html` | `personalRun`, `owedIn`, `noteForfeits`, `markPaid`, the Owed card and the home banner |

## How often: every day, set days, days a week, per month, per year

A group has one of five schedules (`groups.schedule`, schema v60). Streaks are counted in
the schedule's own unit, still worked out on the phone from posts (`personalRun`, which hands
anything that is not a day to `periodRun`).

| Schedule | The quota is | A unit counts when | Pass |
| -------- | ------------ | ------------------ | ---- |
| `daily` | a day's | the day's quota is hit | one a month |
| `days` | a day's, on `active_days` | the day's quota is hit; other days are stepped over | one a month |
| `weekly` | a day's | the day's quota is hit on `per_week` (1 to 6) days of a Monday-to-Sunday week | none |
| `monthly` | a month's total | every post's amount, added up, reaches it by the month's end | none |
| `yearly` | a year's total | the same, by 31 December | none |

The stretch still running never breaks a streak: it counts as soon as it is done. A forfeit
is owed for a whole week, month or year that closed short (kept under its last day), within
the same fourteen days as a day. The server only has to know when to nag: `quota_owed()` and
`goal_due()` make a week quiet until the days left are only just enough, and a month or a year
quiet until one reminder (`period`) in its last three days if the total is short. A group from
before v60 with fewer than seven days set is moved to `days`; the app reads the same thing
off `active_days` until the block is run.

**Posting is camera first.** + opens Quota's camera for the first group that still needs
something (a pill at the top says which, and a tap moves it on); the shot lands on one Post
screen: how many (filled with what is left today, blank for a total), a "Counts for" chip per
group with the same metric, a caption, and the profile tick under More. The group page has
one Crew list, and History holds This month and Recaps.

**A post can be 0** (schema v61: `posts.amount >= 0`, was `> 0`). It goes up like any other
post, says "0 miles", and adds 0 to every total. Nothing special-cases it: a rule that asks
whether somebody posted (today unlocked, not lapsed) counts it, and a rule that asks whether a
quota was reached adds 0 to it. That includes a challenge day in a monthly or yearly group,
which needs at least 1 to have gone in with the challenge. Negative is refused, and so is an
empty How many: the app checks the box, and checks again before sending (`amountOf`), because
`+''` is 0.

## The month's awards

At the end of each month every group of two or more gets three (`monthAwards`): **Most in
one video**, the biggest single post towards the first quota; **Longest streak**, the longest
run of days in a row inside the month, counted the way a streak is (over rest days and the
month's pass), only for groups that count days; and **Never missed a day**, everybody who did
it on every day that was due (for a week, a month or a year, every one that closed in the
month made). Ties share an award. Voided posts are already out of `S.totals`, so they count
for nothing here either.

They are worked out on each phone, not stored when the month closes. Every phone in a group
holds the same history (every member's posts, blocked people's numbers and posts waiting on
a report included), the same members, join dates, passes and schedule, so every phone comes
to the same winners, and the rules for a day live in one place. Storing them would mean
writing those rules again in SQL, or trusting whichever phone got there first to write the
winners down honestly. The cost: a post voided after the month closed, or somebody leaving,
changes that month's awards, the same as it changes the streaks. Blocking somebody leaves
their award off your screen; it is never handed to the runner-up.

- **Recaps:** a month's recap opens on its awards, one to a dark full screen, a big number,
  the winner's face and name, and the rest of the month in a small "Also this month" box. A
  month with awards but no clips still gets a recap for them.
- **The group page:** "November awards", a soft rounded card with who is on track right now
  for each, the days left, and "Who's on track right now. Anyone can still take it."
- **Notifications** (schema v64, `day_notices_now()`): on the 1st, at the hour the window
  would open, "Mornings' October awards are in. See what you got."; with three days of the
  month left, to everybody but the leader, "3 days left to beat Sam's 120 pushups for Most in
  one video." Either stands in for that morning's window message, so it is still one a day.
  The server only ever needs the leader of Most in one video (`award_top()`), a single post's
  amount, so nothing about days is written twice.

## What a person sees when something goes wrong

Every error on screen goes through `friendlyError(err, fallback)`: it logs the real one
with `console.error` and shows a sentence a person can act on. "Copy details" on the
banner still copies the technical part for a bug report. `test/static.test.mjs` fails if
anything a person can see mentions `schema.sql`, Supabase or "block of" (the privacy
policy, which has to name Supabase, is the one exception).

## Tests

```bash
npm install                      # once: playwright, for the boot tests
npx playwright install chromium  # once
npm test
```

`npm test` runs everything, including the notification tests
documented further down. The two worth knowing about:

`test/static.test.mjs` needs nothing installed and checks that `index.html` and
`sw.js` still agree: nothing the page cannot start without may be loaded from
another origin, everything the page asks for exists and is precached, and a
changed precached file comes with a bumped `VERSION`. That last one is recorded
in `test/precache.lock` — when you change a precached file, bump `VERSION` in
`sw.js` and run `node test/static.test.mjs --update` to record it.

`test/boot.test.mjs` loads the real page in a headless browser with a stubbed
Supabase, so the load path can be put into states that are otherwise hard to
reach: an expired token, a refresh that fails, a session read that never
returns, the library failing to arrive. Every check is a way of breaking one
rule — whatever goes wrong, the app must never end up showing an empty page.
It is worth keeping honest, because a regression here is close to invisible:
the site went on working in a browser tab while the installed app opened blank.

It also records a real 1080p clip in the browser and posts it through the
dialog, then checks the bytes that actually reached the wire: that they are
smaller, that they decode at 720p with the full duration, and that the audio is
still on them. That recording is why the file takes a minute or so to run.

`supabase/functions/media/rules.test.ts` checks the rules R2 is guarded by against the
storage policies they copy, and `scripts/r2/migrate.test.mjs` (needs ffmpeg and `npm ci`
in `scripts/r2`) runs the copy to R2 and its report against a stand-in for both Supabase
and R2, with real clips.

CI runs all of it on every push and pull request.

## Wheels

A group can make everyone spin a wheel on a schedule. It is optional; a group with no
wheel behaves exactly as it did before.

A wheel is a **chain** of stages spun together on one schedule — usually "what is the
challenge" and then "for how many days" — because the chain is the thing that has a
cadence and a reminder, and the stages are what you watch spin. A group can have several
chains, each on its own schedule. Cycles are counted from an anchor date, so everyone in
the group is always on the same one, and missed cycles are gone rather than owed.

**The result is the database's, not the browser's.** `spin()` picks the slice and writes
the row before anything is shown; the page then turns the wheel to an answer that already
exists. Force-quitting mid-spin, a dropped connection and a second tap all land on the
same result, and there is no policy that lets anyone insert, edit or delete a spin by
hand. Each spin also stores the slices as they were, so editing a wheel later cannot
redraw a result somebody already got.

**Spinning is a rule, not a prompt.** A trigger on `posts` refuses to insert while a
wheel in that group is unspun. The app checks first and opens the wheel — from the feed,
or when you try to post — so the exception is only ever seen by someone going around the
page. Only the group with the outstanding spin is blocked; the others are untouched.

**A wheel belongs to whoever made it.** Anyone in the group can tap it to see what is on
it — they have to spin it, so they get to look — but only the maker can change the slices,
the schedule or delete it, and that is enforced by policy rather than by hiding a button.
A wheel left behind by someone whose account has gone is claimable by any member, so it
cannot end up frozen with nobody able to touch it.

**Anyone can sit out a cycle.** The choice is offered on the wheel itself, next to Spin:
you post without spinning it, nothing counts against you, and it comes back as normal at
the next cycle. It is stored on the same row a spin would use — one decision per person
per cycle — which is why the posting barrier lifts and the reminder stops chasing you
without either of them needing to know the feature exists. Everyone in the group sees
"sitting out" where they would otherwise see your result.

The choice is made **before** the wheel turns, never after: sitting out once a result
exists would be a way to walk away from an answer you did not like, so the database
refuses it and leaves the result standing. Going the other way is fine — change your mind
and you can still spin it before the cycle is up.

**The challenge rides on the post.** When you post, a checkbox says you did it with your
challenge, and the feed and the notification then say what was actually done — "Bob did 25
decline pushups" rather than "25 pushups". The post records the challenge text, not a
pointer to a wheel that can change later.

**Only the challenge that is yours counts.** Posting 30 knuckle pushups does nothing for a
decline quota: the day only fills for work labelled with the one challenge you are on.
A wheel may carry a "Someone else's challenge" slice — an instruction rather than a
challenge — and landing on it, and only then, lets you take one of the others' for the
rest of the cycle. That is what stops a wheel being optional; otherwise everyone could
simply help themselves to the easiest thing anybody got.

**A wheel with no day wheel on it means every day.** The day wheel says how many days the
challenge runs for; without one, it is the whole stretch until the next spin. That is
worked out from the wheel rather than read off the spin, so it is right for spins taken
before the rule existed.

Days fill themselves. A day counts when the posts marked with the challenge meet that
day's whole quota on their own — posts done without it neither help nor spoil it, so a day
is either a full day of the challenge or it is not. `public.wheel_days`, the old
tick-it-yourself table, is left in place but no longer written to. If the wheel
was set to break the streak, a cycle that closes unfinished ends the streak on the day it
closed. `hit()` stays about the quota alone, so the daily chips and the completion rate
keep meaning what they say.

### Spin-day reminders

Everything else the app pushes happens because someone did something. This one happens at
a time, so it needs two things the rest of the app does not: `pg_cron`, which calls the
`wheelday` function once an hour, and `profiles.tz`, which the browser fills in, because
the server has no other way to know when morning is for anyone. An unset or unrecognised
zone falls back to UTC.

`public.wheel_due_now()` works out whose local clock currently reads the wheel's reminder
hour, on a day that starts a cycle, without a spin already recorded — and claims each
reminder as it returns it, so a retry or an overlapping run cannot wake the same person
twice. Several wheels coming due together are one notification, not one each.

To set it up: run the v7 block (replacing `<HOOK_SECRET>` as in v4) and deploy the
function — `supabase functions deploy wheelday`. It needs no new secrets; it uses the
same VAPID pair and `HOOK_SECRET` as `notify`.

## Proof lives on Cloudflare R2

Clips, their stills and pictures are in the private R2 bucket `quota-proof` (schema v50),
because watching a file on R2 costs nothing and watching one in Supabase Storage was most
of what the project paid for. Avatars and group pictures stay in Supabase.

- **The `media` edge function** (`supabase/functions/media`, JWT required) is the only
  thing holding R2 keys. `sign-upload` builds the key itself
  (`{group_id}/{uid}/{timestamp}.{ext}`, or `stories/{uid}/…`) and hands back presigned
  PUTs for the file and its still, valid ten minutes, with the type, the exact size and
  `Cache-Control: private, max-age=31536000, immutable` signed in. `sign-view` signs GETs
  for a batch of paths. `delete` removes your own. Who may do what is the storage
  policies the Supabase buckets had, copied from `pg_policies` into `rules.ts` — see the
  comment at its top, including why "the group's maker removes proof" is not there.
- **A row says where its file is**: `posts.video_store = 'r2'` (or null for the Supabase
  bucket, which the app still signs the old way), and `legacy_video_path` where it was
  before it was copied. Stories have `media_store` / `legacy_media_path`.
- **Copying the old ones across** is `scripts/r2` — see its README. It never deletes
  anything in Supabase.
- **Secrets** on the functions: `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`,
  `R2_BUCKET`. `wheelday` uses them too, to clear expired stories off R2.

The bucket's CORS policy has to name every origin the app runs on, and allow the headers
an upload sends. Without `Cache-Control` in `AllowedHeaders` every upload's preflight is
refused; without an origin, uploads from it fail and land in the outbox:

```json
[{
  "AllowedOrigins": ["https://app.hitquota.app", "https://hitquota.app", "https://www.hitquota.app",
                     "https://quota-ari-d851.vercel.app", "https://quota-jet.vercel.app",
                     "capacitor://localhost", "quota://localhost", "https://localhost"],
  "AllowedMethods": ["GET", "PUT", "HEAD"],
  "AllowedHeaders": ["Content-Type", "Cache-Control", "Range"],
  "ExposeHeaders": ["Content-Length", "Content-Range", "ETag"],
  "MaxAgeSeconds": 3600
}]
```

The two `vercel.app` names are ones people actually open the app from (the request logs
say so), and the first post after the switch sat in the outbox until they were added. The
last three are the store apps: iOS serves the page from `quota://localhost` (the `scheme`
in `native/capacitor.config.json`), Android from `https://localhost`. Testing from a
Vercel preview or `localhost:<port>` needs that origin added too.

### Downloading less

- **The feed shows stills.** A clip is `<video preload="none">` with its still as the
  poster, and is given a source only when it is tapped. Stills themselves are only put on
  as a post comes near the screen.
- **The feed is paged.** It opens on everything posted today and the newest
  `FIRST_PAGE` before that, and fetches `PAGE` more as the end of what is shown comes up
  (or "Show more" is tapped). A day opened from the month fetches that day. The recaps
  read the whole history as names (`S.hist`) and sign their clips when they are opened.
- **One `sign-view` call per page.** URLs are kept in memory until five minutes before
  they run out, and a signed URL is the same for half an hour (`viewWindow()`), so the
  browser's own cache gets to answer too.
- **A clip you watched is kept** by the service worker, by its path.

## Limits worth knowing

**File size: 50 MB per file** (`MAX_MB` in `index.html`, `PROOF_MAX` in the media
function's `rules.ts`, which signs the size into the upload URL). R2's free tier is 10 GB
of storage with nothing charged for downloads; a ten-second clip is about 2.5 MB.

## Video is re-encoded before it is uploaded

The camera writes far more than a 4:5 card on a phone screen needs: an iPhone clip is
1080p or 4K HEVC in a `.mov`, about 12 MB for ten seconds, and a `.mov` in HEVC does not
play at all in Chrome on Android or Windows.

So every clip is converted on the phone before it goes (`convertClip()` in `index.html`):
H.264 and AAC in an MP4, no more than 720 on its short side, about 1.8 Mbps, AAC at 96k,
at most 30 frames a second, the index at the front so it starts the moment it is tapped.
It uses [Mediabunny](app/vendor/mediabunny-1.61.4/README.md) over WebCodecs, so it runs on
the phone's own encoder several times faster than the clip plays; it is fetched only when
something is posted, and a browser whose WebCodecs cannot encode AAC also gets ffmpeg's
AAC encoder in WASM.

Every failure sends the original file instead — no WebCodecs, no H.264 encoder, a file it
cannot read, a sound track it would have to drop, output that does not decode or comes out
the wrong length. The post still goes through, just bigger. A still is taken from what is
actually sent and goes up beside it.

- "Today" is whatever the poster's phone says.

## Signing up with an email

Signing up is an email and a password. Supabase emails a code, and the next screen is
where it goes: a code rather than a link, because on iPhone a link opens in Safari, and
somebody who signed up in the app on their home screen would be confirmed in a browser
they were not using and still stuck in the app. Then the username, the full name, the
date of birth and the gender, and the app draws nothing else until they are filled in: a
person with no username cannot be found, invited or named on a post. A null username is
what "not finished" means, and `is_set_up()` is how the database says the same thing.
The terms ticked on the signup form are written down at that step too, since it is the
first moment there is a signed-in row to write them on.

Logging in takes an email **or** a username. Supabase signs people in by email, so a
username has to be turned into one first — and a database function that handed back the
address behind a name would let anybody who can guess a name read the email behind it.
So the swap happens in the `signin` edge function with the service key, and what comes
back is a session or the same refusal either way.

A forgotten password is reset with a code sent to the account's email, typed in with the
new password. The form asks for the email and not the username on purpose, and answers
the same whether or not the address has an account.

Accounts made before this were given `username@users.quota.local`, which no email can
reach. The app notices (`FAKEMAIL`) and puts an "Add your email" screen in front of them
on every open until there is one, with "Not now" and a card on the feed meanwhile. The
address is not on the account until the code sent to it is typed in. Settings → Email
changes it later through the same screen.

Recovery codes are gone. Email does their job, and v42 drops their tables.

### Apple, Google, and logging in with a code

The welcome screen offers whichever of Apple and Google Supabase has switched on (the app
asks `/auth/v1/settings`, so turning one on is a dashboard change, not a release). Apple
only shows on an iPhone; a Samsung or a Pixel gets Google. Inside the App Store app neither
shows yet: Google refuses to sign in inside a web view, so both wait for native sign-in.

What tapping any of them agrees to is one line under the buttons, not a box to tick. The
birthday on the next screen is the 18+ check. Gender is no longer asked.

Logging in can be the password or a code: "Email me a code instead" sends one with
`signInWithOtp` (`shouldCreateUser: false`, so it never makes an account).

Finishing the account calls the `welcome` function, which sends one welcome email per
account through Resend from hello@, with replies going to support@. `profiles.welcomed_at`
(v47) is what makes it once.

### Supabase settings this depends on

- *Authentication → Emails → SMTP Settings*: Resend (`smtp.resend.com`, port 465, user
  `resend`, password a Resend API key), sender `accounts@hitquota.app`, name `Quota`.
  Codes come from `accounts@`; `support@` is the address people write to (the one the app,
  the legal pages and the website show, and where replies to the welcome email go), and the
  welcome email is sent from `hello@`. All
  of them forward to the same inbox through Cloudflare Email Routing.
- *Authentication → Providers → Email*: **Confirm email** on, **Secure email change**
  off. Secure email change also emails the old address, and an old account's old address
  is made up, so the change could never be finished.
- *Authentication → Emails → Templates*: "Confirm signup", "Reset password" and "Change
  email address" each show `{{ .Token }}`. The app has nowhere for a link to land.
- *Authentication → URL Configuration → Site URL*: `https://app.hitquota.app`.
- *Authentication → URL Configuration → Redirect URLs*: `https://app.hitquota.app/**`, so
  Apple and Google can send people back to the app.
- *Authentication → Emails → Templates → Magic Link*: shows `{{ .Token }}`. It is the
  email "Email me a code instead" sends.
- *Authentication → Providers → Google* (and *Apple*, once the developer account exists):
  on, with the client ID and secret from Google Cloud / Apple.
- `signin` deployed with JWT verification off, since it is called before anybody has a
  token: `supabase functions deploy signin --no-verify-jwt`.

| Where | What |
| ----- | ---- |
| `schema.sql` v42 | username nullable, `birthday`, `gender`, `is_set_up()`, a guard so a username cannot be swapped once taken, and the recovery code tables dropped |
| `schema.sql` v43 | `private.people`: one row per person, address included, for the SQL editor only |
| `schema.sql` v47 | `profiles.welcomed_at`, so the welcome email goes once |
| `supabase/functions/welcome/` | the welcome email, sent through Resend; needs the `RESEND_API_KEY` secret |
| `supabase/functions/signin/` | username to email, server-side, so the address never leaves |
| `app/index.html` | signup, the code screen, login by either, the reset screens, the setup screen, and the email step for old accounts |

## Notifications

**Every one says what happened, not just what was written.** "Sam: see you tomorrow" on a
lock screen could be a message, a comment, a reply to a story or a caption — and every one
of those lands somewhere different when it is tapped. Naming the action is what makes the
tap predictable, and the words are still there after it:

| What happened | What it says |
| --- | --- |
| A post | `Sam posted 30 pushups in Mornings` |
| The post that finishes the day | `Sam finished the day's goal in Mornings` |
| A private message | `Sam sent you a message: see you tomorrow` |
| A message in a group's chat | `Sam messaged Mornings: who is doing the 6am one` |
| A comment | `Sam commented on your proof: nice one` |
| A reaction | `Sam reacted 🔥 to your proof` |

The quoted part is cut at sixty characters, because the rest is one tap away and a
notification that fills the screen is one nobody reads.

When someone posts, everyone else in the group gets a push: "John did 30 pushups",
or "Sydney completed the day's goal" on the post that finishes it.

iOS only allows push for apps **added to the home screen** (iOS 16.4+), never in a
Safari tab, so the Profile toggle shows "add to your home screen first" until then.

The pieces:

| Where | What |
| ----- | ---- |
| `schema.sql` v4 | `push_subscriptions` table + the `posts_notify` trigger |
| `index.html` | the Profile toggle, `VAPID_PUBLIC_KEY`, subscribe/unsubscribe |
| `sw.js` | `push` and `notificationclick` handlers |
| `supabase/functions/notify/` | the sender: VAPID + aes128gcm, run on Supabase |

Subscriptions are per device and per install. Deleting the home screen app orphans
its row; the sender prunes anything the push service reports as `404`/`410`.

To run the checks on the sender:

```bash
cd supabase/functions/notify
node --experimental-strip-types push.test.ts      # encryption round-trip + VAPID JWT
node --experimental-strip-types message.test.ts   # wording and goal-completion rules
```

## Deploying

The `quota` Vercel project builds from this repo, so a push is the only deploy step.
`.vercelignore` keeps this README, the schema and the icon sources out of the
served sites.

| Push to          | URL                                              |
| ---------------- | ------------------------------------------------ |
| `main`           | https://quota-jet.vercel.app (the real app)      |
| any other branch | `quota-git-<branch>-ari-d851.vercel.app`         |

Every branch gets a URL of its own, built out of its name, which is how a change is
opened on a phone before anybody merges it. Merging into `main` is what publishes it.
