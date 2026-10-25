import assert from 'node:assert/strict';
import test from 'node:test';
import { PipelinePlaybackSession, TransportPlaybackSession } from '../src/core/PlaybackSession.ts';

test('transport session starts, pauses by closing, and unregisters on destroy', () => {
  const calls = [];
  const source = { protocol: 'ws-flv', url: 'ws://camera/live' };
  const transport = {
    start: (value) => calls.push(['start', value]),
    close: () => calls.push(['close']),
    terminate: () => calls.push(['terminate']),
  };
  const session = new TransportPlaybackSession(transport);

  session.start(source);
  assert.equal(session.pause(), false);
  session.destroy();
  assert.deepEqual(calls, [['start', source], ['close'], ['terminate']]);
});

test('pipeline session preserves resumable pause and forwards load and resume', async () => {
  const calls = [];
  const source = { protocol: 'webrtc', url: 'webrtc://camera/live' };
  const pipeline = {
    load: (value) => calls.push(['load', value]),
    pause: () => calls.push(['pause']),
    resume: async () => calls.push(['resume']),
    dispose: () => calls.push(['dispose']),
  };
  const session = new PipelinePlaybackSession(pipeline);

  session.start(source);
  assert.equal(session.pause(), true);
  await session.resume();
  session.destroy();
  assert.deepEqual(calls, [['load', source], ['pause'], ['resume']]);
});

test('pipeline session unloads when no soft pause is provided', () => {
  const calls = [];
  const pipeline = {
    load: () => calls.push(['load']),
    unload: () => calls.push(['unload']),
  };
  const session = new PipelinePlaybackSession(pipeline);

  assert.equal(session.pause(), false);
  session.stop();
  assert.deepEqual(calls, [['unload'], ['unload']]);
});

test('pipeline session rejects a self-managed pipeline without load', () => {
  const session = new PipelinePlaybackSession({});
  assert.throws(() => session.start({ protocol: 'webrtc', url: 'webrtc://camera/live' }), /does not provide load/);
});
