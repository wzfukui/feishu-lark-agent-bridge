import type { LarkChannel } from '@larksuite/channel';
import { log } from '../core/logger';

/**
 * Add a "Typing" reaction (敲键盘) to a message to give text-mode users an
 * instant "I got your message and I'm responding" cue while Claude is still
 * thinking. Matches the conventional Feishu UX for "the other side is
 * replying". Card mode doesn't need this — the streaming card already
 * shows a "正在思考…" footer the moment it's posted.
 *
 * Returns the reaction id on success, undefined on any failure. Failures
 * are logged but never thrown — losing a decoration must not break the
 * actual reply flow.
 */
export async function addWorkingReaction(
  channel: LarkChannel,
  messageId: string,
): Promise<string | undefined> {
  return addReactionSafe(channel, messageId, 'Typing');
}

/**
 * Add an "OK" reaction to a message that arrived while a run is already active
 * and was queued for the next turn. Gives instant per-message visual feedback
 * even when the text ack is throttled for rapid bursts.
 */
export async function addQueuedReaction(
  channel: LarkChannel,
  messageId: string,
): Promise<string | undefined> {
  return addReactionSafe(channel, messageId, 'OK');
}

async function addReactionSafe(
  channel: LarkChannel,
  messageId: string,
  emojiType: string,
): Promise<string | undefined> {
  if (typeof channel.addReaction !== 'function') return undefined;
  try {
    const id = await channel.addReaction(messageId, emojiType);
    if (id) log.info('reaction', 'added', { messageId, reactionId: id, emojiType });
    return id;
  } catch (err) {
    log.warn('reaction', 'add-failed', {
      messageId,
      emojiType,
      err: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}

/** Remove a previously-added reaction. Tolerates errors silently — best
 * effort cleanup; a leftover reaction is harmless. */
export async function removeReaction(
  channel: LarkChannel,
  messageId: string,
  reactionId: string,
): Promise<void> {
  if (typeof channel.removeReaction !== 'function') return;
  try {
    await channel.removeReaction(messageId, reactionId);
    log.info('reaction', 'removed', { messageId, reactionId });
  } catch (err) {
    log.warn('reaction', 'remove-failed', {
      messageId,
      reactionId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}
