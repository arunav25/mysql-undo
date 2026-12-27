import net from 'node:net';

/**
 * A TCP proxy in front of a test server. `freeze()` stops forwarding in both directions without closing either socket,
 * like a network that drops packets. `dropReplies()` keeps forwarding client to server but silently drops server to client.
 * When the client closes its socket, the upstream socket is closed too, so the server can end the session.
 */
export interface Proxy {
  uri: (original: string) => string;
  freeze(): void;
  dropReplies(): void;
  /** Sends connections opened from now on to another server, like a load balancer. Open connections stay where they are. */
  retarget(uri: string): void;
  /** Calls `cb` with every chunk the client sends, before the chunk is forwarded. */
  onClientData(cb: (chunk: Buffer) => void): void;
  /** Closes the client side of every connection now. The server side stays open and receives what was already forwarded. */
  killClients(): void;
  /** Everything the client sent, as latin1 text. For tests that look for text that must never reach the server. */
  sent(): string;
  close(): Promise<void>;
}

export async function startProxy(target: string): Promise<Proxy> {
  let t = new URL(target);
  let frozen = false;
  let dropReplies = false;
  const sockets = new Set<net.Socket>();
  const sentChunks: Buffer[] = [];
  const clients = new Set<net.Socket>();
  const listeners: Array<(chunk: Buffer) => void> = [];
  const server = net.createServer((client) => {
    const upstream = net.connect(Number(t.port || 3306), t.hostname);
    sockets.add(client).add(upstream);
    clients.add(client);
    client.on('data', (d) => {
      sentChunks.push(d);
      for (const cb of listeners) cb(d);
      if (!frozen) upstream.write(d);
    });
    upstream.on('data', (d) => {
      if (!frozen && !dropReplies) client.write(d);
    });
    const end = () => {
      client.destroy();
      upstream.destroy();
    };
    client.on('close', end).on('error', end);
    upstream.on('close', () => {
      if (!frozen && !dropReplies) client.destroy();
    }).on('error', end);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  return {
    uri: (original) => {
      const u = new URL(original);
      u.hostname = '127.0.0.1';
      u.port = String(port);
      return u.toString();
    },
    freeze: () => {
      frozen = true;
    },
    dropReplies: () => {
      dropReplies = true;
    },
    retarget: (uri) => {
      t = new URL(uri);
    },
    onClientData: (cb) => {
      listeners.push(cb);
    },
    killClients: () => {
      for (const c of clients) c.destroy();
    },
    sent: () => Buffer.concat(sentChunks).toString('latin1'),
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
