import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkbenchKernel, InMemoryHostTransport } from '../dist/index.js';

const launch = { daemonId: 'fixture' };

function started(host_session) {
  return { daemon_id: launch.daemonId, pid: 42, generation: 1, host_session };
}

function notify(transport, host_session, params, generation = 1) {
  transport.emitNotification('host/daemon.notification', {
    daemon_id: launch.daemonId,
    host_session,
    generation,
    method: 'probe',
    params,
  });
}

test('daemon handles isolate reused generations and discard requests that span reconnect', async () => {
  const transport = new InMemoryHostTransport();
  const kernel = await createWorkbenchKernel({ transport });
  const pending = Promise.withResolvers();
  let session = 'old';
  const requests = [];
  const stops = [];
  transport.handle('host/daemon.ensureStarted', () => started(session));
  transport.handle('host/daemon.request', (request) => {
    requests.push(request);
    return request.method === 'pending' ? pending.promise : request.params;
  });
  transport.handle('host/daemon.stop', (request) => { stops.push(request); return { stopped: true }; });
  try {
    const first = await kernel.daemon.ensureStarted(launch);
    const oldEvents = [];
    const remove = first.onNotification('probe', (detail) => oldEvents.push(detail));
    notify(transport, 'old', 'before');
    notify(transport, 'new', 'wrong session');
    notify(transport, 'old', 'wrong generation', 2);
    const inFlight = first.request('pending', {});
    assert.equal(requests[0].host_session, 'old');

    transport.emitNotification('host/transport.closed', { reason: 'reconnect' });
    session = 'new';
    const replacement = await kernel.daemon.ensureStarted(launch);
    const newEvents = [];
    replacement.onNotification('probe', (detail) => newEvents.push(detail));
    first.onNotification('probe', (detail) => oldEvents.push(detail));
    assert.equal(first.generation, replacement.generation);
    assert.notEqual(first.hostSession, replacement.hostSession);
    pending.resolve({ stale: true });
    await assert.rejects(inFlight, /previous host session/);
    await assert.rejects(first.request('probe', {}), /previous host session/);
    first.notify('probe', {});
    await first.stop();
    assert.equal(requests.length, 1);
    assert.deepEqual(stops, []);
    assert.deepEqual(transport.sentNotifications, []);
    notify(transport, 'old', 'late');
    notify(transport, 'new', 'after');
    assert.deepEqual(oldEvents, ['before']);
    assert.deepEqual(newEvents, ['after']);
    remove();
    notify(transport, 'new', 'after old disposal');
    assert.deepEqual(newEvents, ['after', 'after old disposal']);
    assert.deepEqual(await replacement.request('probe', { ok: true }), { ok: true });
    replacement.notify('probe', {});
    await replacement.stop();
    assert.equal(transport.sentNotifications[0].params.host_session, 'new');
    assert.equal(stops[0].host_session, 'new');
  } finally {
    await kernel.fiber.dispose();
  }
});

test('daemon startup resolving after transport close cannot issue a handle', async () => {
  const transport = new InMemoryHostTransport();
  const ready = Promise.withResolvers();
  transport.handle('host/daemon.ensureStarted', () => ready.promise);
  const kernel = await createWorkbenchKernel({ transport });
  try {
    const opening = kernel.daemon.ensureStarted(launch);
    transport.emitNotification('host/transport.closed', { reason: 'reconnect' });
    ready.resolve(started('old'));
    await assert.rejects(opening, /previous host session/);
  } finally {
    await kernel.fiber.dispose();
  }
});
