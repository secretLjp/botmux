// A pilot can share a retired app's identity with its previous Feishu groups.
// Filter the SDK's parsed events before any message, card or membership handler runs.
export function scopedLarkHandlers<T extends Record<string, (data: any) => any>>(handlers: T, scope?: string): T {
  if (scope === undefined) return handlers;
  const chats = new Set(scope.split(',').map(id => id.trim()).filter(id => /^oc_[a-zA-Z0-9]+$/.test(id)));
  return Object.fromEntries(Object.entries(handlers).map(([type, handle]) => [type, (data: any) => {
    const event = data?.event ?? data;
    let chatId: string | undefined;
    if (type === 'im.message.receive_v1') chatId = event?.message?.chat_id;
    if (type === 'card.action.trigger') chatId = event?.context?.open_chat_id ?? event?.open_chat_id;
    if (chatId && chats.has(chatId)) return handle(data);
  }])) as T;
}
