import { WebSocket } from 'ws';

import { getDb } from '../../../db/connection.js';
import type { ErrandCockpitManager } from '../errand-cockpit-session.js';
import { ErrandControlCoordinator } from '../errands.js';

const displayed = new WeakMap<WebSocket, number>();

export function acknowledgeFrame(ws: WebSocket, seq: number): void {
  displayed.set(ws, seq);
  ws.send(JSON.stringify({ type: 'frame_ack', seq }));
}

export function renderedFrame(ws: WebSocket): number {
  const seq = displayed.get(ws);
  if (seq === undefined) throw new Error('No acknowledged image');
  return seq;
}

/** Pair a protocol-test socket to an already seeded principal reservation. */
export function attachReservedViewer(ws: WebSocket, manager: ErrandCockpitManager): Promise<string> {
  return new Promise((resolve, reject) => {
    let seq: number | undefined;
    let id: string | undefined;
    const closed = (): void => reject(new Error('Connection lost before viewer attachment'));
    ws.once('close', closed);
    ws.on('message', (data, binary) => {
      if (binary) {
        if (seq !== undefined && ws.readyState === WebSocket.OPEN) acknowledgeFrame(ws, seq);
        seq = undefined;
        return;
      }
      const message = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
      if (message.type === 'frame_meta' && typeof message.seq === 'number') seq = message.seq;
      if (message.type !== 'errand_state') return;
      if (message.role === 'control' && id) {
        ws.off('close', closed);
        resolve(id);
      }
      if (id || typeof message.viewerId !== 'string' || typeof message.errandId !== 'string') return;
      id = message.viewerId;
      const viewer = manager.controlViewer(message.errandId, id);
      void new ErrandControlCoordinator(getDb())
        .getErrand(message.errandId)
        .then(async (errand) => {
          if (!errand || !(await viewer.attach(errand))) reject(new Error('Viewer could not attach'));
        })
        .catch(reject);
    });
  });
}
