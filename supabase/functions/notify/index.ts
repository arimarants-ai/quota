// Fan out a push notification to a group when someone posts proof.
// Called by the posts_notify trigger in schema.sql (v4).
import { restWith } from './rest.ts';
import { sameSecret, send, shareApnsToken, type Subscription } from './push.ts';
import { removeObject } from '../media/r2.ts';
import { goneDeps, removeGone } from '../media/gone.ts';
import { chatFor, flagFor, forfeitFor, forfeitPaidFor, groupDeletedFor, joinAcceptedFor, joinRequestFor, messageFor, reportFor, socialFor, thingWord, totalFrom, verdictFor, who } from './message.ts';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const VAPID_PUBLIC = Deno.env.get('VAPID_PUBLIC_KEY')!;
const VAPID_PRIVATE = Deno.env.get('VAPID_PRIVATE_KEY')!;
const VAPID_SUBJECT = Deno.env.get('VAPID_SUBJECT') ?? 'mailto:support@hitquota.app';
const HOOK_SECRET = Deno.env.get('HOOK_SECRET')!;
const SITE_URL = Deno.env.get('SITE_URL') ?? 'https://app.hitquota.app';

const rest = restWith(SUPABASE_URL, SERVICE_KEY);
// Apple counts how often a sender changes its provider token, and every cold start here used
// to mint one of its own. One is kept in the database and every instance uses it (v73).
shareApnsToken((token, kid) => rest('rpc/share_push_token', { method: 'POST', body: JSON.stringify({ p_kid: kid, p_token: token }) }));

Deno.serve(async (req) => {
  // The trigger is the only caller; a shared secret keeps the endpoint from being driven by anyone else.
  if (!sameSecret(req.headers.get('x-hook-secret'), HOOK_SECRET)) return new Response('forbidden', { status: 403 });

  // The trigger says what kind of thing happened rather than leaving it to be guessed
  // from the shape of the row: an invite carries a group_id too, and reading one as a post
  // would tell a whole group somebody had done nought pushups.
  const { kind = 'post', record } = await req.json();

  const blast = async (ids: string[], payload: string) => {
    if (!ids.length) return Response.json({ sent: 0, reason: 'nobody to notify' });
    const subs: (Subscription & { endpoint: string })[] =
      await rest(`push_subscriptions?user_id=in.(${ids.join(',')})&select=endpoint,p256dh,auth`);
    const results = await Promise.all(subs.map(async (s) => {
      try {
        return { endpoint: s.endpoint, status: await send(s, payload, { publicKey: VAPID_PUBLIC, privateKey: VAPID_PRIVATE, subject: VAPID_SUBJECT }) };
      } catch (e) {
        return { endpoint: s.endpoint, status: 0, error: String(e) };
      }
    }));
    // 404/410 mean the browser threw the subscription away; stop carrying it around.
    const dead = results.filter(r => r.status === 404 || r.status === 410).map(r => r.endpoint);
    for (const endpoint of dead) {
      await rest(`push_subscriptions?endpoint=eq.${encodeURIComponent(endpoint)}`, { method: 'DELETE' }).catch(() => {});
    }
    return Response.json({
      sent: results.filter(r => r.status >= 200 && r.status < 300).length,
      pruned: dead.length,
      failed: results.filter(r => r.status && (r.status < 200 || r.status >= 300) && r.status !== 404 && r.status !== 410),
    });
  };

  // Muting is a decision one person makes about one group, so it is read per recipient
  // rather than off the group. A list of people is filtered in the query; a single
  // recipient is asked about here.
  //
  // What muting covers: everything the group generates. What it does not: a flag or a
  // verdict on your own post, because that decides whether your own day counted, and that
  // is a consequence rather than chatter.
  const hears = async (uid: string, gid: number | null | undefined) => {
    if (!gid) return true;
    const rows = await rest(`group_members?group_id=eq.${gid}&user_id=eq.${uid}&select=muted`);
    return !rows.length || !rows[0].muted;
  };

  // A notification is worth tapping only if it lands on the thing it is about: the post
  // for something about a post, and the comment itself for something about a comment.
  const atPost = (id: number) => `${SITE_URL}/#post-${id}`;
  const atComment = (id: number) => `${SITE_URL}/#comment-${id}`;
  // A like or a reaction, which the app takes on to the list of who. Beside the hash, as
  // below: an app from before the list still lands on the post or the comment.
  const atLikers = (hash: string) => `${SITE_URL}/?who=1${hash}`;
  // A line in a chat. Which one goes beside the hash: an app from before mentions reads only
  // the hash, exactly as it always was, and still opens the chat.
  const atMessage = (gid: number, id: number) => `${SITE_URL}/?m=${id}#chat-g:${gid}`;

  // Everybody a comment or a message names. The database works it out from the words and the
  // group (v76), so nothing the phone claims is taken for it. Whoever is new is told here;
  // everybody named is handed back, so the ordinary notification can leave them out.
  const mention = async (what: 'comment' | 'message', id: number, actor: string, url: string, group: string | null) => {
    if (!id) return new Set<string>();
    const rows = await rest('rpc/take_mentions', { method: 'POST', body: JSON.stringify({ p_what: what, p_id: id }) })
      .catch(e => { console.error('notify: take_mentions failed', String(e)); return []; }) as { user_id: string; fresh: boolean }[];
    const fresh = rows.filter(r => r.fresh).map(r => r.user_id);
    if (fresh.length) {
      const [from] = await rest(`profiles?id=eq.${actor}&select=username,display_name`);
      if (from) await blast(fresh, JSON.stringify({ ...socialFor('mention', who(from), group), url, tag: `mention-${what}-${id}` }));
    }
    return new Set(rows.map(r => r.user_id));
  };
  // Somebody who blocked whoever wrote this does not hear about it.
  const blockers = async (actor: string) => new Set<string>((await rest(`blocks?user_id=eq.${actor}&select=by_user`)
    .catch(() => []) as { by_user: string }[]).map(b => b.by_user));

  // Words that were changed: only somebody named now who was not before.
  if (kind === 'comment_edited' || kind === 'message_edited') {
    const { id, post_id, group_id: gid, user_id: actor } = record ?? {};
    if (!id || !actor) return new Response('ignored', { status: 200 });
    const [post] = post_id ? await rest(`posts?id=eq.${post_id}&removed_at=is.null&select=group_id`) : [];
    const where = post_id ? post?.group_id : gid;
    if (!where) return new Response('ignored', { status: 200 });
    const [group] = await rest(`groups?id=eq.${where}&select=name`);
    await mention(post_id ? 'comment' : 'message', id, actor, post_id ? atComment(id) : atMessage(where, id), group?.name ?? null);
    return new Response('ok', { status: 200 });
  }

  // A report. Only the people in `moderators` hear about it: whose it is, what it is, where,
  // and why, in words — never who reported it. The tap opens that report in the app.
  // The tag is the report's own, so two reports never replace each other on a lock screen.
  if (kind === 'report') {
    const { id, what, reason, user_id: owner, thing_id, media_path } = record ?? {};
    let gid: number | null = record?.group_id ?? null;
    // Where it was said, read off the thing itself when the report did not say.
    if (!gid && thing_id && (what === 'comment' || what === 'message')) {
      if (what === 'message') gid = (await rest(`messages?id=eq.${thing_id}&select=group_id`).catch(() => []))[0]?.group_id ?? null;
      else {
        const [c] = await rest(`comments?id=eq.${thing_id}&select=post_id`).catch(() => []);
        if (c) gid = (await rest(`posts?id=eq.${c.post_id}&select=group_id`).catch(() => []))[0]?.group_id ?? null;
      }
    }
    const [mods, [poster], group] = await Promise.all([
      rest('moderators?select=user_id') as Promise<{ user_id: string }[]>,
      owner ? rest(`profiles?id=eq.${owner}&select=username,display_name`).catch(() => []) : Promise.resolve([]),
      gid ? rest(`groups?id=eq.${gid}&select=name`).catch(() => []) : Promise.resolve([]),
    ]);
    return blast(mods.map(m => m.user_id), JSON.stringify({
      title: 'Quota: new report',
      body: reportFor(poster ? who(poster) : null, thingWord(what, media_path), group?.[0]?.name ?? null, reason),
      url: `${SITE_URL}/#report-${id ?? ''}`, tag: `report-${id ?? Date.now()}`,
    }));
  }

  if (kind === 'invite') {
    const { type, from_user, to_user, group_id: gid } = record ?? {};
    if (!from_user || !to_user) return new Response('ignored', { status: 200 });
    const [[from], group] = await Promise.all([
      rest(`profiles?id=eq.${from_user}&select=username,display_name`),
      gid ? rest(`groups?id=eq.${gid}&select=name`) : Promise.resolve([]),
    ]);
    if (!from) return new Response('ignored', { status: 200 });
    const isGroup = type === 'group' && group?.[0];
    return blast([to_user], JSON.stringify({
      ...socialFor(isGroup ? 'group' : 'friend', who(from), isGroup ? group[0].name : null),
      url: `${SITE_URL}/#${isGroup ? 'groups' : 'friends'}`,
      tag: `invite-${record.id ?? to_user}`,
    }));
  }

  // Somebody asked to join a group. Only its owner is told, because only its owner can answer.
  if (kind === 'join_request') {
    const { group_id: gid, user_id: asker } = record ?? {};
    if (!gid || !asker) return new Response('ignored', { status: 200 });
    const [[group], [from]] = await Promise.all([
      rest(`groups?id=eq.${gid}&select=name,created_by`),
      rest(`profiles?id=eq.${asker}&select=username,display_name`),
    ]);
    if (!group?.created_by || !from) return new Response('ignored', { status: 200 });
    return blast([group.created_by], JSON.stringify({
      ...joinRequestFor(who(from), group.name), url: `${SITE_URL}/#groups`, tag: `join-${gid}-${asker}`,
    }));
  }

  // And was let in. They are told, and so is the rest of the group, the way it is when
  // somebody accepts an invite; not the owner, who did it.
  if (kind === 'join_accepted') {
    const { group_id: gid, user_id: joined } = record ?? {};
    if (!gid || !joined) return new Response('ignored', { status: 200 });
    const [[group], members, [from]] = await Promise.all([
      rest(`groups?id=eq.${gid}&select=name,created_by`),
      rest(`group_members?group_id=eq.${gid}&user_id=neq.${joined}&muted=is.false&select=user_id`),
      rest(`profiles?id=eq.${joined}&select=username,display_name`),
    ]);
    if (!group || !from) return new Response('ignored', { status: 200 });
    await blast([joined], JSON.stringify({ ...joinAcceptedFor(group.name), url: `${SITE_URL}/#group-${gid}`, tag: `joined-${gid}` }));
    return blast(members.map((m: { user_id: string }) => m.user_id).filter((u: string) => u !== group.created_by), JSON.stringify({
      ...socialFor('joined_group', who(from), group.name), url: `${SITE_URL}/#groups`, tag: `joined-${gid}-${joined}`,
    }));
  }

  // A group came to an end. Its rows are gone, so who was in it and what it was called come
  // with the call; `people` is empty when nobody else was in it. Then its files, which were
  // written down as it went. Any that do not go now, wheelday tries again.
  if (kind === 'group_ended') {
    const { group_id: gid, name, by, people = [] } = record ?? {};
    const [from] = by ? await rest(`profiles?id=eq.${by}&select=username,display_name`).catch(() => []) : [];
    const told = people.length && name ? await blast(people, JSON.stringify({
      ...groupDeletedFor(from ? who(from) : 'The owner', name), url: `${SITE_URL}/#groups`, tag: `group-gone-${gid}`,
    })).then(r => r.json()).catch(e => ({ error: String(e) })) : { sent: 0 };
    const files = await removeGone(goneDeps(rest, SUPABASE_URL, SERVICE_KEY, removeObject))
      .catch(e => { console.error('notify: could not remove a deleted group\'s files', String(e)); return { error: String(e) }; });
    return Response.json({ told, files });
  }

  // A story is gone in a day, so its notification goes to the story rather than to a post.
  if (kind === 'story_like' || kind === 'story_reaction') {
    const { story_id, user_id: actor, emoji } = record ?? {};
    if (!story_id || !actor) return new Response('ignored', { status: 200 });
    const [[story], [from]] = await Promise.all([
      rest(`stories?id=eq.${story_id}&select=user_id`),
      rest(`profiles?id=eq.${actor}&select=username,display_name`),
    ]);
    if (!story || !from || story.user_id === actor) return new Response('ignored', { status: 200 });
    return blast([story.user_id], JSON.stringify({
      ...socialFor(kind, who(from), kind === 'story_reaction' ? emoji : null),
      url: `${SITE_URL}/#story-${story.user_id}`,
      tag: kind === 'story_reaction' ? `story-reaction-${story_id}-${emoji}` : `story-like-${story_id}`,
    }));
  }

  // Somebody liked a comment. The person to tell is whoever wrote it, not whoever owns
  // the post it sits under.
  if (kind === 'comment_like') {
    const { comment_id, user_id: actor } = record ?? {};
    if (!comment_id || !actor) return new Response('ignored', { status: 200 });
    const [[comment], [from]] = await Promise.all([
      rest(`comments?id=eq.${comment_id}&select=user_id,body,post_id`),
      rest(`profiles?id=eq.${actor}&select=username,display_name`),
    ]);
    if (!comment || !from || comment.user_id === actor) return new Response('ignored', { status: 200 });
    const [onPost] = await rest(`posts?id=eq.${comment.post_id}&select=group_id`);
    if (!(await hears(comment.user_id, onPost?.group_id))) return new Response('muted', { status: 200 });
    return blast([comment.user_id], JSON.stringify({
      ...socialFor('comment_like', who(from)),
      url: atLikers(`#comment-${comment_id}`),
      tag: `comment-like-${comment_id}`,
    }));
  }

  // Somebody said yes. A friendship names a pair and nothing else, so who to tell is
  // whichever half of it did not just accept.
  if (kind === 'accepted_friend') {
    const { a, b, actor } = record ?? {};
    if (!a || !b || !actor) return new Response('ignored', { status: 200 });
    const tell = actor === a ? b : a;
    const [from] = await rest(`profiles?id=eq.${actor}&select=username,display_name`);
    if (!from) return new Response('ignored', { status: 200 });
    return blast([tell], JSON.stringify({
      ...socialFor('accepted_friend', who(from)),
      url: `${SITE_URL}/#friends`, tag: `accepted-${actor}`,
    }));
  }

  // Somebody joined a group. Only when they did it themselves — create_group() and an
  // invite being written both land in the same table, and neither is news.
  if (kind === 'accepted_group') {
    const { group_id: gid, user_id: joined, actor } = record ?? {};
    if (!gid || !joined || actor !== joined) return new Response('ignored', { status: 200 });
    const [[group], members, [from]] = await Promise.all([
      rest(`groups?id=eq.${gid}&select=name`),
      rest(`group_members?group_id=eq.${gid}&user_id=neq.${joined}&muted=is.false&select=user_id`),
      rest(`profiles?id=eq.${joined}&select=username,display_name`),
    ]);
    if (!group || !from || !members.length) return new Response('nobody to notify', { status: 200 });
    return blast(members.map((m: { user_id: string }) => m.user_id), JSON.stringify({
      ...socialFor('joined_group', who(from), group.name),
      url: `${SITE_URL}/#groups`, tag: `joined-${gid}-${joined}`,
    }));
  }

  // Somebody said something. A group's chat goes to the group; a private one goes to the
  // other half of the pair. The link is the chat as the person reading it names it, which
  // for a private one is the sender rather than themselves.
  if (kind === 'message') {
    const { id, group_id: gid, a, b, user_id: actor, reply_to } = record ?? {};
    if (!actor) return new Response('ignored', { status: 200 });
    const [[from], [answered]] = await Promise.all([
      rest(`profiles?id=eq.${actor}&select=username,display_name`),
      reply_to ? rest(`messages?id=eq.${reply_to}&select=user_id`) : Promise.resolve([]),
    ]);
    if (!from) return new Response('ignored', { status: 200 });
    // Whoever wrote what this answers, unless that is the person answering it.
    const to = answered && answered.user_id !== actor ? answered.user_id : null;
    if (gid) {
      const [[group], members] = await Promise.all([
        rest(`groups?id=eq.${gid}&select=name`),
        rest(`group_members?group_id=eq.${gid}&user_id=neq.${actor}&muted=is.false&select=user_id`),
      ]);
      if (!group) return new Response('ignored', { status: 200 });
      const [told, no] = await Promise.all([mention('message', id, actor, atMessage(gid, id), group.name), blockers(actor)]);
      const everyone = members.map((m: { user_id: string }) => m.user_id).filter((u: string) => !told.has(u) && !no.has(u));
      const url = `${SITE_URL}/#chat-g:${gid}`, tag = `chat-g-${gid}`;
      // A muted group is muted for replies too: `members` already leaves them out.
      if (to && everyone.includes(to)) {
        await blast([to], JSON.stringify({ ...chatFor(who(from), group.name, true), url, tag }));
      }
      return blast(everyone.filter((u: string) => u !== to), JSON.stringify({
        ...chatFor(who(from), group.name), url, tag,
      }));
    }
    const other = a === actor ? b : a;
    if (!other) return new Response('ignored', { status: 200 });
    return blast([other], JSON.stringify({
      ...chatFor(who(from), null, to === other),
      url: `${SITE_URL}/#chat-u:${actor}`, tag: `chat-u-${actor}`,
    }));
  }

  // A forfeit. Written once when the group is first told somebody owes, and changed once
  // when somebody else marks it paid. A row written already paid is only news to the one
  // who owed it.
  if (kind === 'forfeit' || kind === 'forfeit_paid') {
    const { group_id: gid, user_id: owes, settled_by: by, settled_at } = record ?? {};
    if (!gid || !owes) return new Response('ignored', { status: 200 });
    const [[group], [owing]] = await Promise.all([
      rest(`groups?id=eq.${gid}&select=name,forfeit`),
      rest(`profiles?id=eq.${owes}&select=username,display_name`),
    ]);
    if (!group || !owing || !group.forfeit) return new Response('ignored', { status: 200 });
    const url = `${SITE_URL}/#group-${gid}`;
    if (kind === 'forfeit_paid' || settled_at) {
      if (!by || !(await hears(owes, gid))) return new Response('muted', { status: 200 });
      const [marker] = await rest(`profiles?id=eq.${by}&select=username,display_name`);
      if (!marker) return new Response('ignored', { status: 200 });
      return blast([owes], JSON.stringify({ ...forfeitPaidFor(who(marker)), url, tag: `forfeit-${gid}-${owes}` }));
    }
    const members = await rest(`group_members?group_id=eq.${gid}&user_id=neq.${owes}&muted=is.false&select=user_id`);
    return blast(members.map((m: { user_id: string }) => m.user_id), JSON.stringify({
      ...forfeitFor(who(owing), group.forfeit), url, tag: `forfeit-${gid}-${owes}`,
    }));
  }

  // Somebody reacted to a line. Only whoever wrote it is told.
  if (kind === 'message_reaction') {
    const { message_id, user_id: actor, emoji } = record ?? {};
    if (!message_id || !actor) return new Response('ignored', { status: 200 });
    const [[msg], [from]] = await Promise.all([
      rest(`messages?id=eq.${message_id}&select=user_id,group_id,a,b`),
      rest(`profiles?id=eq.${actor}&select=username,display_name`),
    ]);
    if (!msg || !from || msg.user_id === actor) return new Response('ignored', { status: 200 });
    if (!(await hears(msg.user_id, msg.group_id))) return new Response('muted', { status: 200 });
    const where = msg.group_id ? `g:${msg.group_id}` : `u:${actor}`;
    return blast([msg.user_id], JSON.stringify({
      ...socialFor('message_reaction', who(from), emoji),
      url: `${SITE_URL}/#chat-${where}`, tag: `msgreact-${message_id}-${emoji}`,
    }));
  }

  // Somebody questioned a post, or the group finished deciding about one. Everyone in the
  // group hears either way, and the person it is about hears a different sentence: they are
  // being told, not asked, because they do not get a vote on their own.
  if (kind === 'flag' || kind === 'flag_closed') {
    const { id, post_id, by_user, outcome, amount } = record ?? {};
    if (!post_id) return new Response('ignored', { status: 200 });
    const [[post], [raiser]] = await Promise.all([
      rest(`posts?id=eq.${post_id}&removed_at=is.null&select=user_id,group_id,metric,amount,challenge`),
      by_user ? rest(`profiles?id=eq.${by_user}&select=username,display_name`) : Promise.resolve([{}]),
    ]);
    if (!post) return new Response('ignored', { status: 200 });
    const members = await rest(`group_members?group_id=eq.${post.group_id}&muted=is.false&select=user_id`);
    const what = `${post.amount} ${post.challenge ? `${post.challenge} ` : ''}${post.metric}`;
    const url = id ? `${SITE_URL}/#flag-${id}` : atPost(post_id);
    // Part of it rather than the whole post (schema v69). No amount is the whole post.
    const cut = amount != null && amount < post.amount ? `${amount} of ${what}` : null;
    // The owner is told about their own; everyone else is asked. Two blasts rather than
    // one, because the same words cannot be right for both.
    const others = members.map((m: { user_id: string }) => m.user_id)
      .filter((u: string) => u !== post.user_id && (kind === 'flag_closed' || u !== by_user));
    const line = (mine: boolean) => kind === 'flag'
      ? flagFor(raiser?.username ? who(raiser) : 'Someone', what, mine)
      : verdictFor(what, outcome === 'upheld', mine, cut);
    const tag = `flag-${id ?? post_id}${kind === 'flag_closed' ? '-done' : ''}`;
    await blast([post.user_id], JSON.stringify({ ...line(true), url, tag }));
    return blast(others, JSON.stringify({ ...line(false), url, tag }));
  }

  // A comment tells whoever owns the post. A reply also tells whoever wrote the comment it
  // answers, and says it is a reply; nobody is told twice about the same one.
  if (kind === 'comment') {
    const { id, post_id, user_id: actor, reply_to } = record ?? {};
    if (!post_id || !actor) return new Response('ignored', { status: 200 });
    const [[post], [from], [answered]] = await Promise.all([
      rest(`posts?id=eq.${post_id}&removed_at=is.null&select=user_id,group_id`),
      rest(`profiles?id=eq.${actor}&select=username,display_name`),
      reply_to ? rest(`comments?id=eq.${reply_to}&select=user_id`) : Promise.resolve([]),
    ]);
    if (!post || !from) return new Response('ignored', { status: 200 });
    const url = id ? atComment(id) : atPost(post_id);
    const to = answered && answered.user_id !== actor ? answered.user_id : null;
    const [group] = await rest(`groups?id=eq.${post.group_id}&select=name`).catch(() => []);
    const [told, no] = await Promise.all([mention('comment', id, actor, url, group?.name ?? null), blockers(actor)]);
    if (to && !told.has(to) && !no.has(to) && await hears(to, post.group_id)) {
      await blast([to], JSON.stringify({ ...socialFor('reply', who(from)), url, tag: `reply-${reply_to}` }));
    }
    if (post.user_id === actor || post.user_id === to || told.has(post.user_id) || no.has(post.user_id) || !(await hears(post.user_id, post.group_id))) {
      return new Response(to ? 'replied' : 'ignored', { status: 200 });
    }
    return blast([post.user_id], JSON.stringify({
      ...socialFor('comment', who(from)), url, tag: `comment-${post_id}`,
    }));
  }

  if (kind === 'like' || kind === 'reaction') {
    const { post_id, user_id: actor, emoji } = record ?? {};
    if (!post_id || !actor) return new Response('ignored', { status: 200 });
    const [[post], [from]] = await Promise.all([
      rest(`posts?id=eq.${post_id}&removed_at=is.null&select=user_id,group_id`),
      rest(`profiles?id=eq.${actor}&select=username,display_name`),
    ]);
    // Nobody needs telling about their own.
    if (!post || !from || post.user_id === actor) return new Response('ignored', { status: 200 });
    if (!(await hears(post.user_id, post.group_id))) return new Response('muted', { status: 200 });
    return blast([post.user_id], JSON.stringify({
      ...socialFor(kind, who(from), kind === 'reaction' ? emoji : null),
      url: atLikers(`#post-${post_id}`),
      // A reaction is tagged by the emoji so two different ones do not replace each other.
      tag: kind === 'reaction' ? `reaction-${post_id}-${emoji}` : `${kind}-${post_id}`,
    }));
  }

  if (!record?.group_id) return new Response('ignored', { status: 200 });
  const { group_id, user_id, metric, amount, day, challenge } = record;

  // The whole row rather than named columns: a project that has not run v60 has no schedule
  // column, and naming one it lacks would fail the request and send nothing at all.
  const [[group], [poster], members] = await Promise.all([
    rest(`groups?id=eq.${group_id}&select=*`),
    rest(`profiles?id=eq.${user_id}&select=username,display_name`),
    rest(`group_members?group_id=eq.${group_id}&user_id=neq.${user_id}&muted=is.false&select=user_id`),
  ]);
  if (!group || !poster || !members.length) return new Response('nobody to notify', { status: 200 });
  // A month's or a year's goal is a total, so what counts is the stretch so far; anything
  // else is measured against the day. Either way it already includes the row that fired this.
  const from = totalFrom(group.schedule, day);
  const dayPosts = await rest(`posts?group_id=eq.${group_id}&user_id=eq.${user_id}&day=gte.${from}&day=lte.${day}&removed_at=is.null&select=metric,amount`);

  // Who still owes something here, each on their own clock (v73). Only they are told it is
  // their turn; anybody done, or on a day off, gets the same news without the nudge. If the
  // question cannot be answered nobody is nudged: the news is still right, and "your turn"
  // to somebody who is finished is not.
  const owing = new Set<string>((await rest('rpc/group_owing', { method: 'POST', body: JSON.stringify({ p_group: group_id }) })
    .catch(e => { console.error('notify: group_owing failed', String(e)); return []; }) as { user_id: string }[]).map(r => r.user_id));
  const ids = members.map((m: { user_id: string }) => m.user_id);
  // The post's id picks the wording, so a run of posts does not all read the same.
  const note = (nudge: boolean) => JSON.stringify({
    ...messageFor(poster.display_name || poster.username, metric, amount, group.quotas ?? [], dayPosts, challenge, group.name, group.schedule, Number(record.id) || 0, nudge),
    url: atPost(record.id), tag: `group-${group_id}`,
  });
  await blast(ids.filter((u: string) => owing.has(u)), note(true));
  return blast(ids.filter((u: string) => !owing.has(u)), note(false));
});
