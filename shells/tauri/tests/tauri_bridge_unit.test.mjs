import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeBinaryFrame } from '@vplatform/contracts';
import {
  TAURI_CHANNEL_TAG_BINARY,
  TAURI_CHANNEL_TAG_CONTROL,
  TauriChannelTransport,
} from '../web/tauri_bridge.mjs';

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
