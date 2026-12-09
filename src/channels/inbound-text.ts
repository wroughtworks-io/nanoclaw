/**
 * The text an agent reads for an inbound message.
 *
 * The chat SDK serialises `text` as the plain-text projection of the parsed message, and that
 * projection joins list items with nothing between them: a Slack message
 *   1. prosim oprav / 2. prosim oprav / 3. ignoruj
 * reached the agent as "prosim opravprosim opravignoruj" (Věra, 2026-12-09). The structured
 * message (`formatted`, an mdast root) still has the list. When it contains a list, the agent's
 * text is rendered from it as markdown instead, so items keep their numbers or bullets and their
 * line breaks. Messages without a list are left exactly as they were.
 */
import { stringifyMarkdown } from 'chat';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Node = { type?: string; children?: Node[] } & Record<string, any>;

export function hasList(node: Node | undefined): boolean {
  if (!node || typeof node !== 'object') return false;
  if (node.type === 'list') return true;
  return Array.isArray(node.children) && node.children.some(hasList);
}

export function inboundText(text: unknown, formatted: unknown): unknown {
  const root = formatted as Node | undefined;
  if (!root || root.type !== 'root' || !hasList(root)) return text;
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rendered = stringifyMarkdown(root as any).trim();
    return rendered.length > 0 ? rendered : text;
  } catch {
    return text;
  }
}
