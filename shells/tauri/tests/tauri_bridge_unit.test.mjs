import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { encodeBinaryFrame } from '@vplatform/contracts';
import {
  TAURI_CHANNEL_TAG_BINARY,
  TAURI_CHANNEL_TAG_CONTROL,
  TauriChannelTransport,
} from '../web/tauri_bridge.mjs';
import { bootstrapTauriWorkbench, resolveConnectSpecFromSearch } from '../web/tauri_entry.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

test('TauriChannelTransport implements Contract 0 HostTransport over tauri::ipc::Channel<Vec<u8>>', async () => {
  const sentControl = [];
  const sentBinary = [];
  let channelCallback = null;

  const transport = new TauriChannelTransport({
    createChannel(onMsg) {
      channelCallback = onMsg;
      return { id: 'mock-tauri-channel' };
    },
    async invoke(cmd, args) {
      if (cmd === 'vp_host_connect') return;
      if (cmd === 'vp_control_send') {
        const parsed = JSON.parse(args.json);
        sentControl.push(parsed);
        if (parsed.id !== undefined) {
          const reply = new TextEncoder().encode(
            JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: { ok: true, tcp_listeners: 0 } }),
          );
          const packet = new Uint8Array(1 + reply.byteLength);
          packet[0] = TAURI_CHANNEL_TAG_CONTROL;
          packet.set(reply, 1);
          queueMicrotask(() => channelCallback(packet));
        }
      } else if (cmd === 'vp_binary_send') {
        sentBinary.push(Uint8Array.from(args.bytes));
      }
    },
  });

  assert.equal(transport.mode, 'tauri-ipc');
  await transport.connect({ kind: 'ssh', host: 'eda-compute-01', user: 'icdev' });
  assert.equal(transport.isConnected, true);

  // 1. Control RPC request/response
  const ping = await transport.request('host/ping', {});
  assert.equal(ping.ok, true);
  assert.equal(ping.tcp_listeners, 0);

  // 2. Server-pushed notification delivery
  const notifs = [];
  const offNotif = transport.onNotification('workspace/snapshotChanged', (p) => notifs.push(p));
  const notifBytes = new TextEncoder().encode(
    JSON.stringify({ jsonrpc: '2.0', method: 'workspace/snapshotChanged', params: { snapshotId: 's-1' } }),
  );
  const notifPkt = new Uint8Array(1 + notifBytes.byteLength);
  notifPkt[0] = TAURI_CHANNEL_TAG_CONTROL;
  notifPkt.set(notifBytes, 1);
  channelCallback(notifPkt);
  assert.equal(notifs.length, 1);
  assert.equal(notifs[0].snapshotId, 's-1');
  offNotif();

  // 3. Binary stream write + receive (e.g. VPW1 waveform LOD / PTY)
  const rxChunks = [];
  const binStream = transport.openBinaryStream(20_100, (payload, flags) => {
    rxChunks.push({ payload, flags });
  });
  binStream.write(new Uint8Array([1, 2, 3]), 0);
  assert.equal(sentBinary.length, 1);

  const inboundBin = encodeBinaryFrame(20_100, 0x01, new TextEncoder().encode('VPW1'));
  const binPkt = new Uint8Array(1 + inboundBin.byteLength);
  binPkt[0] = TAURI_CHANNEL_TAG_BINARY;
  binPkt.set(inboundBin, 1);
  channelCallback(binPkt);
  assert.equal(rxChunks.length, 1);
  assert.equal(rxChunks[0].flags, 0x01);
  assert.equal(new TextDecoder().decode(rxChunks[0].payload), 'VPW1');
  binStream.close();

  await transport.disconnect();
  assert.equal(transport.isConnected, false);
});

test('bootstrapTauriWorkbench connects TauriChannelTransport onto window.vplatformBridge BEFORE loading workbench bootstrap', async () => {
  const order = [];
  const connectCalls = [];
  const fakeWindow = {
    location: { search: '?sshHost=eda-srv-01&sshUser=icdev&sshPort=2222' },
    __TAURI__: {
      core: {
        Channel: class MockChannel {
          onmessage = null;
        },
        async invoke(cmd, args) {
          if (cmd === 'vp_host_connect') {
            order.push('connect');
            connectCalls.push(args.spec);
          }
        },
      },
    },
    addEventListener() {},
  };

  assert.deepEqual(resolveConnectSpecFromSearch(''), {
    kind: 'local',
    host_binary: 'vplatform-host',
    vp_root: undefined,
  });

  await bootstrapTauriWorkbench(fakeWindow, async () => {
    order.push('bootstrap');
    assert.ok(fakeWindow.vplatformBridge, 'window.vplatformBridge must exist before bootstrap runs');
    assert.equal(fakeWindow.vplatformBridge.mode, 'tauri-ipc');
    assert.equal(fakeWindow.vplatformBridge.isConnected, true);
  });

  assert.deepEqual(order, ['connect', 'bootstrap']);
  assert.equal(connectCalls[0].kind, 'ssh');
  assert.equal(connectCalls[0].host, 'eda-srv-01');
  assert.equal(connectCalls[0].user, 'icdev');
  assert.equal(connectCalls[0].port, 2222);

  // Verify built dist/web/index.html wires tauri_entry.mjs before shared bootstrap.mjs.
  const builtHtml = fs.readFileSync(path.resolve(__dirname, '../dist/web/index.html'), 'utf8');
  assert.ok(builtHtml.includes('src="./tauri_entry.mjs"'));
  assert.ok(fs.existsSync(path.resolve(__dirname, '../dist/web/tauri_entry.mjs')));
  assert.ok(fs.existsSync(path.resolve(__dirname, '../dist/web/tauri_bridge.mjs')));
  assert.ok(fs.existsSync(path.resolve(__dirname, '../dist/web/bootstrap.mjs')));
});
