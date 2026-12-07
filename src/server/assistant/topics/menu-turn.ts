/**
 * Registry-driven turns (R9 §2 and §3).
 *
 * Everything the assistant says when it has nothing to continue, plus what it
 * says when someone asks for a topic nobody has written yet. The text is one
 * short sentence; the choice is carried by the menu, not by prose. That is the
 * whole point: a reply that lists its options inline ("bookings or the
 * interpreting profession") can only ever offer two, and goes stale the moment
 * the knowledge base grows.
 *
 * The functions here are pure w.r.t. the registry and the knowledge index —
 * they take the state they need and return a reply. The machine owns the
 * effects (unknown-queue logging, continuation pointer, seen-set).
 */
import { getKnowledge } from "../knowledge/loader";
import {
  SOMETHING_ELSE,
  closestWithContent,
  contentTopics,
  groupById,
  groupMenu,
  groupTopicMenu,
  matchGroup,
  matchTopic,
  topicMenu,
  topicsWithoutContent,
  type Topic,
} from "./registry";

export type MenuReply = {
  kind: "reply";
  text: string;
  action: string;
  quickReplies?: string[];
  fullText?: boolean;
  /** the registry topic this turn was about, if any (for the unknown queue) */
  topicRequest?: { id: string; status: Topic["status"]; label: string };
};

/** Words that mean "show me the menu" rather than "continue the last answer". */
export const MENU_WORDS =
  /^(?:options?|more options|more choices|something else|other topics|what else|what else can you help with|what else can you do|i need more options|show me the topics|show me all topics|topics|menu)$/;

export function isMenuWord(text: string): boolean {
  const t = text.toLowerCase().replace(/[?.!]+$/g, "").replace(/\s+/g, " ").trim();
  return MENU_WORDS.test(t);
}

export function seedOf(conversationId: string): string {
  return conversationId || "anon";
}

/** "Here's what I can cover" — the group list. */
export function groupsReply(): MenuReply {
  const buttons = groupMenu();
  const groups = buttons.filter((b) => b !== SOMETHING_ELSE);
  /* one line, no inline list: the buttons are the list */
  const text =
    groups.length > 0
      ? "I can help with booking, interpreting practice, medical terms and how VoxRelay works. Pick a group:"
      : "I can help with booking and how VoxRelay works. Pick a group:";
  return { kind: "reply", text, action: "topic_groups", quickReplies: buttons };
}

/** The topics inside one group. */
export function groupTopicsReply(groupId: string): MenuReply {
  const g = groupById(groupId);
  if (!g) return groupsReply();
  const withContent = g.topics.filter((t) => t.status === "has_content").length;
  const text =
    withContent === 0
      ? `${g.label} — ${g.blurb || "that group"}. Nothing in it is written up yet, but here is what is planned:`
      : `${g.label} — ${g.blurb || "pick one"}:`;
  return {
    kind: "reply",
    text,
    action: `topic_group:${g.id}`,
    quickReplies: groupTopicMenu(g.id),
  };
}

/**
 * The fallback menu (R9 §2). Called when the bot has nothing to continue and
 * the message is a continuation/menu word rather than a question.
 */
export function fallbackMenu(args: {
  conversationId: string;
  turn: number;
  lastEntryIds?: string[];
  offered?: string[];
  /** true when there WAS a continuation and it just ran out */
  exhausted?: boolean;
}): MenuReply {
  const buttons = topicMenu({
    seedText: seedOf(args.conversationId),
    turn: args.turn,
    size: 5,
    lastEntryIds: args.lastEntryIds,
    exclude: args.offered,
  });
  if (buttons.length === 0) {
    /* nothing has content: offer the groups, which is honest about the shape */
    return groupsReply();
  }
  const text = args.exhausted
    ? "That was the last of it. Here is what else I cover:"
    : "Happy to switch. Here is what I cover:";
  return { kind: "reply", text, action: "topic_menu", quickReplies: buttons };
}

/**
 * R9 §2: the honest "I didn't follow" line. It stays one sentence, and the
 * four to six buttons underneath carry every option — no "bookings or the
 * interpreting profession?" follow-up, which could only ever offer two.
 */
export function unknownMenu(args: {
  conversationId: string;
  turn: number;
  lastEntryIds?: string[];
  offered?: string[];
}): MenuReply {
  const buttons = topicMenu({
    seedText: seedOf(args.conversationId),
    turn: args.turn + 3,
    size: 5,
    lastEntryIds: args.lastEntryIds,
    exclude: args.offered,
  });
  const text = buttons.length
    ? "I didn't follow that one — here is what I cover:"
    : "I didn't follow that one.";
  return {
    kind: "reply",
    text,
    action: "unknown_menu",
    ...(buttons.length ? { quickReplies: buttons } : {}),
  };
}

/**
 * §3 — someone asked for a topic with no content. Say it plainly, queue it,
 * and offer the three nearest topics that do have content. Never guess.
 */
export function missingTopicReply(topic: Topic): MenuReply {
  const near = closestWithContent(topic, 3);
  const buttons = near.map((t) => t.label);
  const text =
    near.length >= 3
      ? `I don't have ${topic.label.toLowerCase()} written up yet — the team is still adding it, and I've logged that you asked. Nearest topics I do cover:`
      : `I don't have ${topic.label.toLowerCase()} written up yet — the team is still adding it, and I've logged that you asked.`;
  return {
    kind: "reply",
    text,
    action: "topic_missing",
    ...(buttons.length ? { quickReplies: [...buttons, SOMETHING_ELSE] } : {}),
    topicRequest: { id: topic.id, status: topic.status, label: topic.label },
  };
}

/**
 * A topic with content: answer from its approved entries, in the same shape as
 * any other knowledge answer (`<text>\n\nSource: <file>`). Returns null when
 * the mapped entries are not in the index, so the caller can say so honestly
 * instead of answering from a neighbouring entry.
 */
export function topicAnswerReply(topic: Topic): (MenuReply & { entryId: string }) | null {
  if (topic.status !== "has_content" || topic.entryIds.length === 0) return null;
  const entries = getKnowledge().entries;
  const candidates = topic.entryIds
    .map((id) => entries.find((e) => e.id === id))
    .filter((e): e is NonNullable<typeof e> => Boolean(e));
  if (candidates.length === 0) return null;
  /* several entries can carry a topic; answer with the one that actually says
   * the word, so "what is confidentiality" is not answered by a paragraph that
   * never uses it. Ties keep the registry's order. */
  const labelWords = topic.label
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter((w) => w.length > 3);
  const keywords = topic.keywords
    .flatMap((w) => w.toLowerCase().split(/[^a-z]+/))
    .filter((w) => w.length > 3);
  const score = (text: string) => {
    const lower = text.toLowerCase();
    /* the topic's own name counts triple: an answer that never says
     * "confidentiality" reads like an answer to a different question */
    return (
      labelWords.filter((w) => lower.includes(w)).length * 3 +
      keywords.filter((w) => lower.includes(w)).length
    );
  };
  const entry = candidates.reduce((best, e) =>
    score(e.answer) > score(best.answer) ? e : best,
  );
  return {
    kind: "reply",
    text: `${entry.answer}\n\nSource: ${entry.fileTitle}`,
    action: "topic_answer",
    entryId: entry.id,
  };
}

/**
 * Everything the machine needs to decide a registry turn, in one call.
 *
 * Returns null when the message is not about the registry at all — the machine
 * then carries on with its normal routing.
 *
 * `allowMention` is false for the content-topic case: a stray keyword
 * ("cancel") must not hijack a booking flow, but it may still identify a topic
 * the bot cannot answer, which is a dead end either way.
 */
export function registryTurn(args: {
  text: string;
  conversationId: string;
  turn: number;
  lastEntryIds?: string[];
  offered?: string[];
}): MenuReply | null {
  const raw = args.text.trim();
  if (!raw) return null;

  /* 1. "menu" words -> the group list */
  if (isMenuWord(raw)) return groupsReply();

  /* 2. a group name -> its topics */
  const group = matchGroup(raw);
  if (group) return groupTopicsReply(group.id);

  /* 3. a topic -> answer it, or be honest that it is not written yet */
  const hit = matchTopic(raw);
  if (!hit) return null;
  const topic = hit.topic;
  if (topic.status === "has_content") {
    const answer = topicAnswerReply(topic);
    if (answer) return answer;
    /* mapped entry missing from the index: treat as missing, never substitute */
    return missingTopicReply(topic);
  }
  return missingTopicReply(topic);
}

/** For the report and /api/health: what the menu can offer, and what it cannot. */
export function registryMenuStatus(): {
  buttons: string[];
  servable: number;
  missing: Array<{ group: string; label: string; status: string }>;
} {
  return {
    buttons: topicMenu({ seedText: "report", turn: 0 }),
    servable: contentTopics().length,
    missing: topicsWithoutContent().map((t) => ({
      group: t.groupLabel,
      label: t.label,
      status: t.status,
    })),
  };
}
