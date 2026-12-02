import { expect, it, vi } from 'vitest';
import { scopedLarkHandlers } from '../src/im/lark/scoped-handlers.js';
it('delivers only messages and card callbacks belonging to a selected chat', () => {
  const handle = vi.fn(() => 'ack');
  const types = { 'im.message.receive_v1': handle, 'card.action.trigger': handle, 'im.chat.member.bot.added_v1': handle };
  expect(scopedLarkHandlers(types)).toBe(types);
  const scoped = scopedLarkHandlers(types, 'oc_group,oc_dm');
  expect(scoped['im.message.receive_v1']({message:{chat_id:'oc_group'}})).toBe('ack');
  expect(scoped['card.action.trigger']({event:{context:{open_chat_id:'oc_dm'}}})).toBe('ack');
  scoped['im.message.receive_v1']({message:{chat_id:'oc_unrelated'}});
  scoped['card.action.trigger']({action:{value:{chat_id:'oc_group'}}});
  scoped['im.chat.member.bot.added_v1']({chat_id:'oc_group'});
  expect(handle).toHaveBeenCalledTimes(2);
});
