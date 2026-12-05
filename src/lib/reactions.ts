import type { MessageReaction } from '@/types'

export function applyReaction(reactions: MessageReaction[], reaction: MessageReaction) {
  const next = reactions.filter((item) => !(
    item.fromMe === reaction.fromMe && (item.fromMe || item.senderId === reaction.senderId)
  ))
  if (reaction.text) next.push(reaction)
  return next
}
