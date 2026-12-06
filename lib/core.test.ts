import test from 'node:test';
import assert from 'node:assert/strict';
import { buildWavBuffer, pcmToWavBase64 } from './wav.js';
import { filterChatText, normalizeForFilter, removeVietnameseTones } from './textFilter.js';
import {
  CooldownTracker,
  PrioritySpeechQueue,
  WelcomeBatcher,
  formatVnd,
  formatWelcomeMessage,
  translateGiftName,
} from './priorityQueue.js';
import { AdminAuthManager, verifyWebhookSecret } from './auth.js';

test('WAV builder prepends valid 44-byte RIFF/WAVE header to PCM data', () => {
  const pcm = Buffer.from([0x01, 0x02, 0x03, 0x04]);
  const wav = buildWavBuffer(pcm, 44100, 1, 16);

  assert.equal(wav.length, 48);
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.readUInt32LE(4), 40);
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
  assert.equal(wav.toString('ascii', 12, 16), 'fmt ');
  assert.equal(wav.readUInt16LE(20), 1);
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt32LE(24), 44100);
  assert.equal(wav.readUInt32LE(28), 88200);
  assert.equal(wav.readUInt16LE(32), 2);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.equal(wav.toString('ascii', 36, 40), 'data');
  assert.equal(wav.readUInt32LE(40), 4);
  assert.deepEqual(wav.subarray(44), pcm);

  // Idempotent when RIFF header already exists
  const doubleWrapped = buildWavBuffer(wav);
  assert.equal(doubleWrapped.length, 48);
  assert.equal(pcmToWavBase64(pcm), wav.toString('base64'));
});

test('Vietnamese text filter removes tones, collapses repeats, and supports skip/mask', () => {
  assert.equal(removeVietnameseTones('Chào mừng Đặng Quang'), 'chao mung dang quang');
  assert.equal(normalizeForFilter('đmmm quáaaaa').collapsed, 'dm qua');

  const skipped = filterChatText('nói bậy d.m.m quá', ['dm'], 'skip');
  assert.equal(skipped.allowed, false);
  assert.equal(skipped.reason, 'banned_word');

  const masked = filterChatText('nói chuyện dm lịch sự', ['dm'], 'mask');
  assert.equal(masked.allowed, true);
  assert.equal(masked.reason, 'masked');
  assert.ok(masked.filteredText.includes('***'));

  const clean = filterChatText('Hôm nay stream vui quá https://example.com', ['dm'], 'skip');
  assert.equal(clean.allowed, true);
  assert.equal(clean.filteredText, 'Hôm nay stream vui quá');
});

test('Priority queue orders Donate > Gift > Chat > Follow > Member and caps chat queue', () => {
  const queue = new PrioritySpeechQueue(2);
  queue.enqueue({ type: 'member', text: 'Chào A' });
  queue.enqueue({ type: 'follow', text: 'Follow B' });
  queue.enqueue({ type: 'chat', text: 'Chat 1' });
  queue.enqueue({ type: 'chat', text: 'Chat 2' });
  const overflow = queue.enqueue({ type: 'chat', text: 'Chat 3' });
  assert.equal(overflow.droppedChatCount, 1);

  queue.enqueue({ type: 'gift', text: 'Quà C' });
  queue.enqueue({ type: 'donate', text: 'Donate D' });

  const order = [];
  while (queue.size() > 0) {
    order.push(queue.dequeue()?.text);
  }
  assert.deepEqual(order, ['Donate D', 'Quà C', 'Chat 2', 'Chat 3', 'Follow B', 'Chào A']);
});

test('Gift translator, VND formatter, cooldowns, and welcome batcher work accurately', () => {
  const dict = {
    byId: { '5655': 'Hoa hồng' },
    byName: { Rose: 'Hoa hồng', 'Money Gun': 'Súng bắn tiền' },
  };
  assert.equal(translateGiftName(dict, 5655, 'Rose'), 'Hoa hồng');
  assert.equal(translateGiftName(dict, 9999, 'money gun'), 'Súng bắn tiền');
  assert.equal(translateGiftName(dict, 9999, 'Mystery Box'), 'Mystery Box');
  assert.equal(formatVnd(50000), '50.000 đồng');

  const cooldown = new CooldownTracker();
  assert.equal(cooldown.canTrigger('userA', 5000, 1000), true);
  assert.equal(cooldown.canTrigger('userA', 5000, 3000), false);
  assert.equal(cooldown.canTrigger('userA', 5000, 7000), true);

  const batches: string[] = [];
  const batcher = new WelcomeBatcher({
    batchMs: 5000,
    maxBatch: 3,
    onFlush: ({ text }: { text: string }) => batches.push(text),
  });
  batcher.add('Lan');
  batcher.add('Minh');
  batcher.add('Huy'); // triggers auto-flush at maxBatch=3
  assert.equal(batches.length, 1);
  assert.equal(batches[0], formatWelcomeMessage(['Lan', 'Minh', 'Huy']));
  batcher.clear();
});

test('AdminAuthManager supports first-run claim, env override, Bearer token, and webhook secret', () => {
  const freshAuth = new AdminAuthManager({ envPassword: '' });
  assert.equal(freshAuth.needsFirstRunSetup(), true);
  const claim = freshAuth.claimInitialPassword('secret123');
  assert.equal(claim.ok, true);
  assert.equal(freshAuth.needsFirstRunSetup(), false);
  assert.equal(freshAuth.authorizeHeaders({ 'x-admin-password': 'secret123' }), true);
  assert.equal(freshAuth.authorizeHeaders({ authorization: `Bearer ${claim.token}` }), true);
  assert.equal(freshAuth.authorizeHeaders({ 'x-admin-password': 'wrong' }), false);

  const envAuth = new AdminAuthManager({ envPassword: 'railway-admin-password' });
  assert.equal(envAuth.needsFirstRunSetup(), false);
  assert.equal(envAuth.verifyPassword('railway-admin-password'), true);
  assert.equal(envAuth.verifyPassword('other'), false);

  assert.equal(verifyWebhookSecret('wh-123', 'wh-123'), true);
  assert.equal(verifyWebhookSecret('wh-bad', 'wh-123'), false);
  assert.equal(verifyWebhookSecret('', ''), false);
});
