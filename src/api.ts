import type { ChatEntry } from './types';

/**
 * Reference chat call: POST /api/chat with {messages}, expecting {reply: string}.
 * The local server (server/server.js) forwards to Ollama llama3:latest and
 * returns the reply text in that shape. Throws on any failure; the caller
 * shows the reference fallback line.
 */
export async function sendChat(messages: ChatEntry[]): Promise<string> {
  const res = await fetch('/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages }),
  });
  const d: unknown = await res.json();
  if (!res.ok || typeof d !== 'object' || d === null || typeof (d as { reply?: unknown }).reply !== 'string') {
    throw new Error('chat failed');
  }
  return (d as { reply: string }).reply;
}
